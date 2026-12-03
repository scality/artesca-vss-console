import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { coreV1, watchedNamespaces } from "@/lib/k8s";
import { sshExec } from "@/lib/ssh";
import { collectGpuAllocation } from "@/lib/gpu-allocation";
import { auditLog } from "@/lib/helpers/audit";
import { withRequestContext } from "@/lib/with-request-context";

export const dynamic = "force-dynamic";


type DiagnosticSpec =
  | { via: "k8s-api-events" }
  | { via: "k8s-api-nodes" }
  | { via: "ssh"; command: string }
  | { via: "dcgm-gpu-state" }
  | { via: "camera-sim-nvidia-smi" };

const DIAGNOSTICS: Record<string, DiagnosticSpec> = {
  "validate-manifests": {
    via: "ssh",
    command: "bash /opt/console/scripts/validate-manifests.sh 2>&1",
  },
  "phase-smoke-1": {
    via: "ssh",
    command: "bash /opt/console/scripts/phase-1-smoke-test.sh 2>&1",
  },
  "phase-smoke-2": {
    via: "ssh",
    command: "bash /opt/console/scripts/phase-2-smoke-test.sh 2>&1",
  },
  "phase-smoke-3": {
    via: "ssh",
    command: "bash /opt/console/scripts/phase-3-smoke-test.sh 2>&1",
  },
  "phase-smoke-4": {
    via: "ssh",
    command: "bash /opt/console/scripts/phase-4-smoke-test.sh 2>&1",
  },
  "phase-smoke-5": {
    via: "ssh",
    command: "bash /opt/console/scripts/phase-5-smoke-test.sh 2>&1",
  },
  "get-events": { via: "k8s-api-events" },
  // GPU state on the cluster's actual GPU node(s) — DCGM via Prometheus, not
  // the camera-sim host. See collectGpuAllocation in @/lib/gpu-allocation.
  "gpu-state": { via: "dcgm-gpu-state" },
  // nvidia-smi on the camera-sim host (CAMERA_SIM_HOST) — a diagnostic of
  // that host, not of the cluster GPU node. On the showroom deployment the
  // two happen to be the same physical box, but that is not true generally.
  "camera-sim-nvidia-smi": { via: "camera-sim-nvidia-smi" },
  "kubectl-top": { via: "k8s-api-nodes" },
};

export const POST = withRequestContext(async function (
  _req: Request,
  { params }: { params: Promise<{ test: string }> }
) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { test } = await params;
  const spec = DIAGNOSTICS[test];

  if (!spec) {
    return NextResponse.json(
      {
        error: `Unknown test: ${test}. Available: ${Object.keys(DIAGNOSTICS).join(", ")}`,
      },
      { status: 400 }
    );
  }

  const startedAt = new Date().toISOString();
  let stdout = "";
  let stderr = "";
  let exitCode = 0;

  try {
    if (spec.via === "ssh") {
      const result = await sshExec(spec.command);
      stdout = result.stdout;
      stderr = result.stderr;
      exitCode = result.code;
    } else if (spec.via === "dcgm-gpu-state") {
      const snapshot = await collectGpuAllocation();
      if (snapshot.gpus.length === 0) {
        stdout = snapshot.warnings.length > 0
          ? `No GPU metrics available: ${snapshot.warnings.join("; ")}`
          : "No GPUs reported by DCGM.";
      } else {
        const lines = snapshot.gpus.map((g) =>
          `GPU ${g.index} (${g.name || "unknown"})  ` +
          `mem=${g.memUsedMiB}/${g.memTotalMiB} MiB  ` +
          `busy=${g.utilGpu.toFixed(1)}% (${g.utilSource === "gpu_util" ? "GPU_UTIL, no PROF fields" : "GR_ENGINE_ACTIVE"})  ` +
          `tensor=${g.tensorPct == null ? "n/a" : `${g.tensorPct.toFixed(1)}%`}  ` +
          `GPU_UTIL=${g.devUtilPct == null ? "n/a" : `${g.devUtilPct.toFixed(1)}%`}  temp=${g.tempC}C  power=${g.powerW}W  ` +
          `workloads=${g.workloads.length}`
        );
        stdout = lines.join("\n");
        if (snapshot.warnings.length > 0) {
          stdout += `\n\nWarnings: ${snapshot.warnings.join("; ")}`;
        }
      }
      exitCode = 0;
    } else if (spec.via === "camera-sim-nvidia-smi") {
      // Run nvidia-smi on the camera-sim host (CAMERA_SIM_HOST) — this is a
      // diagnostic of that host, never of the cluster's actual GPU node.
      // Skip cleanly rather than SSHing to an empty/undefined host when the
      // camera-sim integration isn't configured.
      if (!process.env.CAMERA_SIM_HOST) {
        stdout = "CAMERA_SIM_HOST is not set — skipping (no camera-sim host configured).";
        exitCode = 0;
      } else {
        const result = await sshExec("nvidia-smi 2>&1");
        stdout = result.stdout;
        stderr = result.stderr;
        exitCode = result.code;
      }
    } else if (spec.via === "k8s-api-events") {
      const namespaces = [...watchedNamespaces(), "console"];
      const eventLines: string[] = [];
      for (const ns of namespaces) {
        try {
          const evList = await coreV1().listNamespacedEvent({ namespace: ns });
          for (const ev of evList.items) {
            const reason = ev.reason ?? "";
            const msg = ev.message ?? "";
            const component = ev.involvedObject?.name ?? "";
            const count = ev.count ?? 1;
            const time = ev.lastTimestamp ?? "";
            eventLines.push(
              `[${ns}] ${String(time).slice(0, 19)} ${component} ${reason} (x${count}): ${msg}`
            );
          }
        } catch {
          eventLines.push(`[${ns}] Failed to list events`);
        }
      }
      stdout = eventLines.sort().join("\n");
      exitCode = 0;
    } else if (spec.via === "k8s-api-nodes") {
      const nodeList = await coreV1().listNode();
      const lines = nodeList.items.map((n) => {
        const name = n.metadata?.name ?? "?";
        const capacity = n.status?.capacity ?? {};
        const allocatable = n.status?.allocatable ?? {};
        return (
          `${name}  cpu=${allocatable["cpu"] ?? capacity["cpu"] ?? "?"}` +
          `  memory=${allocatable["memory"] ?? capacity["memory"] ?? "?"}` +
          `  gpu=${capacity["nvidia.com/gpu"] ?? "0"}`
        );
      });
      stdout = ["NAME  CPU  MEMORY  GPU", ...lines].join("\n");
      exitCode = 0;
    }
  } catch (err) {
    stderr = String(err);
    exitCode = 1;
  }

  await auditLog("diagnostic-run", `diagnostic/${test}`, {
    test,
    exitCode,
    stdoutLength: stdout.length,
  });

  return NextResponse.json({ test, startedAt, exitCode, stdout, stderr });
});
