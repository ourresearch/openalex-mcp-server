/**
 * Client metadata documents (CIMD): a last-good copy for when the client's own site fails us (oxjob #2681).
 *
 * A CIMD client (Claude, Codex) names itself by the HTTPS URL of its metadata document. The OAuth library fetches
 * that document from the client's site at /authorize, at the consent callback and at every /oauth/token call, and
 * keeps a validated copy in this location's Cache API only as long as the site's Cache-Control allows (claude.ai and
 * chatgpt.com: 5 minutes). When that fetch fails, sign-in or the token refresh fails with it, and both vendors' sites
 * fail it every day: claude.ai sometimes answers our Worker with a page over the library's 5120-byte cap instead of its
 * 342-byte document (most often from Frankfurt and Hong Kong), and chatgpt.com answers most of Codex's refreshes 403.
 *
 * So, for the vendors' own documents only (VENDOR_HOSTS, paths under /oauth/), `ensureCimdCached` makes sure this
 * location's cache holds the document before the library looks. It fetches the site itself, with the library's bounds.
 * After the library has accepted a fetched document (the caller sees the request succeed), `keepLastGood` stores it in
 * KV. When the site fails in a way that looks transient (403, 429, 5xx, a timeout, an oversized or non-JSON page), the
 * last-good copy goes into the cache instead, if it is young enough: a day for a new sign-in, 7 days (the library's own
 * cache cap) for a token call on a grant the user already gave. A 404 or 410 is the vendor withdrawing the document:
 * no fallback, and the copy is deleted. The library still validates whatever it reads from the cache, so a bad copy
 * fails exactly as a bad fetch did. Nothing here throws: any trouble leaves the library to fetch the site as before.
 *
 * Seeding the library's private cache is a shortcut: the library (0.10.3) has no fetch hook or stale-if-error option.
 * A test pins the cache name, the cap and the cache-first order; if an upgrade breaks it, replace this with such an
 * option (worth proposing upstream).
 */

/** Must equal the library's cache name (src/oauth-client-metadata.ts); a test checks the installed version. */
export const CIMD_CACHE_NAME = "workers-oauth-provider:cimd:v1";
/** The library's response cap; a larger document would fail its own read of the cache anyway. */
export const CIMD_MAX_BYTES = 5 * 1024;
/** Oldest copy for a new sign-in (/authorize, the consent callback): a withdrawn redirect URI stops working within a day. */
export const SIGN_IN_MAX_AGE_SECONDS = 24 * 60 * 60;
/** Oldest copy for /oauth/token, on a grant the user already gave: the library's own cache-lifetime cap. */
export const TOKEN_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
/** How long this location serves a last-good copy before trying the site again. */
export const FALLBACK_CACHE_SECONDS = 300;
/** Cache a fetched document this long when the site sends no Cache-Control at all (the library would not cache it). */
const NO_DIRECTIVE_CACHE_SECONDS = 60;
/** Rewrite an unchanged copy at most hourly, so its age stays within an hour of the latest accepted fetch. */
const LAST_GOOD_REFRESH_SECONDS = 60 * 60;
/** Clocks differ a little between locations; a copy written "in the future" by up to this much is still fresh. */
const CLOCK_SKEW_SECONDS = 300;
const FETCH_TIMEOUT_MS = 5000;
/** A token request's form body is a few hundred bytes; past this we skip seeding rather than buffer it. */
const TOKEN_BODY_MAX_BYTES = 16 * 1024;
const KV_PREFIX = "cimd-last-good:";
const utf8 = new TextEncoder();

/** The vendors whose documents get a last-good copy: the two that fail our fetch daily (measured 4 Dec 2026). */
const VENDOR_HOSTS = new Set(["claude.ai", "claude.com", "chatgpt.com"]);

interface CimdKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

interface CimdCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

interface CimdDeps {
  kv: CimdKv;
  /** This location's CIMD cache; undefined where the Cache API is missing (tests, local dev without it). */
  cache?: CimdCache;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
}

type SeedOutcome =
  | "skipped" | "cached" | "fetched" | "fetched_uncacheable" | "withdrawn" | "last_good" | "no_copy" | "cache_failed";

interface SeedResult {
  outcome: SeedOutcome;
  /** The document fetched from the site and put in the cache: keep it with `keepLastGood` once the library accepts it. */
  fresh?: string;
}

export interface CimdWant {
  clientId: string;
  /** The oldest last-good copy this request may use. */
  maxAgeSeconds: number;
}

interface LastGood {
  body: string;
  fetchedAt: number;
}

/** A vendor's own CIMD URL: https, default port, no user info, query or fragment, a path under /oauth/. */
export function isVendorCimdUrl(clientId: unknown): clientId is string {
  if (typeof clientId !== "string" || clientId.length > 256) return false;
  try {
    const u = new URL(clientId);
    return u.protocol === "https:" && VENDOR_HOSTS.has(u.hostname) && u.port === "" && !u.username && !u.password &&
      !u.search && !u.hash && u.pathname.startsWith("/oauth/") && !u.pathname.includes("..") && u.href === clientId;
  } catch {
    return false;
  }
}

/**
 * What to seed for this request: the vendor CIMD client_id it names and how old a copy it may use. Synchronous
 * `undefined` for every other route, so /mcp traffic pays nothing. Never consumes the body.
 */
export function cimdWantOf(request: Request): Promise<CimdWant | undefined> | undefined {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/authorize" && request.method === "GET") {
    const id = url.searchParams.get("client_id");
    return isVendorCimdUrl(id) ? Promise.resolve({ clientId: id, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }) : undefined;
  }
  if (path === "/oauth/token" && request.method === "POST" &&
    (request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return readWithinCap(request.clone().body, request.headers, TOKEN_BODY_MAX_BYTES).then((text) => {
      const id = text === undefined ? null : new URLSearchParams(text).get("client_id");
      return isVendorCimdUrl(id) ? { clientId: id, maxAgeSeconds: TOKEN_MAX_AGE_SECONDS } : undefined;
    });
  }
  return undefined;
}

/** A document worth caching: a JSON object, within the cap, that names itself by this URL and lists redirect URIs. */
function goodDocument(clientId: string, body: string): boolean {
  if (utf8.encode(body).length > CIMD_MAX_BYTES) return false;
  try {
    const doc = JSON.parse(body);
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) && doc.client_id === clientId &&
      Array.isArray(doc.redirect_uris) && doc.redirect_uris.length > 0 &&
      doc.redirect_uris.every((u: unknown) => typeof u === "string" && URL.canParse(u));
  } catch {
    return false;
  }
}

/**
 * The site's Cache-Control, as the library reads it: "forbidden" for no-store, no-cache or private (the library would
 * not cache, so neither do we), the max-age (s-maxage first) capped at 7 days, or undefined when there is no directive.
 */
function siteCaching(response: Response): number | "forbidden" | undefined {
  const cc = response.headers.get("cache-control");
  if (cc === null) return undefined;
  if (/(?:^|,)\s*(?:no-cache|no-store|private)\b/i.test(cc)) return "forbidden";
  const m = /(?:^|,)\s*s-maxage\s*=\s*"?(\d+)/i.exec(cc) ?? /(?:^|,)\s*max-age\s*=\s*"?(\d+)/i.exec(cc);
  if (!m) return undefined;
  const ttl = Math.min(Number(m[1]), TOKEN_MAX_AGE_SECONDS);
  return ttl > 0 ? ttl : "forbidden";
}

/**
 * Read a body as UTF-8, stopping (and cancelling the stream) past maxBytes; undefined when over or not UTF-8.
 * Cancels are not awaited: cancelling one branch of a teed stream (a request clone) settles only when the other
 * branch is cancelled too, and the library still reads that one.
 */
async function readWithinCap(body: ReadableStream<Uint8Array> | null, headers: Headers, maxBytes: number): Promise<string | undefined> {
  if (Number(headers.get("content-length")) > maxBytes) {
    body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      reader.cancel().catch(() => undefined);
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

async function putCache(cache: CimdCache, clientId: string, body: string, seconds: number): Promise<boolean> {
  try {
    await cache.put(clientId, new Response(body, { status: 200, headers: { "content-type": "application/json", "cache-control": `public, max-age=${seconds}` } }));
    return true;
  } catch {
    return false;
  }
}

async function readCopy(kv: CimdKv, clientId: string): Promise<LastGood | undefined> {
  try {
    const raw = await kv.get(KV_PREFIX + clientId);
    const copy = raw ? JSON.parse(raw) : undefined;
    return copy && typeof copy.body === "string" && typeof copy.fetchedAt === "number" ? copy : undefined;
  } catch {
    return undefined;
  }
}

/** Make sure this location's CIMD cache holds a document for the client before the library looks. */
export async function ensureCimdCached({ clientId, maxAgeSeconds }: CimdWant, deps: CimdDeps): Promise<SeedResult> {
  const { kv, cache } = deps;
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line) => console.log(JSON.stringify(line)));
  if (!cache || !isVendorCimdUrl(clientId)) return { outcome: "skipped" };
  try {
    const hit = await cache.match(clientId);
    if (hit) {
      hit.body?.cancel().catch(() => undefined);
      return { outcome: "cached" };
    }
  } catch {
    return { outcome: "skipped" };
  }

  // The same request the library makes (oauth-client-metadata.ts fetchCimdOrigin), with a shorter timeout.
  let problem: string;
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  try {
    const res = await doFetch(clientId, { headers: { Accept: "application/json", "Cache-Control": "no-store" }, signal, cache: "no-store" } as RequestInit);
    if (!res.ok) {
      res.body?.cancel().catch(() => undefined);
      if (res.status === 404 || res.status === 410) {
        // The vendor withdrew the document: no fallback, and the copy goes too.
        await kv.delete(KV_PREFIX + clientId).catch(() => undefined);
        log({ event: "cimd_withdrawn", client_id: clientId, status: res.status });
        return { outcome: "withdrawn" };
      }
      problem = `HTTP ${res.status}`;
    } else {
      const body = await readWithinCap(res.body, res.headers, CIMD_MAX_BYTES);
      if (body === undefined) problem = "over the size cap or not UTF-8";
      else if (!goodDocument(clientId, body)) problem = "not a metadata document for this client_id";
      else {
        const caching = siteCaching(res);
        if (caching === "forbidden") return { outcome: "fetched_uncacheable" };
        await putCache(cache, clientId, body, caching ?? NO_DIRECTIVE_CACHE_SECONDS);
        return { outcome: "fetched", fresh: body };
      }
    }
  } catch (e: any) {
    problem = signal.aborted ? `timed out after ${FETCH_TIMEOUT_MS}ms` : String(e?.message ?? e).slice(0, 120);
  }

  const copy = await readCopy(kv, clientId);
  const ageSeconds = copy ? Math.round((now() - copy.fetchedAt) / 1000) : undefined;
  if (!copy || ageSeconds === undefined || ageSeconds < -CLOCK_SKEW_SECONDS || ageSeconds > maxAgeSeconds || !goodDocument(clientId, copy.body)) {
    log({ event: "cimd_origin_failed", client_id: clientId, problem, last_good: copy ? "too old or invalid" : "none", age_s: ageSeconds });
    return { outcome: "no_copy" };
  }
  const age = Math.max(0, ageSeconds);
  if (!(await putCache(cache, clientId, copy.body, Math.max(1, Math.min(FALLBACK_CACHE_SECONDS, maxAgeSeconds - age))))) {
    log({ event: "cimd_last_good_cache_failed", client_id: clientId, problem });
    return { outcome: "cache_failed" };
  }
  log({ event: "cimd_last_good_used", client_id: clientId, problem, age_s: age });
  return { outcome: "last_good" };
}

/**
 * Store a fetched document as the last-good copy, once the library has accepted it (the request it served succeeded).
 * Writes only when it changed or the stored copy is over an hour old; the key expires with the longest allowed age.
 * Checks the URL and document again because this is the only write to KV.
 */
export async function keepLastGood(kv: CimdKv, clientId: string, body: string, nowMs: number): Promise<void> {
  if (!isVendorCimdUrl(clientId) || !goodDocument(clientId, body)) return;
  const old = await readCopy(kv, clientId);
  if (old && old.body === body && nowMs - old.fetchedAt < LAST_GOOD_REFRESH_SECONDS * 1000) return;
  await kv.put(KV_PREFIX + clientId, JSON.stringify({ body, fetchedAt: nowMs } satisfies LastGood), { expirationTtl: TOKEN_MAX_AGE_SECONDS })
    .catch(() => undefined); // KV trouble only costs the fallback.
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
