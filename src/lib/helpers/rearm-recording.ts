import "server-only";
import {
  vstDeleteSensor,
  vstListSensors,
  vstStartStream,
  vstStopStream,
  proxyStreamControlAvailable,
  sensorStreamId,
} from "@/lib/helpers/vst";
import { registerSensorAndArm } from "@/lib/helpers/vst-register";

export type RearmMode = "same-id" | "re-register";

export interface RearmResult {
  ok: boolean;
  /** How the recorder was re-armed (absent when nothing was attempted). */
  mode?: RearmMode;
  /** The sensor UUID recording runs under afterwards. */
  uuid?: string;
  warnings: string[];
}

export interface RearmOptions {
  /** Camera label, carried to VST's `location` on a re-registration. */
  description?: string;
  /** Skip the in-place re-arm and go straight to delete + re-register. */
  reRegister?: boolean;
}

/**
 * Re-arm a camera's VST recording. Shared by `POST /api/cameras/[id]/restart`
 * and the recording-recovery reconcile pass. Never throws; failures are
 * reported via `ok`/`warnings`.
 *
 * In place first, when the sensor `streamId` still exists in VST and the
 * streamprocessing proxy endpoints are configured: `DELETE proxy/stream/{uuid}`
 * then `POST proxy/stream/add {id: uuid, name, url}`. The sensor keeps its
 * UUID, so the camera's recordings stay under one S3 prefix and one recorder
 * stream. This is the streamprocessing half of a delete + re-add — sensor-ms
 * is not touched.
 *
 * Delete + re-register otherwise (the sensor is gone, `reRegister` is set, or
 * the in-place re-arm failed): delete the sensor by its UUID (a name-keyed
 * delete 404s and leaves the old sensor live, making the re-add collide), then
 * `registerSensorAndArm`, which mints a new UUID.
 */
export async function rearmRecording(
  name: string,
  rtspUrl: string,
  streamId: string,
  opts: RearmOptions = {},
): Promise<RearmResult> {
  const warnings: string[] = [];

  if (!opts.reRegister && streamId && proxyStreamControlAvailable()) {
    const listed = await vstListSensors();
    const exists = listed.sensors.some(
      (s) => s.status !== "removed" && sensorStreamId(s) === streamId,
    );
    if (exists) {
      const stop = await vstStopStream({ streamId });
      if (stop.ok) {
        const start = await vstStartStream({ streamId, name, rtspUrl });
        if (start.ok) return { ok: true, mode: "same-id", uuid: streamId, warnings };
        if (start.warning) warnings.push(start.warning);
      } else if (stop.warning) {
        warnings.push(stop.warning);
      }
      warnings.push(`${name}: in-place re-arm of ${streamId} failed — re-registering`);
    }
  }

  const del = await vstDeleteSensor(streamId || name);
  if (!del.ok && del.warning) warnings.push(del.warning);

  const res = await registerSensorAndArm({ name, rtspUrl, description: opts.description });
  warnings.push(...res.warnings);
  return { ok: res.ok, mode: "re-register", uuid: res.uuid, warnings };
}
