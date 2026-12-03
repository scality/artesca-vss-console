// The proxy's one call into the visit journal. Nothing here may be server-only.
import { classifyVisit, type VisitClass } from "@/lib/visits";
import { recordVisit } from "@/lib/visit-journal";
import { clientAddress } from "@/lib/client-address";

interface ProxyRequest {
  method: string;
  nextUrl: { pathname: string };
  headers: Headers;
}

/**
 * Journals a full page load by a person. Called only on requests the proxy lets
 * through to a page or route — never on its redirects, so a redirected load
 * counts once, where it lands. Never throws and never waits on the write.
 */
export function trackVisit(req: ProxyRequest): VisitClass | null {
  try {
    const c = classifyVisit({ method: req.method, pathname: req.nextUrl.pathname, headers: req.headers });
    if (c.kind === "view") void recordVisit({ kind: "view", via: c.via, page: c.page, ua: c.ua, address: clientAddress(req.headers) });
    return c;
  } catch {
    return null;
  }
}
