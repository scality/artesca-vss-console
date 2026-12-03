import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { classifyBeacon } from "@/lib/visits";
import { recordVisit, summarizeVisits, visitsDir } from "@/lib/visit-journal";
import { clientAddress } from "@/lib/client-address";

export const dynamic = "force-dynamic";

const DEFAULT_DAYS = 7;
const MAX_DAYS = 90;
/** A beacon body is ~80 bytes; anything much larger is not one. */
const MAX_BEACON_BYTES = 1024;

/**
 * GET /api/visits?days=N — whether a person uses the console: page views per
 * UTC day and per page over the last N days (default 7, 1..90), the last view,
 * distinct tabs, and the minutes an open page was seen. Read from the visit
 * journal (`src/lib/visit-journal.ts`). A journal that does not exist yet is
 * zero views; one that cannot be read answers 503, never zeros.
 */
export async function GET(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const raw = new URL(req.url).searchParams.get("days");
  const days = raw === null || raw === "" ? DEFAULT_DAYS : Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    return NextResponse.json({ error: `days must be an integer from 1 to ${MAX_DAYS}` }, { status: 400 });
  }

  try {
    return NextResponse.json(await summarizeVisits(days));
  } catch (err) {
    return NextResponse.json(
      { error: `visit journal unreadable at ${visitsDir()}: ${err instanceof Error ? err.message : String(err)}` },
      { status: 503 },
    );
  }
}

/**
 * POST /api/visits — `VisitBeacon`'s report of an App Router navigation or of
 * an open, visible tab (`{ event, page, tab }`). Always 204, whatever it does
 * with the body: the page never waits on, retries or shows the journal. Not
 * kiosk-guarded on purpose — it changes no configuration, and the kiosk wall is
 * exactly the screen left open it is meant to see.
 */
export async function POST(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const text = await req.text();
    if (text.length <= MAX_BEACON_BYTES) {
      const c = classifyBeacon(req.headers, JSON.parse(text));
      if (c.kind === "view") void recordVisit({ kind: "view", via: c.via, page: c.page, ua: c.ua, tab: c.tab, address: clientAddress(req.headers) });
      else if (c.kind === "seen") void recordVisit({ kind: "seen", page: c.page, ua: c.ua, tab: c.tab });
    }
  } catch {
    // a body that is not JSON: nothing to journal
  }
  return new NextResponse(null, { status: 204 });
}
