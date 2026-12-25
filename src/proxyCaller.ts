/** Who called and from where, for the Workers only the API proxy reaches (queryText.ts, referenceCheckApi.ts). */

/**
 * The caller's account, as the API proxy names it: the proxy sets these headers from the key it checked and drops any
 * the caller sent, and only the proxy reaches this Worker (no route), so they can be trusted. Ids only, never the key.
 */
export const USER_ID_HEADER = "X-OpenAlex-User-Id";
export const ORG_ID_HEADER = "X-OpenAlex-Org-Id";
export interface Account { userId: string | null; orgId: string | null }

/** The Cloudflare data center the request ran in, as its airport code; null when unknown. */
export function coloOf(req: Request): string | null {
  const colo = (req as { cf?: { colo?: unknown } }).cf?.colo;
  return typeof colo === "string" ? colo : null;
}

export function accountOf(req: Request): Account {
  const id = (h: string) => req.headers.get(h)?.trim().slice(0, 100) || null;
  return { userId: id(USER_ID_HEADER), orgId: id(ORG_ID_HEADER) };
}
