/**
 * The recording stream on streamprocessing: proxy/stream/add takes the sensor
 * UUID as `id` and the camera name as `name` (VIOS copies the name into the
 * recorder's SENSOR_NAME and the S3 metadata); setRecording resolves the UUID
 * from the live sensor list; DELETE proxy/stream/{uuid} tears it down.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ADD = "http://sp:30001/api/v1/proxy/stream/add";
const BASE = "http://sp:30001/api/v1/proxy/stream";
const LIST = "http://sensor:30000/api/v1/sensor/list";

vi.mock("@/lib/cluster-refs", () => ({
  CLUSTER: {
    vst: {
      sensorUrl: "http://sensor:30000/api/v1/sensor",
      sensorListUrl: "http://sensor:30000/api/v1/sensor/list",
      sensorAddUrl: "http://ingress:30888/vst/api/v1/sensor/add",
      proxyStreamAddUrl: "http://sp:30001/api/v1/proxy/stream/add",
      proxyStreamUrl: "http://sp:30001/api/v1/proxy/stream",
    },
  },
}));

import {
  vstStartStream,
  vstStopStream,
  vstAddSensor,
  setRecording,
  findCameraSensor,
  type VstSensor,
} from "@/lib/helpers/vst";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Raw `sensor/list` rows, as VIOS 3.3 emits them. */
const LISTING = [
  { sensorId: "uuid-old", name: "aisle-1", state: "removed", type: "sensor_rtsp" },
  { sensorId: "uuid-aisle", name: "aisle-1", state: "online", type: "sensor_rtsp" },
  { sensorId: "uuid-file", name: "checkout-2", state: "online", type: "sensor_file" },
  { sensorId: "uuid-co2", name: "co2-renamed", state: "online", type: "sensor_rtsp", rtsp_url: "rtsp://h/co2" },
];

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function bodyOf(call: unknown[]): Record<string, unknown> {
  return JSON.parse((call[1] as RequestInit).body as string);
}

describe("vstStartStream", () => {
  it("sends id = sensor UUID and name = camera name", async () => {
    fetchMock.mockResolvedValueOnce(json({ url: "rtsp://proxy/live/uuid-1" }));

    const res = await vstStartStream({ streamId: "uuid-1", name: "aisle-1", rtspUrl: "rtsp://h/a1" });

    expect(res.ok).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe(ADD);
    expect(bodyOf(fetchMock.mock.calls[0])).toEqual({
      url: "rtsp://h/a1",
      id: "uuid-1",
      name: "aisle-1",
    });
  });
});

describe("vstStopStream", () => {
  it("DELETEs proxy/stream/{uuid} — VIOS has no proxy/stream/remove route", async () => {
    fetchMock.mockResolvedValueOnce(json(null));

    const res = await vstStopStream({ streamId: "uuid-1" });

    expect(res.ok).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/uuid-1`);
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("DELETE");
  });

  it("surfaces a non-404 failure", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 500));
    const res = await vstStopStream({ streamId: "uuid-1" });
    expect(res.ok).toBe(false);
    expect(res.warning).toMatch(/HTTP 500/);
  });
});

describe("vstAddSensor", () => {
  it("sends the required username and password fields as empty strings", async () => {
    fetchMock.mockResolvedValueOnce(json({ sensorId: "uuid-new" }));

    await vstAddSensor({ sensorId: "aisle-1", rtspUrl: "rtsp://h/a1" });

    const body = bodyOf(fetchMock.mock.calls[0]);
    expect(body.username).toBe("");
    expect(body.password).toBe("");
    expect(body.name).toBe("aisle-1");
  });
});

describe("setRecording", () => {
  it("enable: resolves the live UUID by camera name and arms it named after the camera", async () => {
    fetchMock.mockResolvedValueOnce(json(LISTING)).mockResolvedValueOnce(json({}));

    const res = await setRecording("aisle-1", true, "rtsp://h/a1");

    expect(res.ok).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe(LIST);
    expect(fetchMock.mock.calls[1][0]).toBe(ADD);
    expect(bodyOf(fetchMock.mock.calls[1])).toEqual({
      url: "rtsp://h/a1",
      id: "uuid-aisle",
      name: "aisle-1",
    });
  });

  it("enable: falls back to the RTSP URL when no sensor carries the camera name", async () => {
    fetchMock.mockResolvedValueOnce(json(LISTING)).mockResolvedValueOnce(json({}));

    await setRecording("checkout-3", true, "rtsp://h/co2");

    expect(bodyOf(fetchMock.mock.calls[1])).toMatchObject({ id: "uuid-co2", name: "checkout-3" });
  });

  it("disable: DELETEs the stream of the resolved UUID", async () => {
    fetchMock.mockResolvedValueOnce(json(LISTING)).mockResolvedValueOnce(json(null));

    const res = await setRecording("aisle-1", false, "rtsp://h/a1");

    expect(res.ok).toBe(true);
    expect(fetchMock.mock.calls[1][0]).toBe(`${BASE}/uuid-aisle`);
  });

  it("never arms a file sensor that happens to carry the camera name", async () => {
    fetchMock.mockResolvedValueOnce(json(LISTING));

    const res = await setRecording("checkout-2", true, "rtsp://h/none");

    expect(res.ok).toBe(false);
    expect(res.warning).toMatch(/no live VST sensor/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("findCameraSensor", () => {
  const sensors: VstSensor[] = [
    { sensor_id: "a", status: "removed", streamId: "u0", type: "sensor_rtsp" },
    { sensor_id: "a", status: "offline", streamId: "u1", type: "sensor_rtsp" },
    { sensor_id: "a", status: "online", streamId: "u2", type: "sensor_rtsp" },
  ];

  it("prefers the online registration and never a removed one", () => {
    expect(findCameraSensor(sensors, "a")?.streamId).toBe("u2");
    expect(findCameraSensor(sensors.slice(0, 2), "a")?.streamId).toBe("u1");
    expect(findCameraSensor(sensors.slice(0, 1), "a")).toBeUndefined();
  });
});
