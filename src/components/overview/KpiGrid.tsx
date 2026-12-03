"use client";

import { KpiCard } from "@/components/KpiCard";
import { StatusBadge } from "@/components/StatusBadge";
import type { OverviewSnapshot } from "@/lib/types";
import { formatBytes } from "@/lib/format-bytes";
import { busiestGpuHeadline } from "@/lib/gpu-kpi";
import { floorPrefix, hasBucketTotals } from "@/lib/storage/bucket-scan";

interface KpiGridProps {
  data: OverviewSnapshot;
}

export function KpiGrid({ data }: KpiGridProps) {
  // Aggregate pod counts across all namespaces
  const totalPods = Object.values(data.namespaces).reduce(
    (acc, ns) => ({ total: acc.total + ns.total, ready: acc.ready + ns.ready }),
    { total: 0, ready: 0 }
  );

  // GPU headline is the busiest card, named by index — not an average across
  // cards, which reads a saturated card as comfortable headroom when it sits
  // next to one idle by design. See src/lib/gpu-kpi.ts.
  const gpuHeadline = busiestGpuHeadline(data.gpus);

  // Kafka topic depth (messages retained) — null means "unreachable", not 0.
  // Informational: depth is not consumer lag, so a non-zero value isn't "bad".
  const kafkaEntries = Object.values(data.kafka);
  const measuredDepth = kafkaEntries
    .map((k) => k.retainedMsgs)
    .filter((v): v is number => v !== null);
  const kafkaUnreachable = kafkaEntries.length > 0 && measuredDepth.length === 0;
  const kafkaDepthSum = measuredDepth.reduce((s, v) => s + v, 0);

  // S3 capacity usage + 24h growth. The totals are a full paginated scan of
  // the recordings bucket: until it has finished once they are unknown (not 0),
  // and when it stopped at its cap they are floors — the card says which.
  const totalsState = data.s3.totalsState;
  const totalsKnown = hasBucketTotals(totalsState);
  const floor = floorPrefix(totalsState);
  const hasCapacity = data.s3.bytesCapacity > 0;
  const usedPct = hasCapacity
    ? (data.s3.bytesTotal / data.s3.bytesCapacity) * 100
    : 0;
  const totalSize = !totalsKnown
    ? "—"
    : hasCapacity
      ? `${floor}${formatBytes(data.s3.bytesTotal)} / ${formatBytes(data.s3.bytesCapacity)}`
      : `${floor}${formatBytes(data.s3.bytesTotal)}`;
  const objectsLabel =
    totalsState === "pending"
      ? "counting objects…"
      : totalsState === "unavailable"
        ? "object count unavailable"
        : totalsState === "truncated"
          ? `${floor}${data.s3.objectCount.toLocaleString()} objects (scan capped)`
          : `${data.s3.objectCount.toLocaleString()} objects`;
  const usedLabel = hasCapacity && totalsKnown
    ? ` · ${floor}${usedPct < 0.1 ? "<0.1" : usedPct.toFixed(1)}% used`
    : "";
  // Average write rate over the 24h window, in the largest sensible unit.
  const growthAvgBps = data.s3.growth24h / 86400;
  const growthRate =
    growthAvgBps >= 1e6
      ? `${(growthAvgBps / 1e6).toFixed(1)} MB/s`
      : growthAvgBps >= 1e3
        ? `${(growthAvgBps / 1e3).toFixed(0)} kB/s`
        : null;
  const growthLabel = !totalsKnown
    ? ""
    : data.s3.growth24h > 0
      ? ` · +${floor}${formatBytes(data.s3.growth24h)} (24h${growthRate ? `, ${growthRate}` : ""})`
      : " · no growth (24h)";
  const totalSizeSub = `${objectsLabel}${usedLabel}${growthLabel}`;
  const cams = data.cameraSim.cameras ?? [];
  const camsLive = cams.filter((c) => c.live).length;
  // Cameras actually feeding the VLM alert pipeline (distinct from "VST
  // online") — undefined when the alert-bridge signal couldn't be read, in
  // which case the sub-count is omitted rather than showing a false 0.
  const camsIngesting = data.cameraSim.ingestingCount;

  return (
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
      <KpiCard
        label="Pods Ready"
        value={`${totalPods.ready}/${totalPods.total}`}
        sub={`across ${Object.keys(data.namespaces).length} namespaces`}
        trend={
          totalPods.ready === totalPods.total
            ? "up"
            : totalPods.ready < totalPods.total * 0.8
              ? "down"
              : "flat"
        }
      />

      <KpiCard
        label="NIM Warmup"
        value={`${data.nim.warmupPct}%`}
        footer={
          <div className="flex items-center gap-1.5">
            <StatusBadge
              health={data.nim.ready ? "ok" : "warn"}
              label={data.nim.ready ? "Ready" : "Warming"}
            />
            {data.nim.queueDepth > 0 && (
              <span className="text-xs text-muted-foreground">
                q:{data.nim.queueDepth}
              </span>
            )}
          </div>
        }
      />

      <KpiCard
        label={gpuHeadline.tileLabel}
        value={
          gpuHeadline.label ? `${gpuHeadline.label} · ${gpuHeadline.value}%` : "—"
        }
        sub={
          gpuHeadline.perCard
            ? [gpuHeadline.perCard, gpuHeadline.secondary].filter(Boolean).join(" · ")
            : "no GPUs reporting"
        }
        trend={
          gpuHeadline.value === null
            ? "flat"
            : gpuHeadline.value > 80
              ? "up"
              : gpuHeadline.value < 20
                ? "down"
                : "flat"
        }
      />

      <KpiCard
        label="Kafka Depth"
        value={kafkaUnreachable ? "—" : kafkaDepthSum.toLocaleString()}
        sub={kafkaUnreachable ? "brokers unreachable" : "msgs retained across topics"}
        trend="flat"
      />

      <KpiCard
        label="Total Size"
        value={totalSize}
        sub={totalSizeSub}
        trend={data.s3.growth24h > 0 ? "up" : "flat"}
      />

      <KpiCard
        label="Cameras"
        value={
          cams.length > 0
            ? `${camsLive}/${cams.length}`
            : `${data.cameraSim.pathsReady}/${data.cameraSim.pathsTotal}`
        }
        sub={
          cams.length > 0
            ? `${camsLive} live${camsIngesting !== undefined ? ` · ${camsIngesting} ingesting` : ""}`
            : "camera-sim"
        }
        footer={
          <StatusBadge
            health={
              data.cameraSim.instanceState === "running"
                ? "ok"
                : data.cameraSim.instanceState === "stopped"
                  ? "warn"
                  : "fail"
            }
            label={data.cameraSim.instanceState}
          />
        }
      />
    </div>
  );
}
