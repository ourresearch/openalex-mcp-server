/**
 * Did the browser reach /oauth/callback from OpenAlex's own pages? (oxjob #2323 step 3, #1831 FL37)
 *
 * Anyone can register a client, start /authorize and approve it with their own OpenAlex account, then hand out the
 * resulting /oauth/callback link (or a forged one with error=...). Followed by someone else, that link would send them
 * from mcp.openalex.org straight to the client's own site: an open redirect on our name. Binding the callback to the
 * browser that started the sign-in (a cookie set at /authorize) was tried and left out: sign-in is by emailed link,
 * which often opens in another browser, and the cookie then breaks the connect. What doesn't change between those
 * browsers is the last step: the consent page on openalex.org sends the browser here itself. So the callback acts only
 * for a browser that says it came from OpenAlex's own pages:
 * - `Sec-Fetch-Site: same-origin` or `same-site`; a link followed from mail, chat or another site says `none` or
 *   `cross-site`, and a page can't set this header. Same-site means any openalex.org origin, not only the consent
 *   page: skipping the confirm page that way would need a link to a live callback (10 minutes) placed on an
 *   openalex.org page. No redirect URI may point at OpenAlex itself (redirectPolicy.ts), nor at the host this
 *   Worker answers on (checked at the callback, so a staging host is covered too), so one sign-in can't chain into
 *   another through our own redirects. Off openalex.org only same-origin counts (see below);
 * - or a `Referer` on the consent page's origin (the staging Worker on workers.dev is another site) or on this
 *   Worker's own origin (a browser without Fetch Metadata pressing Continue on our confirm page).
 * Anything else, a missing header included, is unproven: the callback then shows a page that names the destination,
 * and its Continue button posts a token that must match a cookie set with that page (`confirmCookie`), so a press
 * works in a browser that sends neither header, as long as it keeps cookies.
 */
export function cameFromOpenAlexSite(request: Request, consentOrigin: string): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site === "same-origin") return true;
  // Same-site counts only where this Worker answers on openalex.org, whose every host redirectPolicy.ts refuses as a
  // redirect URI. Elsewhere (staging on workers.dev) a sibling host or another port could be same-site, and the
  // consent page is cross-site there anyway: its Referer below proves it.
  if (site === "same-site" && isOpenAlexHost(new URL(request.url).hostname)) return true;
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      const from = new URL(referer).origin;
      if (from === new URL(consentOrigin).origin || from === new URL(request.url).origin) return true;
    } catch {
      // an unparseable Referer says nothing
    }
  }
  return false;
}

/** One cookie per request, so two sign-ins in two tabs don't overwrite each other's token. */
const cookieName = (requestId: string) => `__Host-oxmcp_c_${requestId.slice(0, 16)}`;

/**
 * Set-Cookie for a confirm page: a fresh token for this request, readable only by this host (`__Host-`, so no other
 * openalex.org host can plant one) and sent only with a press on our own page (SameSite=Strict).
 */
export function confirmCookie(requestId: string, token: string): string {
  return `${cookieName(requestId)}=${requestId}.${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600`;
}

/** Set-Cookie that drops the confirm cookie once its request is used. */
export function clearConfirmCookie(requestId: string): string {
  return `${cookieName(requestId)}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
}

/** Does this Continue press carry the token of the confirm page this browser was shown for this request? */
export function confirmedHere(request: Request, requestId: string, token: string | null): boolean {
  if (!token) return false;
  const name = cookieName(requestId);
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name && rest.join("=") === `${requestId}.${token}`) return true;
  }
  return false;
}

/** openalex.org or any host under it (a trailing dot ignored). */
export function isOpenAlexHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return host === "openalex.org" || host.endsWith(".openalex.org");
}

/**
 * Does this redirect URI point at the host this Worker answered on (any port)? Such a client could chain sign-ins.
 * A Worker run locally (wrangler dev on localhost) shares its host with every loopback app, so it isn't checked there.
 */
export function pointsAtThisHost(redirectUri: string, requestUrl: string): boolean {
  try {
    const host = (h: string) => h.toLowerCase().replace(/\.+$/, "");
    const self = host(new URL(requestUrl).hostname);
    if (self === "localhost" || self === "127.0.0.1" || self === "[::1]") return false;
    return host(new URL(redirectUri).hostname) === self;
  } catch {
    return false;
  }
}
