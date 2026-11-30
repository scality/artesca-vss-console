// Whether VSS is running (src/lib/vss-status.ts, src/lib/vss-status-shared.ts):
// the box mode AND the readiness of the VSS GPU workloads.
//
// Both reads are injected (the box mode and the workload reader), so nothing
// here reaches a cluster. cluster-refs is the real module with the default env:
// VSS_NAMESPACE unset → vss-base.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/lib/auth";
import type { BoxMode } from "@/lib/box-mode-shared";
import type { WorkloadRef } from "@/lib/box-mode";
import {
  readVssStatus,
  getVssStatus,
  resetVssStatusCache,
  vssWorkloads,
  VSS_STATUS_TTL_MS,
  type WorkloadReader,
} from "@/lib/vss-status";
import { classifyVss, isWorkloadReady, type VssWorkload } from "@/lib/vss-status-shared";
import { GET } from "@/app/api/vss-status/route";

const VSS: BoxMode = { mode: "vss", updatedAt: null, source: "configmap", reason: null };
const LLM: BoxMode = { mode: "llm", updatedAt: "2026-11-30T16:00:39.266Z", source: "configmap", reason: null };
const NO_RECORD: BoxMode = { mode: "vss", updatedAt: null, source: "absent", reason: "not found" };

const boxMode = (m: BoxMode) => async () => m;
const apiError = (code: number) => Object.assign(new Error(`HTTP-Code: ${code}`), { code });

/** A reader answering per workload name: [replicas, readyReplicas] or an error. */
function reader(answers: Record<string, [number, number | undefined] | Error>): WorkloadReader {
  return vi.fn(async (w: WorkloadRef) => {
    const a = answers[w.name];
    if (a === undefined) throw new Error(`unexpected read of ${w.name}`);
    if (a instanceof Error) throw a;
    return { spec: { replicas: a[0] }, status: a[1] === undefined ? {} : { readyReplicas: a[1] } };
  });
}

const READY: Record<string, [number, number]> = { "vss-rtvi-vlm": [1, 1], "vss-vios-streamprocessing": [1, 1] };

beforeEach(() => resetVssStatusCache());

describe("vssWorkloads", () => {
  it("is the VLM Deployment and the VST recorder StatefulSet — not the KV-cache demo's vLLM", () => {
    expect(vssWorkloads()).toEqual([
      { kind: "Deployment", namespace: "vss-base", name: "vss-rtvi-vlm" },
      { kind: "StatefulSet", namespace: "vss-base", name: "vss-vios-streamprocessing" },
    ]);
  });
});

describe("readVssStatus — each state", () => {
  it("running: mode vss and every workload ready", async () => {
    const read = reader({ ...READY });
    const s = await readVssStatus({ boxMode: boxMode(VSS), reader: read });
    expect(s.state).toBe("running");
    expect(s.message).toBe("VSS is running");
    expect(s.workloads.map((w) => [w.name, w.replicas, w.ready, w.error])).toEqual([
      ["vss-rtvi-vlm", 1, 1, null],
      ["vss-vios-streamprocessing", 1, 1, null],
    ]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("running on a box without the AI Factory (no record reads as vss)", async () => {
    const s = await readVssStatus({ boxMode: boxMode(NO_RECORD), reader: reader({ ...READY }) });
    expect(s.state).toBe("running");
  });

  it("llm: paused, and the workloads are not read", async () => {
    const read = reader({});
    const s = await readVssStatus({ boxMode: boxMode(LLM), reader: read });
    expect(s).toEqual({
      state: "llm",
      mode: "llm",
      message: "VSS paused — the box is running the LLM (AI Factory)",
      workloads: [],
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("starting: mode vss, a workload not ready, named with its readiness", async () => {
    const s = await readVssStatus({
      boxMode: boxMode(VSS),
      reader: reader({ "vss-rtvi-vlm": [1, undefined], "vss-vios-streamprocessing": [1, 1] }),
    });
    expect(s.state).toBe("starting");
    expect(s.message).toBe("VSS is starting: vss-rtvi-vlm 0/1");
  });

  it("starting, worded as not running, when the workloads are still at 0 with the mode at vss", async () => {
    const s = await readVssStatus({
      boxMode: boxMode(VSS),
      reader: reader({ "vss-rtvi-vlm": [0, undefined], "vss-vios-streamprocessing": [0, undefined] }),
    });
    expect(s.state).toBe("starting");
    expect(s.message).toBe("VSS is not running: vss-rtvi-vlm scaled to 0, vss-vios-streamprocessing scaled to 0");
  });

  it("unknown: a 403 names the workload and the missing permission", async () => {
    const s = await readVssStatus({
      boxMode: boxMode(VSS),
      reader: reader({ "vss-rtvi-vlm": [1, 1], "vss-vios-streamprocessing": apiError(403) }),
    });
    expect(s.state).toBe("unknown");
    expect(s.message).toBe(
      "VSS state unknown: statefulset vss-base/vss-vios-streamprocessing: forbidden: the console's ServiceAccount cannot get statefulset vss-base/vss-vios-streamprocessing",
    );
  });

  it("unknown: a 404 says not found", async () => {
    const s = await readVssStatus({
      boxMode: boxMode(VSS),
      reader: reader({ "vss-rtvi-vlm": apiError(404), "vss-vios-streamprocessing": [1, 1] }),
    });
    expect(s.state).toBe("unknown");
    expect(s.message).toBe("VSS state unknown: deployment vss-base/vss-rtvi-vlm: not found");
  });

  it("unknown: a read that never answers times out", async () => {
    const s = await readVssStatus({ boxMode: boxMode(VSS), reader: () => new Promise(() => {}), timeoutMs: 20 });
    expect(s.state).toBe("unknown");
    expect(s.message).toMatch(/timed out after 20 ms/);
  });

  it("starting wins over unknown when a readable workload is not ready, and names both", async () => {
    const s = await readVssStatus({
      boxMode: boxMode(VSS),
      reader: reader({ "vss-rtvi-vlm": [1, 0], "vss-vios-streamprocessing": apiError(403) }),
    });
    expect(s.state).toBe("starting");
    expect(s.message).toMatch(/^VSS is starting: vss-rtvi-vlm 0\/1, vss-vios-streamprocessing unreadable \(forbidden: /);
  });

  it("an object without spec.replicas is a 1-replica workload (the API default)", async () => {
    const s = await readVssStatus({
      boxMode: boxMode(VSS),
      reader: async () => ({ status: { readyReplicas: 1 } }),
    });
    expect(s.state).toBe("running");
  });
});

describe("classifyVss — the definition", () => {
  const w = (replicas: number | null, ready: number | null, error: string | null = null): VssWorkload => ({
    kind: "Deployment",
    namespace: "vss-base",
    name: "x",
    replicas,
    ready,
    error,
  });

  it("ready means readyReplicas ≥ spec replicas ≥ 1", () => {
    expect(isWorkloadReady(w(1, 1))).toBe(true);
    expect(isWorkloadReady(w(2, 3))).toBe(true);
    expect(isWorkloadReady(w(2, 1))).toBe(false);
    expect(isWorkloadReady(w(0, 0))).toBe(false);
    expect(isWorkloadReady(w(null, null, "forbidden"))).toBe(false);
  });

  it("no workload configured is unknown, never running", () => {
    expect(classifyVss({ mode: "vss" }, []).state).toBe("unknown");
  });

  it("any mode other than vss is the paused state, named by its mode", () => {
    const s = classifyVss({ mode: "maintenance" }, [w(1, 1)]);
    expect(s.state).toBe("llm");
    expect(s.message).toBe("VSS paused — the box is in 'maintenance' mode (AI Factory)");
  });
});

describe("getVssStatus — the cached read", () => {
  it("reuses one read within the TTL and reads again after it", async () => {
    const read = reader({ ...READY });
    resetVssStatusCache({ boxMode: boxMode(VSS), reader: read });
    let t = 1_000;
    const now = () => t;
    await getVssStatus(now);
    await getVssStatus(now);
    expect(read).toHaveBeenCalledTimes(2); // two workloads, one read
    t += VSS_STATUS_TTL_MS;
    await getVssStatus(now);
    expect(read).toHaveBeenCalledTimes(4);
  });
});

describe("GET /api/vss-status", () => {
  beforeEach(() => {
    vi.mocked(auth).mockReset().mockResolvedValue({ user: { name: "operator" } } as never);
  });

  it("returns { state, mode, message, workloads }", async () => {
    resetVssStatusCache({ boxMode: boxMode(VSS), reader: reader({ "vss-rtvi-vlm": [1, 0], "vss-vios-streamprocessing": [1, 1] }) });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(["message", "mode", "state", "workloads"]);
    expect(body).toMatchObject({ state: "starting", mode: "vss", message: "VSS is starting: vss-rtvi-vlm 0/1" });
  });

  it("401 without a session", async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    expect((await GET()).status).toBe(401);
  });
});
