/**
 * Client metadata documents (CIMD): a last-good copy for when the client's own site fails us (oxjob #2681).
 *
 * A CIMD client (Claude, Codex) names itself by the HTTPS URL of its metadata document. The OAuth library fetches
 * that document from the client's site at /authorize, at the consent callback and at every /oauth/token call, and
 * keeps a validated copy in this location's Cache API only as long as the site's Cache-Control allows (claude.ai: 5
 * minutes). When that fetch fails, sign-in or the token refresh fails with it. Both big clients' sites fail it often:
 * claude.ai sometimes answers our Worker with a page over the library's 5120-byte cap instead of its 342-byte
 * document (most often from Frankfurt and Hong Kong), and chatgpt.com answers Codex's fetch with 403 most of the time.
 *
 * So before the library looks, `ensureCimdCached` makes sure this location's cache holds the document. It fetches the
 * site itself, with the library's bounds; on success it caches the document and keeps a last-good copy in KV, and when
 * the site fails it caches the last-good copy instead, if that copy is at most 7 days old (the library's own cache
 * cap, from the CIMD draft). The library still validates whatever it reads from the cache, so a bad copy fails exactly
 * as a bad fetch did. Nothing here throws: any trouble leaves the library to fetch the site as before.
 */

/** Must equal the library's cache name (src/oauth-client-metadata.ts); a test checks the installed version. */
export const CIMD_CACHE_NAME = "workers-oauth-provider:cimd:v1";
/** The library's response cap; a larger document would fail its own read of the cache anyway. */
export const CIMD_MAX_BYTES = 5 * 1024;
/** The library's cache-lifetime cap, and so the oldest last-good copy we will serve. */
export const LAST_GOOD_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
/** How long this location serves a last-good copy before trying the site again. */
export const FALLBACK_CACHE_SECONDS = 300;
/** Cache a fetched document this long when the site sends no usable max-age (the library would not cache it). */
const UNCACHEABLE_SITE_SECONDS = 60;
/** Rewrite an unchanged last-good copy once a day, so its age stays the age of the latest good fetch. */
const LAST_GOOD_REFRESH_SECONDS = 24 * 60 * 60;
const FETCH_TIMEOUT_MS = 5000;
const KV_PREFIX = "cimd-last-good:";

export interface CimdKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface CimdCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

export interface CimdDeps {
  kv: CimdKv;
  /** This location's CIMD cache; undefined where the Cache API is missing (tests, local dev). */
  cache?: CimdCache;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
}

interface LastGood {
  body: string;
  fetchedAt: number;
}

/** The library's test for a CIMD client_id: an https URL with a path. */
export function isCimdUrl(clientId: unknown): clientId is string {
  if (typeof clientId !== "string" || clientId.length > 2048) return false;
  try {
    const u = new URL(clientId);
    return u.protocol === "https:" && u.pathname !== "" && u.pathname !== "/" && !u.hash;
  } catch {
    return false;
  }
}

/** The client_id an /authorize or /oauth/token request names, if it is a CIMD URL. Never consumes the body. */
export async function cimdClientIdOf(request: Request): Promise<string | undefined> {
  const url = new URL(request.url);
  let id: string | null = null;
  if (url.pathname === "/authorize" && request.method === "GET") {
    id = url.searchParams.get("client_id");
  } else if (url.pathname === "/oauth/token" && request.method === "POST") {
    const type = request.headers.get("content-type") ?? "";
    if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) return undefined;
    const text = await request.clone().text();
    if (text.length > 16 * 1024) return undefined;
    id = new URLSearchParams(text).get("client_id");
  }
  return isCimdUrl(id) ? id : undefined;
}

/** A document worth keeping: a JSON object, within the cap, that names itself by this URL and lists redirect URIs. */
function goodDocument(clientId: string, body: string): boolean {
  if (new TextEncoder().encode(body).length > CIMD_MAX_BYTES) return false;
  try {
    const doc = JSON.parse(body);
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) && doc.client_id === clientId &&
      Array.isArray(doc.redirect_uris) && doc.redirect_uris.length > 0 && doc.redirect_uris.every((u: unknown) => typeof u === "string");
  } catch {
    return false;
  }
}

/** The site's max-age (s-maxage first), as the library reads it; undefined when it must not be stored. */
function siteMaxAge(response: Response): number | undefined {
  const cc = response.headers.get("cache-control");
  if (cc === null || /(?:^|,)\s*(?:no-cache|no-store|private)\b/i.test(cc)) return undefined;
  const m = /(?:^|,)\s*s-maxage\s*=\s*"?(\d+)/i.exec(cc) ?? /(?:^|,)\s*max-age\s*=\s*"?(\d+)/i.exec(cc);
  if (!m) return undefined;
  const ttl = Math.min(Number(m[1]), LAST_GOOD_MAX_AGE_SECONDS);
  return ttl > 0 ? ttl : undefined;
}

/** Read at most CIMD_MAX_BYTES + 1 bytes; anything longer is over the cap. */
async function readCapped(response: Response): Promise<string | undefined> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > CIMD_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > CIMD_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return undefined;
  }
}

function cached(body: string, seconds: number): Response {
  return new Response(body, { status: 200, headers: { "content-type": "application/json", "cache-control": `public, max-age=${seconds}` } });
}

/**
 * Make sure this location's CIMD cache holds a document for `clientId` before the library looks.
 * Returns what it did, for logs and tests.
 */
export async function ensureCimdCached(clientId: string, deps: CimdDeps): Promise<"cached" | "fetched" | "last_good" | "no_copy" | "skipped"> {
  const { kv, cache } = deps;
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line) => console.log(JSON.stringify(line)));
  if (!cache || !isCimdUrl(clientId)) return "skipped";
  try {
    if (await cache.match(clientId)) return "cached";
  } catch {
    return "skipped";
  }

  let problem: string;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await doFetch(clientId, { headers: { Accept: "application/json", "Cache-Control": "no-store" }, signal: ac.signal, cache: "no-store" } as RequestInit);
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        problem = `HTTP ${res.status}`;
      } else {
        const body = await readCapped(res);
        if (body === undefined) problem = "over the size cap or not UTF-8";
        else if (!goodDocument(clientId, body)) problem = "not a metadata document for this client_id";
        else {
          await cache.put(clientId, cached(body, siteMaxAge(res) ?? UNCACHEABLE_SITE_SECONDS)).catch(() => undefined);
          await keepLastGood(kv, clientId, body, now());
          return "fetched";
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (e: any) {
    problem = e?.name === "AbortError" ? `timed out after ${FETCH_TIMEOUT_MS}ms` : String(e?.message ?? e).slice(0, 120);
  }

  let copy: LastGood | undefined;
  try {
    const raw = await kv.get(KV_PREFIX + clientId);
    copy = raw ? JSON.parse(raw) : undefined;
  } catch {
    copy = undefined;
  }
  const ageSeconds = copy ? Math.round((now() - copy.fetchedAt) / 1000) : undefined;
  if (!copy || typeof copy.body !== "string" || ageSeconds === undefined || !(ageSeconds >= 0 && ageSeconds <= LAST_GOOD_MAX_AGE_SECONDS) || !goodDocument(clientId, copy.body)) {
    log({ event: "cimd_origin_failed", client_id: clientId, problem, last_good: copy ? "too old or invalid" : "none" });
    return "no_copy";
  }
  await cache.put(clientId, cached(copy.body, FALLBACK_CACHE_SECONDS)).catch(() => undefined);
  log({ event: "cimd_last_good_used", client_id: clientId, problem, age_s: ageSeconds });
  return "last_good";
}

/** Store the copy when it changed, or once a day so its age tracks the latest good fetch. */
async function keepLastGood(kv: CimdKv, clientId: string, body: string, nowMs: number): Promise<void> {
  try {
    const raw = await kv.get(KV_PREFIX + clientId);
    const old: LastGood | undefined = raw ? JSON.parse(raw) : undefined;
    if (old && old.body === body && nowMs - old.fetchedAt < LAST_GOOD_REFRESH_SECONDS * 1000) return;
    await kv.put(KV_PREFIX + clientId, JSON.stringify({ body, fetchedAt: nowMs } satisfies LastGood));
  } catch {
    // KV trouble only costs the fallback; the fetched document is already cached.
  }
}

/** The library's CIMD cache in this location, or undefined where the Cache API is missing. */
export async function openCimdCache(): Promise<CimdCache | undefined> {
  if (typeof caches === "undefined") return undefined;
  try {
    return await caches.open(CIMD_CACHE_NAME);
  } catch {
    return undefined;
  }
}
