// Client-safe pieces of the access log: the time ranges `/access` offers and the
// API's response shape. The store is `access-log.ts`.
import type { AccessRow } from "./access-log";

export const ACCESS_PAGE = "/access";

export const ACCESS_RANGES = {
  "24h": { label: "Last 24 h", hours: 24 },
  "7d": { label: "Last 7 days", hours: 7 * 24 },
  "90d": { label: "Last 90 days", hours: 90 * 24 },
} as const;

export type AccessRange = keyof typeof ACCESS_RANGES;

export function isAccessRange(v: unknown): v is AccessRange {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(ACCESS_RANGES, v);
}

export interface AccessResponse {
  range: AccessRange;
  since: string;
  to: string;
  total: number;
  rows: AccessRow[];
  /** False when the server is not stamping the socket address (`installPeerHeader` did not run): every address is unknown. */
  peerHeaderInstalled: boolean;
  /** Proxies whose `X-Forwarded-For` is believed (`CONSOLE_TRUSTED_PROXIES`). */
  trustedProxies: number;
}
