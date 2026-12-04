/**
 * Did the browser reach /oauth/callback from OpenAlex's own pages? (oxjob #2323 step 3, #1831 FL37)
 *
 * Anyone can register a client, start /authorize and approve it with their own OpenAlex account, then hand out the
 * resulting /oauth/callback link (or a forged one with error=...). Followed by someone else, that link would send them
 * from mcp.openalex.org straight to the client's own site: an open redirect on our name. Binding the callback to the
 * browser that started the sign-in (a cookie set at /authorize) was tried and left out: sign-in is by emailed link,
 * which often opens in another browser, and the cookie then breaks the connect. What doesn't change between those
 * browsers is the last step: the consent page on openalex.org sends the browser here itself. So the callback acts only
 * for a browser that says it came from OpenAlex's own site:
 * - `Sec-Fetch-Site: same-origin` or `same-site`; a link followed from mail, chat or another site says `none` or
 *   `cross-site`, and a page can't set this header. Same-site means any openalex.org origin, not only the consent
 *   page: skipping the confirm page that way would need a link to a live callback (10 minutes) placed on an
 *   openalex.org page, and none of ours shows a link someone else can set that fast;
 * - or a `Referer` on the consent page's origin (the staging Worker on workers.dev is another site).
 * Anything else, a missing header included, is unproven: the callback then shows a page that names the destination,
 * and its Continue link carries a token that must match a cookie set with that page (`confirmCookie`), so the click
 * works in any browser, whatever headers it sends.
 */
export function cameFromOpenAlexSite(request: Request, consentOrigin: string): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site === "same-origin" || site === "same-site") return true;
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      if (new URL(referer).origin === new URL(consentOrigin).origin) return true;
    } catch {
      // an unparseable Referer says nothing
    }
  }
  return false;
}

/** The cookie that pairs the confirm page's Continue link with the browser that saw the page. */
export const CONFIRM_COOKIE = "__Host-oxmcp_confirm";

/**
 * Set-Cookie for a confirm page: this request id and a fresh token, readable only by mcp.openalex.org (`__Host-`, so
 * no other openalex.org host can plant one) and sent only with clicks on our own pages (SameSite=Strict).
 */
export function confirmCookie(requestId: string, token: string): string {
  return `${CONFIRM_COOKIE}=${requestId}.${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600`;
}

/** Did this request come from a Continue click on the confirm page this browser was shown for this request? */
export function confirmedHere(request: Request, requestId: string, token: string | null): boolean {
  if (!token) return false;
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === CONFIRM_COOKIE && rest.join("=") === `${requestId}.${token}`) return true;
  }
  return false;
}
