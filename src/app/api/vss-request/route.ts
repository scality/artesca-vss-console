import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { rejectIfKiosk } from "@/lib/kiosk-server";
import { getBoxMode } from "@/lib/box-mode";
import { pageOf, parseTabId, uaFamily } from "@/lib/visits";
import { createVssRequest, readVssRequests, viewOf } from "@/lib/vss-request";

export const dynamic = "force-dynamic";

/** `{}`, or `{ page, tab }` from the button: a few dozen bytes. */
const MAX_BODY_BYTES = 4096;

function unavailable(err: unknown): NextResponse {
  return NextResponse.json(
    { error: `vss request record unavailable: ${err instanceof Error ? err.message : String(err)}` },
    { status: 503 },
  );
}

/**
 * GET /api/vss-request — `{ pending, last }`. The AI Factory's server polls it
 * for a person's request to switch the box back to VSS; the Start-VSS banner
 * polls it for the request's state. `pending` is null once acknowledged, or 10
 * minutes after `requestedAt` (then `last.state` is `expired`). A record that
 * cannot be read answers 503, never "no request".
 */
export async function GET() {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await readVssRequests());
  } catch (err) {
    return unavailable(err);
  }
}

/**
 * POST /api/vss-request — a person asks for the box to switch from the LLM back
 * to VSS (the Start-VSS button). Records the request; the console switches
 * nothing itself. 409 `already-vss` when the mode record says `vss`; 200 with
 * the request still pending (idempotent); else 202 with the new one. Guarded
 * like every mutating UI route: session, then kiosk.
 */
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const blocked = await rejectIfKiosk();
  if (blocked) return blocked;
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return NextResponse.json({ error: `body over ${MAX_BODY_BYTES} bytes` }, { status: 413 });
  let body: unknown;
  try {
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return NextResponse.json({ error: "body: not JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "body: a JSON object" }, { status: 400 });
  }

  const { mode } = await getBoxMode();
  if (mode === "vss") return NextResponse.json({ error: "already-vss" }, { status: 409 });

  // Page and tab as the visit journal stores them; anything else is dropped, never stored.
  const { page, tab } = body as Record<string, unknown>;
  const meta = {
    page: typeof page === "string" && page.startsWith("/") && page.length <= 200 ? pageOf(page.split("?")[0]) : undefined,
    tab: typeof tab === "string" ? (parseTabId(tab) ?? undefined) : undefined,
    ua: uaFamily(req.headers.get("user-agent")) ?? undefined,
  };
  try {
    const { created, request } = await createVssRequest(meta);
    return NextResponse.json({ request: viewOf(request) }, { status: created ? 202 : 200 });
  } catch (err) {
    return unavailable(err);
  }
}
