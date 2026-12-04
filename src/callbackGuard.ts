/**
 * Did the browser reach /oauth/callback from the consent page? (oxjob #2323 step 3, #1831 FL37)
 *
 * Anyone can register a client, start /authorize and approve it with their own OpenAlex account, then hand out the
 * resulting /oauth/callback link (or a forged one with error=...). Followed by someone else, that link would send them
 * from mcp.openalex.org straight to the client's own site: an open redirect on our name. Binding the callback to the
 * browser that started the sign-in (a cookie set at /authorize) was tried and left out: sign-in is by emailed link,
 * which often opens in another browser, and the cookie then breaks the connect. What doesn't change between those
 * browsers is the last step: the consent page on openalex.org sends the browser here itself. So the callback acts only
 * for a browser that says it came from there:
 * - `Sec-Fetch-Site: same-origin` or `same-site` (openalex.org and mcp.openalex.org are one site); a link followed
 *   from mail, chat or another site says `none` or `cross-site`, and a page can't set this header;
 * - or a `Referer` on the consent page's origin (the staging Worker on workers.dev is another site).
 * Anything else, a missing header included, is unproven: the callback then asks the person to confirm the destination
 * (a click on mcp.openalex.org itself is same-origin) instead of acting on its own.
 */
export function cameFromConsentPage(request: Request, consentOrigin: string): boolean {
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
