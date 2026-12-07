import "server-only";
import { CLUSTER } from "../cluster-refs";
import { createLogger } from "@/lib/logger";

const log = createLogger("vst");

// sensor-ms exposes its HTTP API on port 30000 (k8s/nvidia-vss/vst/30-sensor-ms.yaml).
// The original default used port 5010, which sensor-ms does not expose.
const VST_BASE = CLUSTER.vst.sensorUrl;

export interface VstSensor {
  sensor_id: string;
  /** The VIOS UUID (distinct from sensor_id, which carries the camera NAME on
   *  the k8s path for name-based matching). Delete/lifecycle ops are keyed by
   *  this UUID — deleting by name returns HTTP 4xx. */
  sensor_uuid?: string;
  name?: string;
  rtsp_url?: string;
  status?: string;
  /** VST has a recorded timeline for this sensor — i.e. recording is actively
   *  producing segments. False = registered/live but NOT recording. */
  isTimelinePresent?: boolean;
  /** VIOS sensor type from `sensor/list` (`sensor_rtsp` for a camera,
   *  `sensor_file` for an uploaded or S3-scanned file, named by epoch with the
   *  S3 key as its location). Absent on the `/sensor/streams` shape. */
  type?: string;
  [key: string]: unknown;
}

/** List all sensors registered in VST. Supports both the k8s sensor-ms /list
 *  shape (`{sensors: [...]} | [...]`) and the vst-ingress
 *  /vst/api/v1/sensor/streams shape (an array of objects keyed by streamId
 *  containing one element each — `{name, streamId, url, type, metadata}`).
 *  The endpoint is selected by VST_SENSOR_LIST_URL: when the URL ends with
 *  `/sensor/streams` we parse the streams shape, otherwise the list shape. */
export async function vstListSensors(): Promise<{
  sensors: VstSensor[];
  warning?: string;
}> {
  // Prefer the explicit VST_SENSOR_LIST_URL when set; fall back to
  // `${VST_BASE}/list`. The two endpoints return different shapes, keyed below
  // on the path — this is response tolerance, not a runtime switch.
  const url = CLUSTER.vst.sensorListUrl ?? `${VST_BASE}/list`;
  const isStreamsShape = /\/sensor\/streams\b/.test(url);
  try {
    const resp = await fetch(url, {
      next: { revalidate: 0 },
      signal: AbortSignal.timeout(15_000),
    });

    if (!resp.ok) {
      return {
        sensors: [],
        warning: `VST sensor-ms returned HTTP ${resp.status}`,
      };
    }

    const json = await resp.json();

    if (isStreamsShape) {
      // [{<streamId>: [<streamObj>]}, ...] → flatten to VstSensor[].
      const sensors: VstSensor[] = [];
      const arr = Array.isArray(json) ? json : [];
      for (const entry of arr) {
        if (!entry || typeof entry !== "object") continue;
        for (const streams of Object.values(entry as Record<string, unknown>)) {
          if (!Array.isArray(streams)) continue;
          for (const s of streams) {
            if (!s || typeof s !== "object") continue;
            const o = s as Record<string, unknown>;
            sensors.push({
              sensor_id: typeof o.name === "string" ? o.name : String(o.streamId ?? ""),
              name: typeof o.name === "string" ? o.name : undefined,
              rtsp_url: typeof o.url === "string" ? o.url : undefined,
              status: typeof o.type === "string" ? o.type : undefined,
              ...(o.metadata && typeof o.metadata === "object" ? { metadata: o.metadata } : {}),
              streamId: o.streamId,
            });
          }
        }
      }
      return { sensors };
    }

    // k8s sensor-ms /list shape — array (or {sensors:[...]}) of VST sensor
    // objects keyed by `name` (= the camera id) with a UUID `sensorId`. Map
    // them to VstSensor so `sensor_id` carries the matching key (the name). A
    // raw cast leaves sensor_id undefined (the response is camelCase sensorId),
    // which makes every camera read as "not registered" (PENDING-RESTORE).
    const rawList = Array.isArray(json)
      ? json
      : ((json as { sensors?: unknown[] }).sensors ?? []);
    const sensors: VstSensor[] = (rawList as Array<Record<string, unknown>>)
      .filter((o) => o && typeof o === "object")
      .map((o) => ({
        sensor_id:
          typeof o.name === "string"
            ? o.name
            : String(o.sensorId ?? o.sensor_id ?? ""),
        // Real VIOS UUID, kept alongside sensor_id (=name) for delete ops.
        sensor_uuid: String(o.sensorId ?? o.sensor_id ?? "") || undefined,
        name: typeof o.name === "string" ? o.name : undefined,
        rtsp_url: typeof o.rtsp_url === "string" ? o.rtsp_url : undefined,
        status:
          typeof o.state === "string"
            ? o.state
            : typeof o.status === "string"
              ? o.status
              : undefined,
        isTimelinePresent:
          typeof o.isTimelinePresent === "boolean" ? o.isTimelinePresent : undefined,
        ...(typeof o.type === "string" ? { type: o.type } : {}),
        streamId: o.sensorId ?? o.streamId,
      }));
    return { sensors };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn("unreachable", { err });
    return { sensors: [], warning: `VST sensor-ms unreachable: ${msg}` };
  }
}

/** VIOS sensor type of a camera. Every console camera is an RTSP sensor; the
 *  other types in the list (`sensor_file` above all) are not cameras. */
export const CAMERA_SENSOR_TYPE = "sensor_rtsp";

/** True for a sensor that can be a console camera: an RTSP sensor, or one whose
 *  listing carries no type (the `/sensor/streams` shape). */
export function isCameraSensor(s: VstSensor): boolean {
  return s.type === undefined || s.type === CAMERA_SENSOR_TYPE;
}

/** The VIOS UUID of a listed sensor — what the recorder and the proxy stream
 *  are keyed by. Empty when the listing carries none. */
export function sensorStreamId(s: VstSensor): string {
  const v = s.streamId ?? s.sensor_uuid;
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

/** The live VST sensor behind a camera: matched by name (the console registers
 *  every camera with name = camera id), else by RTSP URL. Among several matches
 *  the `online` one wins, then one with a recorded timeline; `removed` entries
 *  never match. */
export function findCameraSensor(
  sensors: VstSensor[],
  name: string,
  rtspUrl?: string,
): VstSensor | undefined {
  const live = sensors.filter((s) => s.status !== "removed" && isCameraSensor(s));
  const pick = (matches: VstSensor[]) =>
    matches.find((s) => s.status === "online") ??
    matches.find((s) => s.isTimelinePresent) ??
    matches[0];
  const byName = live.filter((s) => s.sensor_id === name);
  if (byName.length) return pick(byName);
  if (!rtspUrl) return undefined;
  return pick(live.filter((s) => s.rtsp_url === rtspUrl));
}

/** Add (register) a sensor in VST.  Returns ok=true on 2xx and on 409
 *  (already registered — idempotent).  Returns ok=false with a warning
 *  string on any other failure; does not throw. */
export async function vstAddSensor(input: {
  sensorId: string;
  rtspUrl: string;
  description?: string;
}): Promise<{ ok: boolean; warning?: string; uuid?: string }> {
  // `username` and `password` are REQUIRED string fields of sensor/add
  // (VIOS api_spec sensor_spec.h). Omitting `username` registers the sensor but
  // the recorder never starts a pipeline (sensor comes up online but never
  // records); omitting `password` logs "Missing required field: password" on
  // every add. Empty strings are valid: the credentials, if any, are in the URL.
  const body: Record<string, string> = {
    sensorUrl: input.rtspUrl,
    name: input.sensorId,
    username: "",
    password: "",
  };
  // VST's POST /sensor/add takes `location` (a free-text label) — there is no
  // `description` field, so it must not be renamed (VST silently drops unknown
  // keys). See refs .../integrate-vios-service.md.
  if (input.description) body.location = input.description;

  try {
    const resp = await fetch(CLUSTER.vst.sensorAddUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      next: { revalidate: 0 },
      signal: AbortSignal.timeout(15_000),
    });

    // 409 = already registered — treat as success (idempotent).
    if (resp.status === 409) return { ok: true };

    if (!resp.ok) {
      return {
        ok: false,
        warning: `VST add returned HTTP ${resp.status} for sensor ${input.sensorId}`,
      };
    }

    // VST answers with the sensor's freshly-minted UUID. Return it: the
    // recording pipeline is keyed by that UUID, not by the camera name, so
    // arming with the name registers a proxy stream that never records.
    // Re-registering mints a NEW UUID, which is why a stale one silently
    // no-ops too.
    const uuid = await resp
      .json()
      .then((b: { sensorId?: unknown }) =>
        typeof b?.sensorId === "string" ? b.sensorId : undefined,
      )
      .catch(() => undefined);

    return { ok: true, uuid };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, warning: `VST add failed for ${input.sensorId}: ${msg}` };
  }
}

/** True when both streamprocessing proxy endpoints are configured, so a
 *  camera's recording stream can be torn down and re-armed in place. */
export function proxyStreamControlAvailable(): boolean {
  return Boolean(CLUSTER.vst.proxyStreamAddUrl && CLUSTER.vst.proxyStreamUrl);
}

/** Arm a camera's recorder: `POST proxy/stream/add {id, name, url}` on
 *  streamprocessing. `id` is the sensor's VIOS UUID — the recorder is keyed by
 *  it, and arming by the camera name records nothing. `name` is the camera
 *  name: VIOS copies it into the stream's name, which the recorder writes as
 *  SENSOR_NAME and into the S3 object metadata.
 *  Returns ok:true immediately when proxyStreamAddUrl is empty. */
export async function vstStartStream(input: {
  streamId: string;
  name: string;
  rtspUrl: string;
}): Promise<{ ok: boolean; warning?: string }> {
  const url = CLUSTER.vst.proxyStreamAddUrl;
  if (!url) return { ok: true };

  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: input.rtspUrl, id: input.streamId, name: input.name }),
      next: { revalidate: 0 },
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status === 409) return { ok: true };
    if (!resp.ok) {
      return {
        ok: false,
        warning: `proxy/stream/add HTTP ${resp.status} for ${input.name}`,
      };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, warning: `proxy/stream/add failed for ${input.name}: ${msg}` };
  }
}

/** Tear down a camera's recording stream: `DELETE proxy/stream/{streamId}` on
 *  streamprocessing (VIOS RtspServerManager::handleStreamDelete — removes the
 *  RTSP proxy and the stream from streamprocessing's device manager, which
 *  stops its recorder). The sensor stays registered in sensor-ms under the same
 *  UUID; recordings already written are kept. VIOS answers 200 for an unknown
 *  id, and 404 is treated as success too.
 *  Returns ok:true immediately when proxyStreamUrl is empty. */
export async function vstStopStream(input: {
  streamId: string;
}): Promise<{ ok: boolean; warning?: string }> {
  const base = CLUSTER.vst.proxyStreamUrl;
  if (!base) return { ok: true };

  try {
    const resp = await fetch(`${base}/${encodeURIComponent(input.streamId)}`, {
      method: "DELETE",
      next: { revalidate: 0 },
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status === 404) return { ok: true };
    if (!resp.ok) {
      return {
        ok: false,
        warning: `proxy/stream DELETE HTTP ${resp.status} for ${input.streamId}`,
      };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, warning: `proxy/stream DELETE failed for ${input.streamId}: ${msg}` };
  }
}

/** Apply a recording on/off change for a camera on the VST.
 *  The camera's sensor UUID is resolved from the live sensor list (by name,
 *  else by RTSP URL): the proxy stream is keyed by that UUID and named after
 *  the camera.
 *  enabled=true  → vstStartStream (arms the recorder; needs rtspUrl).
 *  enabled=false → vstStopStream  (tears the recording stream down).
 *  The sensor stays registered in both cases — only recording changes.
 *  Returns ok=false with a warning string on failure; never throws. */
export async function setRecording(
  name: string,
  enabled: boolean,
  rtspUrl?: string,
): Promise<{ ok: boolean; warning?: string }> {
  if (!proxyStreamControlAvailable()) {
    return {
      ok: true,
      warning: `recording toggle is not available on this deploy — recording follows sensor presence; use Add/Remove camera to ${enabled ? "start" : "stop"} recording for ${name}`,
    };
  }
  if (enabled && !rtspUrl) {
    return {
      ok: false,
      warning: `cannot start recording for ${name}: no RTSP URL known`,
    };
  }
  const listed = await vstListSensors();
  const sensor = findCameraSensor(listed.sensors, name, rtspUrl);
  const streamId = sensor ? sensorStreamId(sensor) : "";
  if (!streamId) {
    return {
      ok: false,
      warning:
        `cannot ${enabled ? "start" : "stop"} recording for ${name}: no live VST sensor` +
        (listed.warning ? ` (${listed.warning})` : ""),
    };
  }
  if (enabled) return vstStartStream({ streamId, name, rtspUrl: rtspUrl as string });
  return vstStopStream({ streamId });
}

/** Delete a sensor from VST. */
export async function vstDeleteSensor(
  sensorId: string
): Promise<{ ok: boolean; warning?: string }> {
  try {
    const resp = await fetch(`${VST_BASE}/${encodeURIComponent(sensorId)}`, {
      method: "DELETE",
      next: { revalidate: 0 },
      signal: AbortSignal.timeout(10_000),
    });

    if (!resp.ok) {
      return {
        ok: false,
        warning: `VST delete returned HTTP ${resp.status}`,
      };
    }

    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, warning: `VST delete failed: ${msg}` };
  }
}
