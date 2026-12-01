// The Start-VSS request as the routes return it — shared by the server store
// (src/lib/vss-request.ts), the routes and StartVssBanner. No server imports:
// client components import this file.

/**
 * - `pending`: recorded, not yet picked up by the AI Factory.
 * - `started`: the AI Factory's switch to VSS is running.
 * - `refused`: the AI Factory declined it (`message` says why).
 * - `done` / `failed`: how the switch ended.
 * - `expired`: nobody picked it up within VSS_REQUEST_TTL_MS.
 */
export type VssRequestState = "pending" | "started" | "refused" | "done" | "failed" | "expired";

/** The states an acknowledgement may set. */
export type VssRequestAck = "started" | "refused" | "done" | "failed";
export const ACK_STATES: readonly VssRequestAck[] = ["started", "refused", "done", "failed"];

/** A pending request that nobody acknowledges reads `expired` after this. */
export const VSS_REQUEST_TTL_MS = 10 * 60_000;

/** An acknowledgement's `message` is at most this long. */
export const ACK_MESSAGE_MAX = 500;

export interface VssRequestView {
  id: string;
  requestedAt: string;
  state: VssRequestState;
  updatedAt: string;
  page?: string;
  tab?: string;
  runId?: string;
  message?: string;
}

/** `GET /api/vss-request`. */
export interface VssRequestStatus {
  pending: { id: string; requestedAt: string } | null;
  last: { id: string; requestedAt: string; state: VssRequestState; updatedAt: string; runId?: string; message?: string } | null;
}
