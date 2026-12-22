// GET /api/logs/store[?namespace=] — the stack's stored logs (Loki, data in S3):
// whether they can be read, where they are kept and for how long, and per
// component the lines of the last hour and the time of the last line.
// `namespace` narrows the list to one collected namespace (400 for any other).
// A Loki that cannot be read is an answer (`state`, `problem`), not an error.
// 403 in kiosk mode, which hides /logs.
import { type NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { KIOSK_HIDES_LOGS, rejectIfKiosk } from "@/lib/kiosk-server";
import { logStoreSummary } from "@/lib/helpers/loki";
import { isCollectedNamespace } from "@/lib/log-store-shared";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const blocked = await rejectIfKiosk(KIOSK_HIDES_LOGS);
  if (blocked) return blocked;

  const namespace = req.nextUrl.searchParams.get("namespace");
  if (namespace !== null && !isCollectedNamespace(namespace)) {
    return NextResponse.json({ error: "namespace is not one whose logs are stored" }, { status: 400 });
  }
  const summary = await logStoreSummary();
  if (namespace !== null) summary.components = summary.components.filter((c) => c.namespace === namespace);
  return NextResponse.json(summary);
}
