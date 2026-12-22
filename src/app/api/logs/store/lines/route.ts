// GET /api/logs/store/lines?namespace=&component=[&since=][&limit=][&filter=]
// The most recent stored lines of one component, also for a pod that no longer
// runs. 400 on a namespace outside COLLECTED_NAMESPACES, or on any value out of
// bounds; 502 with the reason when Loki cannot be read, so that an empty `lines`
// always means "no line".
// 403 in kiosk mode, which hides /logs.
import { type NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { KIOSK_HIDES_LOGS, rejectIfKiosk } from "@/lib/kiosk-server";
import { isLabelValue, recentLines } from "@/lib/helpers/loki";
import {
  DEFAULT_LINES,
  MAX_FILTER_LEN,
  MAX_LINES,
  SINCE_CHOICES,
  isCollectedNamespace,
  isSince,
} from "@/lib/log-store-shared";

export const dynamic = "force-dynamic";

function refuse(error: string) {
  return NextResponse.json({ error }, { status: 400 });
}

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const blocked = await rejectIfKiosk(KIOSK_HIDES_LOGS);
  if (blocked) return blocked;

  const sp = req.nextUrl.searchParams;
  const namespace = sp.get("namespace") ?? "";
  const component = sp.get("component") ?? "";
  const since = sp.get("since") ?? "1h";
  const limit = sp.get("limit") ?? String(DEFAULT_LINES);
  const filter = sp.get("filter") ?? "";
  if (!isCollectedNamespace(namespace)) return refuse("namespace is not one whose logs are stored");
  if (!isLabelValue(component)) return refuse("component must be a Kubernetes label value");
  if (!isSince(since)) return refuse(`since must be one of ${SINCE_CHOICES.join(", ")}`);
  if (!/^[0-9]{1,5}$/.test(limit) || Number(limit) < 1 || Number(limit) > MAX_LINES) {
    return refuse(`limit must be a number from 1 to ${MAX_LINES}`);
  }
  if (filter.length > MAX_FILTER_LEN) return refuse(`filter is limited to ${MAX_FILTER_LEN} characters`);

  const res = await recentLines(namespace, component, { limit: Number(limit), since, filter });
  if ("problem" in res) return NextResponse.json({ error: res.problem }, { status: 502 });
  return NextResponse.json(res);
}
