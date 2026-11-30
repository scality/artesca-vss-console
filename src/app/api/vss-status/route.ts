import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getVssStatus } from "@/lib/vss-status";

export const dynamic = "force-dynamic";

/**
 * Whether VSS is running — the box in `vss` mode and every VSS GPU workload
 * ready — cached ~5 s. Read-only; never fails: a read that cannot be made
 * answers `state: "unknown"` with the reason in `message`. The pages that show
 * live VSS state (/cameras, /topology, /incidents) poll it through VssGate.
 */
export async function GET() {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { state, mode, message, workloads } = await getVssStatus();
  return NextResponse.json({ state, mode, message, workloads });
}
