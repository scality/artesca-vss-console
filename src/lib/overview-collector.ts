import "server-only";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type V1Pod } from "@kubernetes/client-node";
import { coreV1, listAllPodsInNs, watchedNamespaces } from "@/lib/k8s";
import { CLUSTER } from "@/lib/cluster-refs";
import { createLogger } from "@/lib/logger";

const log = createLogger("overview-collector");
import { getKafka } from "@/lib/kafka";
import { getBoxMode } from "@/lib/box-mode";
import { isBoxPaused, PAUSED_HEADLINE } from "@/lib/box-mode-shared";
import { bucketStatsCached } from "@/lib/storage-substrate";
import { bucketTotalsState } from "@/lib/storage/bucket-scan";
import { s3BucketForRecordings, describeS3Error } from "@/lib/s3";
import { promQuery, deviceValue, gpuIndices } from "@/lib/helpers/prometheus";
import { collectGpuBusy, busyFieldsFor, busyIndexSeries } from "@/lib/gpu-busy";
import { collectGpuClocks } from "@/lib/gpu-clock";
import { mediamtxListPaths } from "@/lib/helpers/mediamtx";
import { vstListSensors } from "@/lib/helpers/vst";
import type { OverviewSnapshot, GpuState, PodSummary } from "@/lib/types";

export type CollectorMode = "k8s";

export interface OverviewResult {
  snapshot: OverviewSnapshot;
  mode: CollectorMode;
  warnings: string[];
}

export interface PodsResult {
  pods: PodSummary[];
  warnings: string[];
}

/** Budget for each VSS backend probe (Kafka, VST, alert-bridge) on the
 *  overview. They run at once, so a dead backend costs the page this long. */
export const VSS_BACKEND_PROBE_MS = 3_000;

/** Rejects with "<what> timeout after N ms" when `p` has not settled in time. */
function withinBudget<T>(p: Promise<T>, what: string, ms = VSS_BACKEND_PROBE_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timeout after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function emptySnapshot(takenAt: string): OverviewSnapshot {
  return {
    takenAt,
    namespaces: {},
    nim: { ready: false, warmupPct: 0, queueDepth: 0 },
    gpus: [],
    kafka: {},
    s3: { bucket: s3BucketForRecordings(), objectCount: 0, bytesTotal: 0, growth24h: 0, bytesCapacity: CLUSTER.s3.capacityBytes, totalsState: "unavailable" },
    cameraSim: { instanceState: "unreachable", pathsReady: 0, pathsTotal: 0, cameras: [] },
  };
}

/** Parse `nvidia-smi --query-gpu=...` CSV output into GpuState[].
 *  Header: index, name, memory.total, memory.used, utilization.gpu,
 *          temperature.gpu, power.draw  (units: MiB, MiB, %, C, W). */
function parseNvidiaSmiCsv(out: string): GpuState[] {
  const gpus: GpuState[] = [];
  for (const line of out.split("\n")) {
    const cols = line.split(",").map((s) => s.trim());
    if (cols.length < 7 || !cols[0] || isNaN(parseInt(cols[0], 10))) continue;
    const index = parseInt(cols[0], 10);
    const memTotal = parseFloat(cols[2]) || 0;
    const memUsed = parseFloat(cols[3]) || 0;
    gpus.push({
      index,
      name: cols[1] || `GPU ${index}`,
      memoryUsedMiB: memUsed,
      memoryTotalMiB: memTotal || 1,
      utilGpu: parseFloat(cols[4]) || 0,
      utilSource: "gpu_util",
      utilMem: memTotal > 0 ? (memUsed / memTotal) * 100 : 0,
      tempC: parseFloat(cols[5]) || 0,
      powerW: parseFloat(cols[6]) || 0,
      processes: [],
    });
  }
  return gpus;
}

async function collectK8sOverview(
  takenAt: string,
  warnings: string[],
): Promise<OverviewSnapshot> {
  // Read now, used below: whether the AI Factory has the box (VSS at 0).
  // Cached 10 s, bounded at 3 s, never rejects (box-mode.ts).
  const boxModeRead = getBoxMode();
  const namespaces: OverviewSnapshot["namespaces"] = {};
  const nsListResults = await Promise.allSettled(
    watchedNamespaces().map(async (ns) => {
      const pods = await listAllPodsInNs(coreV1(), ns);
      return { ns, pods };
    })
  );

  for (const result of nsListResults) {
    if (result.status === "rejected") {
      warnings.push(`K8s pod list failed: ${String(result.reason)}`);
      continue;
    }
    const { ns, pods } = result.value;
    let total = 0, ready = 0, failed = 0;
    for (const pod of pods) {
      total++;
      const phase = pod.status?.phase;
      if (phase === "Failed" || phase === "Unknown") {
        failed++;
      } else if (
        phase === "Succeeded" ||
        pod.status?.conditions?.find(
          (c) => c.type === "Ready" && c.status === "True"
        )
      ) {
        // Succeeded = completed Job (terminal success, no Ready condition);
        // count it as ready so the namespace ratio isn't dragged below total.
        ready++;
      }
    }
    namespaces[ns] = { total, ready, failed };
  }

  let nim: OverviewSnapshot["nim"] = { ready: false, warmupPct: 0, queueDepth: 0 };
  try {
    // Helm: NIM pods are in vss-<profile> namespace, named nvidia-nemotron-nano-9b-v2-*.
    // Legacy: NIM pods are in rtvi namespace.
    const nimNs = CLUSTER.rtvi.nimNamespace;
    const nimPods_ = await listAllPodsInNs(coreV1(), nimNs);
    const nimPods = nimPods_.filter((p) =>
      p.metadata?.name?.includes("nim") || p.metadata?.name?.includes("nemotron") || p.metadata?.name?.includes("cosmos") || p.metadata?.name?.includes("vlm")
    );
    const anyReady = nimPods.some((p) =>
      p.status?.conditions?.find(
        (c) => c.type === "Ready" && c.status === "True"
      )
    );
    nim = { ready: anyReady, warmupPct: anyReady ? 100 : 0, queueDepth: 0 };
  } catch (err) {
    warnings.push(`NIM status failed: ${String(err)}`);
  }

  const gpus: GpuState[] = [];
  const gpuQueries = [
    "DCGM_FI_DEV_FB_USED",
    "DCGM_FI_DEV_FB_TOTAL",
    "DCGM_FI_DEV_GPU_TEMP",
    "DCGM_FI_DEV_POWER_USAGE",
    // Some DCGM exporter builds emit FB_FREE but not FB_TOTAL — derive total
    // from used + free in that case (see memoryTotalMiB below).
    "DCGM_FI_DEV_FB_FREE",
  ] as const;

  // GPU busy is bursty on a frame-sampled VLM pipeline, so the tile reads a
  // 2-min rolling average of the per-GPU deduplicated series (gpu-busy.ts).
  const [gpuResults, busy, clocks] = await Promise.all([
    Promise.all(gpuQueries.map((q) => promQuery(q))),
    collectGpuBusy({ window: "2m" }),
    collectGpuClocks(),
  ]);

  for (const r of gpuResults) {
    if (r.warning) warnings.push(r.warning);
  }
  warnings.push(...busy.warnings, ...clocks.warnings);

  const [fbUsedRes, fbTotalRes, tempRes, powerRes, fbFreeRes] = gpuResults;

  // Per GPU index, never results[0] — same helpers stream-density.ts uses, so
  // the two collectors can't drift on how a multi-card node is keyed.
  const { indices, nameByGpu } = gpuIndices([
    { results: busyIndexSeries(busy.byGpu) },
    fbUsedRes,
    fbTotalRes,
    tempRes,
    powerRes,
    fbFreeRes,
  ]);

  for (const gpuIdx of indices) {
    const fbUsed = deviceValue(fbUsedRes.results, gpuIdx);
    const fbTotal = deviceValue(fbTotalRes.results, gpuIdx);
    const fbFree = deviceValue(fbFreeRes.results, gpuIdx);
    // Prefer FB_TOTAL; fall back to used+free when the exporter omits TOTAL.
    const memTotal = fbTotal || (fbUsed + fbFree) || 1;

    gpus.push({
      index: parseInt(gpuIdx, 10) || 0,
      name: nameByGpu.get(gpuIdx) ?? `GPU ${gpuIdx}`,
      memoryUsedMiB: fbUsed,
      memoryTotalMiB: memTotal,
      ...busyFieldsFor(busy.byGpu, gpuIdx),
      utilMem: fbTotal > 0 ? (fbUsed / fbTotal) * 100 : 0,
      tempC: deviceValue(tempRes.results, gpuIdx),
      powerW: deviceValue(powerRes.results, gpuIdx),
      ...clocks.forGpu(gpuIdx),
      processes: [],
    });
  }

  const bucket = s3BucketForRecordings();
  let s3: OverviewSnapshot["s3"] = {
    bucket,
    objectCount: 0,
    bytesTotal: 0,
    growth24h: 0,
    bytesCapacity: CLUSTER.s3.capacityBytes,
    totalsState: "unavailable",
  };
  // Read the cached stats rather than walking the bucket here. Counting objects
  // means listing them — S3 has no O(1) count — so this was ~197 sequential
  // round-trips at 196k objects, and it grew with the recordings. Sequential
  // with every other section, it made this collector 22 s on pyramid-showroom
  // against a 5 s auto-refresh, on the page the kiosk display renders (ISVD-593).
  try {
    const { stats, refreshing } = bucketStatsCached(bucket);
    s3 = { ...s3, totalsState: bucketTotalsState(stats, refreshing) };
    if (stats) {
      // The cache is a full paginated walk of the bucket; `truncated` means it
      // stopped at BUCKET_SCAN_OBJECT_CAP and every figure here is a floor,
      // which the KPI card and the kiosk tile have to say.
      s3 = {
        bucket: stats.bucket,
        objectCount: stats.objectCount,
        bytesTotal: stats.bytesTotal,
        growth24h: stats.bytesLast24h,
        bytesCapacity: CLUSTER.s3.capacityBytes,
        totalsState: bucketTotalsState(stats, refreshing),
      };
    } else if (refreshing) {
      // Cold cache: the scan is running. Zeros for one refresh cycle, then real
      // numbers — rather than a 22 s wait for the whole page.
      warnings.push("S3 stats still loading (first bucket scan in flight)");
    }
  } catch (err) {
    warnings.push(`S3 stats failed: ${describeS3Error(err)}`);
  }


  // ── The VSS backends: Kafka, VST, the alert-bridge ─────────────────────────
  // All three are scaled to 0 while the AI Factory has the box (its GPU mode
  // is not `vss`), and any of them can be down on a running box. They are
  // probed at once, each bounded by VSS_BACKEND_PROBE_MS, so a dead backend
  // costs the page one budget at most — never the sum of their timeouts
  // (Kafka 6 s + VST 15 s + alert-bridge 15 s, one after the other, made the
  // overview take 8–27 s with VSS scaled to 0). While the box is paused they
  // are not probed at all: their figures read unknown, never a false 0.
  // cluster-refs is the canonical topic source (calibrated per profile). Default
  // to the two core pipeline topics the alert worker consumes; querying topics
  // that don't exist on the broker yields null lag for every topic, which the
  // KPI renders as a false "brokers unreachable". KAFKA_TOPICS overrides.
  const topics = process.env.KAFKA_TOPICS
    ? process.env.KAFKA_TOPICS.split(",").map((t) => t.trim()).filter(Boolean)
    : [CLUSTER.kafka.topics.visionLlm, CLUSTER.kafka.topics.incidents];
  const kafka: OverviewSnapshot["kafka"] = {};
  for (const topic of topics) kafka[topic] = { topic, retainedMsgs: null };

  let cameraSim: OverviewSnapshot["cameraSim"] = {
    instanceState: "unreachable",
    pathsReady: 0,
    pathsTotal: 0,
    cameras: [],
  };

  const vssPaused = isBoxPaused(await boxModeRead);
  if (vssPaused) {
    warnings.push(PAUSED_HEADLINE);
  } else {
    // Each probe returns its result rather than writing the snapshot, so one
    // that outlives its budget cannot change what was already returned.
    const probeKafka = async (): Promise<OverviewSnapshot["kafka"] | string> => {
      const { instance: kafkaInstance } = getKafka();
      if (!kafkaInstance) return "Kafka not configured — KAFKA_BROKERS not set";
      const depths: OverviewSnapshot["kafka"] = {};
      const admin = kafkaInstance.admin();
      await admin.connect();
      try {
        for (const topic of topics) {
          // Topic depth = high − low watermark (messages retained in the
          // topic), NOT consumer-group lag. null = couldn't measure (≠ a real 0).
          let depth: number | null = null;
          try {
            const offsets = await admin.fetchTopicOffsets(topic);
            depth = offsets.reduce((sum, p) => sum + parseInt(p.high, 10) - parseInt(p.low, 10), 0);
          } catch {
            // per-topic failure → leave depth null (unknown), not 0.
          }
          depths[topic] = { topic, retainedMsgs: depth };
        }
      } finally {
        admin.disconnect().catch(() => {});
      }
      return depths;
    };

    const probeVst = async () => {
      // VST is the source-agnostic camera registry — every sensor it records,
      // regardless of which source (GCP sim, AWS sim, or real cameras) feeds it.
      // Liveness is the VST sensor's own online state; the console no longer
      // classifies cameras as synthetic vs real or probes a privileged mediamtx.
      const vst = await vstListSensors();
      const seen = new Set<string>();
      const cameras: NonNullable<OverviewSnapshot["cameraSim"]["cameras"]> = [];
      for (const s of vst.sensors) {
        const name = typeof s.name === "string" ? s.name : "";
        if (!name || seen.has(name) || s.status === "removed") continue;
        seen.add(name);
        cameras.push({ name, live: s.status === "online" });
      }
      cameras.sort((a, b) => a.name.localeCompare(b.name));
      const sim: OverviewSnapshot["cameraSim"] = {
        instanceState: vst.warning ? "unreachable" : "running",
        pathsReady: cameras.filter((c) => c.live).length,
        pathsTotal: cameras.length,
        cameras,
      };
      return { sim, warning: vst.warning };
    };

    // VLM-ingestion = cameras with an active realtime alert rule, i.e.
    // actually feeding the alert pipeline (not just VST-registered/online).
    // Reuses the same signal /cameras surfaces via helpers/ingestion.ts.
    const probeIngestion = async () => {
      const { listIngestingCameras } = await import("@/lib/helpers/ingestion");
      return listIngestingCameras();
    };

    const [kafkaRes, vstRes, ingestRes] = await Promise.allSettled([
      withinBudget(probeKafka(), "Kafka probe"),
      withinBudget(probeVst(), "VST sensor list"),
      withinBudget(probeIngestion(), "alert-bridge rules"),
    ]);
    if (kafkaRes.status === "rejected") {
      // Broker unreachable / timed out — depth stays unknown, NOT zero.
      // Surfacing 0 here would render a false "OK" while the cluster is down.
      warnings.push(`Kafka admin failed: ${String(kafkaRes.reason)}`);
    } else if (typeof kafkaRes.value === "string") {
      warnings.push(kafkaRes.value);
    } else {
      Object.assign(kafka, kafkaRes.value);
    }
    if (vstRes.status === "rejected") {
      warnings.push(`VST sensor list failed: ${String(vstRes.reason)}`);
    } else {
      if (vstRes.value.warning) warnings.push(vstRes.value.warning);
      cameraSim = vstRes.value.sim;
    }
    // Kept apart from the VST result so a broken alert-bridge probe degrades
    // only this sub-count, never the cameras KPI itself.
    if (ingestRes.status === "rejected") {
      warnings.push(`VLM ingestion status failed: ${String(ingestRes.reason)}`);
    } else if (ingestRes.value.warning) {
      warnings.push(ingestRes.value.warning);
    } else {
      const known = cameraSim.cameras ?? [];
      cameraSim.ingestingCount = known.filter((c) => ingestRes.value.ingesting.has(c.name)).length;
    }
  }

  // Recording-recovery counts — pure in-memory read of the reconcile loop's
  // guarded auto-heal state, no extra I/O. Best-effort: omit on failure.
  let recording: OverviewSnapshot["recording"];
  try {
    const { getRecoveryStates } = await import("@/lib/reconcile/recording-recovery");
    let recovering = 0;
    let degraded = 0;
    for (const s of getRecoveryStates().values()) {
      if (s === "recovering") recovering++;
      else degraded++;
    }
    recording = { recovering, degraded };
  } catch {
    // Recovery module unavailable — leave `recording` unset rather than fail the snapshot.
  }

  return {
    takenAt,
    namespaces,
    nim,
    gpus,
    kafka,
    s3,
    cameraSim,
    recording,
  };
}

/** Always-resolves overview collector. Any unhandled error during collection
 *  is captured into `warnings` and a degraded (empty-but-valid) snapshot is
 *  returned, so the page never has to handle "the call itself failed." */
export async function collectOverviewSnapshot(): Promise<OverviewResult> {
  const warnings: string[] = [];
  const takenAt = new Date().toISOString();
  const mode: CollectorMode = "k8s";
  try {
    const snapshot = await collectK8sOverview(takenAt, warnings);
    return { snapshot, mode, warnings };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.error("collector threw", { err });
    warnings.push(`collector threw: ${reason}`);
    return { snapshot: emptySnapshot(takenAt), mode, warnings };
  }
}

function podAge(startTime: Date | string | undefined): string {
  if (!startTime) return "?";
  const ms = Date.now() - new Date(startTime).getTime();
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h${mins % 60}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d${hrs % 24}h`;
}

function summarisePod(pod: V1Pod, ns: string): PodSummary {
  const phase = (pod.status?.phase ?? "Unknown") as PodSummary["phase"];
  const containers = pod.status?.containerStatuses ?? [];
  const restarts = containers.reduce((s, c) => s + (c.restartCount ?? 0), 0);
  const ready =
    pod.status?.conditions?.some(
      (c) => c.type === "Ready" && c.status === "True"
    ) ?? false;

  const gpuAnnotation = pod.metadata?.annotations?.["nvidia.com/gpu.present"];
  const gpus = gpuAnnotation ? 1 : undefined;

  return {
    namespace: ns,
    name: pod.metadata?.name ?? "?",
    phase,
    ready,
    restarts,
    age: podAge(pod.status?.startTime),
    node: pod.spec?.nodeName,
    gpus,
    containers: (pod.spec?.containers ?? []).map((c) => c.name),
  };
}

/** Always-resolves pods collector. Mirrors collectOverviewSnapshot's
 *  failure-tolerant contract: warnings, never throws. `nsFilter` accepts
 *  a single namespace name (or "all" / undefined for every watched ns). */
export async function collectPodSummaries(nsFilter?: string): Promise<PodsResult> {
  const warnings: string[] = [];
  try {
    const namespaces = !nsFilter || nsFilter === "all" ? watchedNamespaces() : [nsFilter];
    const pods: PodSummary[] = [];

    await Promise.allSettled(
      namespaces.map(async (namespace) => {
        try {
          const podItems = await listAllPodsInNs(coreV1(), namespace);
          for (const pod of podItems) {
            pods.push(summarisePod(pod, namespace));
          }
        } catch (err) {
          warnings.push(`Failed to list pods in ${namespace}: ${String(err)}`);
        }
      })
    );

    return { pods, warnings };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.error("pods collector threw", { err });
    warnings.push(`collector threw: ${reason}`);
    return { pods: [], warnings };
  }
}
