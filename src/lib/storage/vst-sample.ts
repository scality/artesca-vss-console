import "server-only";

import {
  type S3Client,
  ListObjectsV2Command,
  type _Object as S3Object,
} from "@aws-sdk/client-s3";

/**
 * Picking the objects that describe what a VST bucket is doing right now.
 *
 * Lives here rather than in the route because it is pure S3 traversal with no
 * request context, and because the route cannot be imported by a unit test (it pulls
 * in next-auth, which pulls in next/server).
 *
 * Every listing here is followed to its last page. Each one is small — a stream id,
 * year, month, day or hour directory — but a single page stops at 1,000 entries, and an
 * hour of 1-second segments is 3,600 objects: a first page alone would be the
 * oldest 1,000 keys of that hour, not the hour.
 */

/** Every page of one `ListObjectsV2` listing: Contents and CommonPrefixes. */
export async function listAllPages(
  s3: S3Client,
  input: { Bucket: string; Prefix?: string; Delimiter?: string },
): Promise<{ contents: S3Object[]; prefixes: string[] }> {
  const contents: S3Object[] = [];
  const prefixes: string[] = [];
  let token: string | undefined;
  do {
    const resp = await s3.send(
      new ListObjectsV2Command({ ...input, ContinuationToken: token }),
    );
    contents.push(...(resp.Contents ?? []));
    for (const p of resp.CommonPrefixes ?? []) {
      if (typeof p.Prefix === "string") prefixes.push(p.Prefix);
    }
    token = resp.IsTruncated === false ? undefined : resp.NextContinuationToken;
  } while (token);
  return { contents, prefixes };
}

/**
 * The newest immediate child "directory" under `prefix`, or null when there is none.
 *
 * ⚠ Ordered NUMERICALLY where the segment is numeric, not lexicographically. VST
 * writes hour directories UNPADDED — `.../2026/08/14/9/` — so a lexicographic max
 * picks "9" over "10" and would report the 9am recordings as the newest of a day
 * that ran until 10am. Month and day are zero-padded, so only the hour level is
 * actually affected today; comparing numerically costs nothing and does not depend
 * on that staying true.
 *
 * `accept` keeps only the child segments it returns true for — the year level uses
 * it so a 3.2.1 root (`<stream-id>/`) never picks a resolution sibling as a year.
 */
export async function newestChildPrefix(
  s3: S3Client,
  bucket: string,
  prefix: string,
  accept: (segment: string) => boolean = () => true,
): Promise<string | null> {
  const segment = (p: string) => p.slice(prefix.length).replace(/\/$/, "");
  const { prefixes: listed } = await listAllPages(s3, {
    Bucket: bucket,
    Prefix: prefix,
    Delimiter: "/",
  });
  const children = listed.filter((p) => accept(segment(p)));
  if (children.length === 0) return null;
  const allNumeric = children.every((p) => /^\d+$/.test(segment(p)));
  const sorted = [...children].sort((a, b) =>
    allNumeric
      ? Number(segment(a)) - Number(segment(b))
      : segment(a).localeCompare(segment(b)),
  );
  return sorted[sorted.length - 1];
}

/** A resolution directory, `1920x1080`, written by streamprocessing 3.3.0. */
const RESOLUTION_SEGMENT = /^\d+x\d+$/;
/** A year directory, the first date level of every layout. */
const YEAR_SEGMENT = /^\d{4}$/;

/**
 * The prefixes under which a sensor's `YYYY/MM/DD/HH/` tree starts.
 *
 * Two layouts are live, because the recorder version differs per cluster:
 *
 * - streamprocessing 3.2.1: `<stream-id>/<YYYY>/<MM>/<DD>/<HH>/<epoch-ms>.mkv`
 * - streamprocessing 3.3.0: `<stream-id>/<WxH>/<YYYY>/<MM>/<DD>/<HH>/<epoch-ms>.mkv`
 *
 * Measured on Pyramid 2026-12-07, 42 sensor prefixes: 3.2.1 keys are stored with
 * a single slash after the stream id (`1cb7bbbd-…/2026/12/07/6/1796620706223.mkv`),
 * 3.3.0 keys carry the resolution (`0381a2b4-…/1920x1080/2026/12/07/12/1796641243262.mkv`).
 * An empty segment (`<stream-id>//<YYYY>/…`) is accepted too, so a store that keeps a
 * doubled slash is walked the same way. One stream id may hold several roots — both
 * layouts across an upgrade, or two resolutions after the camera changed — and all
 * of them are walked.
 */
export async function dateRoots(
  s3: S3Client,
  bucket: string,
  sensorId: string,
): Promise<string[]> {
  const base = `${sensorId}/`;
  const { prefixes } = await listAllPages(s3, { Bucket: bucket, Prefix: base, Delimiter: "/" });
  const roots = new Set<string>();
  for (const p of prefixes) {
    const segment = p.slice(base.length).replace(/\/$/, "");
    if (YEAR_SEGMENT.test(segment)) roots.add(base);
    else if (segment === "" || RESOLUTION_SEGMENT.test(segment)) roots.add(p);
  }
  return [...roots];
}

/** `[year, month, day, hour]` of an hour prefix `…/YYYY/MM/DD/HH/`. */
function hourTuple(hourPrefix: string): number[] {
  return hourPrefix.replace(/\/$/, "").split("/").slice(-4).map(Number);
}

function compareTuples(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Objects from the newest recorded hours of the given sensors.
 *
 * Replaces a single unpaginated `ListObjectsV2({MaxKeys: 500})` over the whole
 * bucket. That call returns the LEXICOGRAPHICALLY first 500 keys, and keys start
 * with the stream id (layouts: {@link dateRoots}) — so it only ever saw the sensors
 * whose UUID sorts earliest, then sorted those by LastModified and called them recent.
 *
 * Measured on pyramid-showroom 2026-08-14: 74 sensor prefixes, ≥300k objects. The
 * 500-key window fell entirely inside `01a8a42c-…`, a sensor deleted on Aug 6, so
 * "Recent objects" showed 190-hour-old segments from a camera that no longer exists
 * while all five live cameras were writing 36 MB segments every minute. Every metric
 * derived from that window — the size histogram, segment-duration percentiles — was
 * describing a dead sensor.
 *
 * Walks the date path per sensor instead (date roots, then year → month → day →
 * hour, newest at each level), which is ~5 small requests per sensor: measured 28ms
 * for a day listing and 20ms for an hour's objects, against 1.4s for one bucket-wide
 * delimiter list. The newest `hoursPerSensor` hours are taken across every root of
 * the sensor, so the objects listed stay bounded to those hours whichever layout
 * wrote them.
 */
export async function sampleNewestBySensor(
  s3: S3Client,
  bucket: string,
  sensorIds: string[],
  hoursPerSensor = 2,
): Promise<S3Object[]> {
  const perSensor = await Promise.all(
    sensorIds.map(async (id) => {
      try {
        const roots = await dateRoots(s3, bucket, id);
        // Per root: descend to the newest day (year → month → day), then list that
        // day's hour directories.
        const hourLists = await Promise.all(
          roots.map(async (root) => {
            let dayPrefix = await newestChildPrefix(s3, bucket, root, (seg) =>
              YEAR_SEGMENT.test(seg),
            );
            for (let level = 0; level < 2 && dayPrefix; level++) {
              dayPrefix = await newestChildPrefix(s3, bucket, dayPrefix);
            }
            if (!dayPrefix) return [];
            const { prefixes } = await listAllPages(s3, {
              Bucket: bucket,
              Prefix: dayPrefix,
              Delimiter: "/",
            });
            return prefixes;
          }),
        );
        // The newest `hoursPerSensor` hour directories across all roots, so the
        // percentiles have more than one segment to difference.
        const hours = hourLists
          .flat()
          .sort((a, b) => compareTuples(hourTuple(a), hourTuple(b)))
          .slice(-hoursPerSensor);
        const pages = await Promise.all(
          hours.map((h) => listAllPages(s3, { Bucket: bucket, Prefix: h })),
        );
        return pages.flatMap((p) => p.contents);
      } catch {
        // One unreadable sensor must not empty the whole sample.
        return [];
      }
    }),
  );
  return perSensor.flat();
}
