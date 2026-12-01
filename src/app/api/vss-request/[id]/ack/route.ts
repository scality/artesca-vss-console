import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { rejectIfKiosk } from "@/lib/kiosk-server";
import { ACK_MESSAGE_MAX, ACK_STATES, type VssRequestAck } from "@/lib/vss-request-shared";
import { ackVssRequest, isRequestId, viewOf } from "@/lib/vss-request";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 4096;
const RUN_ID_MAX = 200;

/**
 * POST /api/vss-request/<id>/ack — the AI Factory's server reports what it did
 * with a request: `{ state: "started" | "refused" | "done" | "failed", runId?, message? }`
 * (message ≤ 500 characters). Allowed: pending → started | refused, started →
 * done | failed (`TRANSITIONS` in src/lib/vss-request.ts); anything else 409,
 * an unknown id 404, 200 `{ request }` otherwise.
 *
 * Admitted exactly as `POST /api/config-store/restore` admits the same caller:
 * the session (`auth()`, which `CONSOLE_DISABLE_AUTH=true` satisfies), then the
 * kiosk guard (a server-side fetch carries no kiosk cookie).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const blocked = await rejectIfKiosk();
  if (blocked) return blocked;
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return NextResponse.json({ error: `body over ${MAX_BODY_BYTES} bytes` }, { status: 413 });
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "body: a JSON object" }, { status: 400 });
  }
  const { state, runId, message } = body;
  if (typeof state !== "string" || !ACK_STATES.includes(state as VssRequestAck)) {
    return NextResponse.json({ error: `state: one of ${ACK_STATES.join(", ")}` }, { status: 400 });
  }
  if (runId !== undefined && (typeof runId !== "string" || runId.length > RUN_ID_MAX)) {
    return NextResponse.json({ error: `runId: a string of at most ${RUN_ID_MAX} characters` }, { status: 400 });
  }
  if (message !== undefined && (typeof message !== "string" || message.length > ACK_MESSAGE_MAX)) {
    return NextResponse.json({ error: `message: a string of at most ${ACK_MESSAGE_MAX} characters` }, { status: 400 });
  }

  const { id } = await params;
  if (!isRequestId(id)) return NextResponse.json({ error: `no request ${id}` }, { status: 404 });

  try {
    const r = await ackVssRequest(id, { state: state as VssRequestAck, runId, message });
    if (r.ok) return NextResponse.json({ request: viewOf(r.request) });
    if (r.status === 404) return NextResponse.json({ error: r.error }, { status: 404 });
    return NextResponse.json({ error: r.error, request: viewOf(r.request) }, { status: 409 });
  } catch (err) {
    return NextResponse.json(
      { error: `vss request record unavailable: ${err instanceof Error ? err.message : String(err)}` },
      { status: 503 },
    );
  }
}
