import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { listAccess } from "@/lib/access-log";
import { ACCESS_PAGE, ACCESS_RANGES, isAccessRange, type AccessResponse } from "@/lib/access-shared";
import { PEER_FLAG_ENV, TRUSTED_PROXIES_ENV, parseTrustedProxies } from "@/lib/client-address";

export const dynamic = "force-dynamic";

const LIMIT = 1000;

/**
 * GET /api/access?range=24h|7d|90d&vss=1&hideSelf=1 — the access log
 * (`src/lib/access-log.ts`), newest first, at most 1,000 rows (`total` counts
 * them all). `vss=1`: Start-VSS request transitions only. `hideSelf=1`: leave
 * out views of `/access` itself. Read-only; behind the session like every route.
 * A log that cannot be read answers 503, never an empty list.
 */
export async function GET(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const params = new URL(req.url).searchParams;
  const range = params.get("range") ?? "24h";
  if (!isAccessRange(range)) {
    return NextResponse.json({ error: `range must be one of ${Object.keys(ACCESS_RANGES).join(", ")}` }, { status: 400 });
  }
  const now = new Date();
  const since = new Date(now.getTime() - ACCESS_RANGES[range].hours * 3_600_000);

  try {
    const { rows, total } = listAccess({
      since,
      vssOnly: params.get("vss") === "1",
      hidePage: params.get("hideSelf") === "1" ? ACCESS_PAGE : null,
      limit: LIMIT,
    });
    const body: AccessResponse = {
      range,
      since: since.toISOString(),
      to: now.toISOString(),
      total,
      rows,
      peerHeaderInstalled: process.env[PEER_FLAG_ENV] === "1",
      trustedProxies: parseTrustedProxies(process.env[TRUSTED_PROXIES_ENV]).length,
    };
    return NextResponse.json(body);
  } catch (err) {
    return NextResponse.json(
      { error: `access log unreadable: ${err instanceof Error ? err.message : String(err)}` },
      { status: 503 },
    );
  }
}
