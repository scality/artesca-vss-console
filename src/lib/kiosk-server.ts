import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

/** What the routes that return log text answer: kiosk mode hides /logs, reads included. */
export const KIOSK_HIDES_LOGS = "this browser is in kiosk mode, which hides the logs; leave kiosk mode to read them";

/** 403 with `message` when the browser is in kiosk mode, else null. */
export async function rejectIfKiosk(message = "kiosk mode is read-only"): Promise<NextResponse | null> {
  const c = await cookies();
  if (c.get("kiosk")?.value === "1") {
    return NextResponse.json({ error: message }, { status: 403 });
  }
  return null;
}
