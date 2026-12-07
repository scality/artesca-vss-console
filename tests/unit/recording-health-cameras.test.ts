import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/cluster-refs", () => ({
  CLUSTER: { vst: { storageBase: "http://ingress:30888/vst/api/v1" } },
}));

import { probeRecordingByName } from "@/lib/helpers/recording-health";
import type { VstSensor } from "@/lib/helpers/vst";

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response("", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

function sensor(name: string, streamId: string, type?: string, status = "online"): VstSensor {
  return { sensor_id: name, name, status, streamId, ...(type ? { type } : {}) };
}

describe("probeRecordingByName", () => {
  it("probes only RTSP sensors named in the camera set — never file sensors", async () => {
    const res = await probeRecordingByName(
      [
        sensor("cam-1", "u-cam1-a", "sensor_rtsp"),
        sensor("1733580000", "u-file1-a", "sensor_file"),
        sensor("cam-2", "u-file2-a", "sensor_file"),
        sensor("stray", "u-stray-a", "sensor_rtsp"),
      ],
      ["cam-1", "cam-2"],
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/storage/file/u-cam1-a?");
    expect([...res.keys()]).toEqual(["cam-1"]);
  });

  it("without a camera set, still skips file sensors", async () => {
    const res = await probeRecordingByName([
      sensor("cam-1", "u-cam1-b", "sensor_rtsp"),
      sensor("1733580001", "u-file-b", "sensor_file"),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([...res.keys()]).toEqual(["cam-1"]);
  });
});
