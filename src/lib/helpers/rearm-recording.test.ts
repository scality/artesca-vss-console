import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/helpers/vst", () => ({
  vstDeleteSensor: vi.fn(),
  vstListSensors: vi.fn(),
  vstStartStream: vi.fn(),
  vstStopStream: vi.fn(),
  proxyStreamControlAvailable: vi.fn(),
  sensorStreamId: (s: { streamId?: unknown; sensor_uuid?: unknown }) =>
    String(s.streamId ?? s.sensor_uuid ?? ""),
}));
vi.mock("@/lib/helpers/vst-register", () => ({ registerSensorAndArm: vi.fn() }));

import {
  vstDeleteSensor,
  vstListSensors,
  vstStartStream,
  vstStopStream,
  proxyStreamControlAvailable,
} from "@/lib/helpers/vst";
import { registerSensorAndArm } from "@/lib/helpers/vst-register";
import { rearmRecording } from "./rearm-recording";

const list = vi.mocked(vstListSensors);
const stop = vi.mocked(vstStopStream);
const start = vi.mocked(vstStartStream);
const del = vi.mocked(vstDeleteSensor);
const register = vi.mocked(registerSensorAndArm);

function listing(...sensors: Array<{ name: string; streamId: string; status: string }>) {
  return {
    sensors: sensors.map((s) => ({ sensor_id: s.name, ...s })),
  } as unknown as Awaited<ReturnType<typeof vstListSensors>>;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(proxyStreamControlAvailable).mockReturnValue(true);
  stop.mockResolvedValue({ ok: true });
  start.mockResolvedValue({ ok: true });
  del.mockResolvedValue({ ok: true });
  register.mockResolvedValue({ ok: true, uuid: "uuid-new", warnings: [] });
});

describe("rearmRecording", () => {
  it("re-arms in place on the same UUID when the sensor still exists", async () => {
    list.mockResolvedValue(listing({ name: "aisle-1", streamId: "uuid-1", status: "online" }));

    const res = await rearmRecording("aisle-1", "rtsp://h/a1", "uuid-1");

    expect(res).toMatchObject({ ok: true, mode: "same-id", uuid: "uuid-1" });
    expect(stop).toHaveBeenCalledWith({ streamId: "uuid-1" });
    expect(start).toHaveBeenCalledWith({ streamId: "uuid-1", name: "aisle-1", rtspUrl: "rtsp://h/a1" });
    expect(del).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it("re-registers when the sensor is gone from VST", async () => {
    list.mockResolvedValue(listing({ name: "aisle-1", streamId: "uuid-1", status: "removed" }));

    const res = await rearmRecording("aisle-1", "rtsp://h/a1", "uuid-1", { description: "Aisle" });

    expect(res).toMatchObject({ ok: true, mode: "re-register", uuid: "uuid-new" });
    expect(stop).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledWith("uuid-1");
    expect(register).toHaveBeenCalledWith({ name: "aisle-1", rtspUrl: "rtsp://h/a1", description: "Aisle" });
  });

  it("falls back to delete + re-register when the in-place add fails", async () => {
    list.mockResolvedValue(listing({ name: "aisle-1", streamId: "uuid-1", status: "online" }));
    start.mockResolvedValue({ ok: false, warning: "proxy/stream/add HTTP 500 for aisle-1" });

    const res = await rearmRecording("aisle-1", "rtsp://h/a1", "uuid-1");

    expect(res.mode).toBe("re-register");
    expect(del).toHaveBeenCalledWith("uuid-1");
    expect(register).toHaveBeenCalledOnce();
    expect(res.warnings).toContain("proxy/stream/add HTTP 500 for aisle-1");
  });

  it("falls back when the in-place teardown fails, without adding on top of it", async () => {
    list.mockResolvedValue(listing({ name: "aisle-1", streamId: "uuid-1", status: "online" }));
    stop.mockResolvedValue({ ok: false, warning: "proxy/stream DELETE HTTP 500 for uuid-1" });

    const res = await rearmRecording("aisle-1", "rtsp://h/a1", "uuid-1");

    expect(start).not.toHaveBeenCalled();
    expect(res.mode).toBe("re-register");
  });

  it("goes straight to re-register when asked", async () => {
    list.mockResolvedValue(listing({ name: "aisle-1", streamId: "uuid-1", status: "online" }));

    const res = await rearmRecording("aisle-1", "rtsp://h/a1", "uuid-1", { reRegister: true });

    expect(res.mode).toBe("re-register");
    expect(stop).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it("re-registers when the proxy endpoints are not configured (an in-place re-arm would be a no-op)", async () => {
    vi.mocked(proxyStreamControlAvailable).mockReturnValue(false);
    list.mockResolvedValue(listing({ name: "aisle-1", streamId: "uuid-1", status: "online" }));

    const res = await rearmRecording("aisle-1", "rtsp://h/a1", "uuid-1");

    expect(res.mode).toBe("re-register");
    expect(stop).not.toHaveBeenCalled();
  });

  it("without a UUID, deletes by name and re-registers", async () => {
    const res = await rearmRecording("aisle-1", "rtsp://h/a1", "");

    expect(res.mode).toBe("re-register");
    expect(del).toHaveBeenCalledWith("aisle-1");
  });
});
