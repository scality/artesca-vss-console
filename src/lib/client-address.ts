// The client address the access log (`access-log.ts`) records for a request.
// Pure apart from `installPeerHeader`, and imported by the proxy, so nothing here
// may be server-only.
//
// Next.js hands neither the proxy nor a route handler the socket: it only sets
// `x-forwarded-for` to the socket's address when the client sent none, and keeps
// a client-sent value as is. So `installPeerHeader` (run once from
// `instrumentation.ts`) stamps every incoming request with the socket's address
// in `x-console-peer`, overwriting whatever the client sent, and sets
// `CONSOLE_PEER_HEADER=1` so readers know the header is the server's own. Without
// that flag the header is ignored: a client could have written it.
//
// `x-forwarded-for` is read only when the socket peer is a proxy the operator
// listed in `CONSOLE_TRUSTED_PROXIES` (comma-separated IPs or IPv4 CIDRs). The
// list is walked from the right, skipping trusted proxies, so the address kept is
// the one the nearest trusted proxy saw; an entry a client prepended cannot win.
//
// On a box reached through `kubectl port-forward` (the Pyramid showroom), the
// socket peer is always loopback: the port-forward enters the pod's network
// namespace on 127.0.0.1. `isLoopback` lets the page say so instead of showing
// 127.0.0.1 as if it were the person.

export const PEER_HEADER = "x-console-peer";
export const PEER_FLAG_ENV = "CONSOLE_PEER_HEADER";
export const TRUSTED_PROXIES_ENV = "CONSOLE_TRUSTED_PROXIES";

export interface HeaderGetter {
  get(name: string): string | null;
}

export type AddressSource = "socket" | "forwarded";

export interface ClientAddress {
  /** The address, or `null` when the server could not learn it. Never a guess. */
  address: string | null;
  /** `socket`: the TCP peer. `forwarded`: from `x-forwarded-for`, behind a trusted proxy. */
  source: AddressSource | null;
}

/** `::ffff:10.0.0.1` → `10.0.0.1`; trims; lower-cases IPv6. Empty → `null`. */
export function normalizeAddress(raw: string | null | undefined): string | null {
  const a = raw?.trim().toLowerCase() ?? "";
  if (!a) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  return mapped ? mapped[1] : a;
}

function ipv4ToInt(a: string): number | null {
  const parts = a.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

export function isLoopback(address: string | null | undefined): boolean {
  const a = normalizeAddress(address);
  if (!a) return false;
  if (a === "::1") return true;
  const n = ipv4ToInt(a);
  return n !== null && n >>> 24 === 127;
}

/** Parses `CONSOLE_TRUSTED_PROXIES`: IPs (v4 or v6) and IPv4 CIDRs. Malformed entries are dropped. */
export function parseTrustedProxies(raw: string | null | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => {
      if (!s) return false;
      const [ip, bits] = s.split("/");
      if (bits !== undefined) return ipv4ToInt(ip) !== null && /^\d{1,2}$/.test(bits) && Number(bits) <= 32;
      return ipv4ToInt(ip) !== null || ip.includes(":");
    });
}

export function isTrusted(address: string | null, trusted: readonly string[]): boolean {
  const a = normalizeAddress(address);
  if (!a) return false;
  const n = ipv4ToInt(a);
  for (const t of trusted) {
    const [ip, bits] = t.split("/");
    if (bits === undefined) {
      if (normalizeAddress(ip) === a) return true;
      continue;
    }
    const base = ipv4ToInt(ip);
    if (n === null || base === null) continue;
    const b = Number(bits);
    const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
    if (((n & mask) >>> 0) === ((base & mask) >>> 0)) return true;
  }
  return false;
}

/**
 * The best address for a request: the socket peer, unless that peer is a trusted
 * proxy, in which case the rightmost `x-forwarded-for` entry that is not itself a
 * trusted proxy. `{ address: null }` when the peer header is absent or not the
 * server's own (see the file comment).
 */
export function clientAddress(
  headers: HeaderGetter,
  env: { peerHeaderInstalled?: boolean; trustedProxies?: string | null } = {
    peerHeaderInstalled: process.env[PEER_FLAG_ENV] === "1",
    trustedProxies: process.env[TRUSTED_PROXIES_ENV],
  },
): ClientAddress {
  if (!env.peerHeaderInstalled) return { address: null, source: null };
  const peer = normalizeAddress(headers.get(PEER_HEADER));
  if (!peer) return { address: null, source: null };
  const trusted = parseTrustedProxies(env.trustedProxies);
  if (!isTrusted(peer, trusted)) return { address: peer, source: "socket" };

  const hops = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((h) => normalizeAddress(h))
    .filter((h): h is string => !!h);
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!isTrusted(hops[i], trusted)) return { address: hops[i], source: "forwarded" };
  }
  // Every hop is a trusted proxy (or there is none): the leftmost is the furthest seen.
  return hops.length ? { address: hops[0], source: "forwarded" } : { address: peer, source: "socket" };
}

interface EmitterProto {
  emit(event: string | symbol, ...args: unknown[]): boolean;
}

const INSTALLED = Symbol.for("console.peerHeader");

/**
 * Wraps `http.Server.prototype.emit` so every `request` carries `x-console-peer`
 * set to the socket's remote address, replacing any value the client sent.
 * Idempotent. Sets `CONSOLE_PEER_HEADER=1` once installed.
 */
export function installPeerHeader(serverProto: EmitterProto): void {
  const proto = serverProto as EmitterProto & { [INSTALLED]?: boolean };
  if (proto[INSTALLED]) {
    process.env[PEER_FLAG_ENV] = "1";
    return;
  }
  const original = proto.emit;
  proto.emit = function (this: unknown, event: string | symbol, ...args: unknown[]): boolean {
    if (event === "request" || event === "checkContinue" || event === "checkExpectation") {
      const req = args[0] as { headers?: Record<string, unknown>; socket?: { remoteAddress?: string } } | undefined;
      if (req?.headers) {
        const addr = req.socket?.remoteAddress;
        if (addr) req.headers[PEER_HEADER] = addr;
        else delete req.headers[PEER_HEADER];
      }
    }
    return original.call(this, event, ...args);
  };
  proto[INSTALLED] = true;
  process.env[PEER_FLAG_ENV] = "1";
}
