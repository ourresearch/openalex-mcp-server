import { describe, it, expect } from "vitest";
import {
  CIMD_CACHE_NAME, CIMD_MAX_BYTES, FALLBACK_CACHE_SECONDS, SIGN_IN_MAX_AGE_SECONDS, TOKEN_MAX_AGE_SECONDS,
  cimdWantOf, ensureCimdCached, isVendorCimdUrl, keepLastGood,
} from "../src/cimdLastGood";

// oxjob #2681: a vendor CIMD client's site that fails our fetch (claude.ai answering with a page over the 5120-byte
// cap, chatgpt.com with 403) must not fail sign-in or token refresh when we hold a recent good copy of its document.

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_DOC = JSON.stringify({
  client_id: CLAUDE, client_name: "Claude", client_uri: "https://claude.ai",
  redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"], token_endpoint_auth_method: "none",
});
const KEY = "cimd-last-good:" + CLAUDE;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function fakes(now = 1_800_000_000_000) {
  const kv = new Map<string, string>();
  const ttls = new Map<string, number>();
  const cache = new Map<string, { body: string; cc: string | null }>();
  const logs: any[] = [];
  const counts = { kvPuts: 0, fetches: 0 };
  const kvApi = {
    get: async (k: string) => kv.get(k) ?? null,
    put: async (k: string, v: string, o: { expirationTtl: number }) => { counts.kvPuts++; kv.set(k, v); ttls.set(k, o.expirationTtl); },
    delete: async (k: string) => { kv.delete(k); },
  };
  return {
    kv, ttls, cache, logs, counts, now, kvApi,
    copy(ageMs: number, body = CLAUDE_DOC) { kv.set(KEY, JSON.stringify({ body, fetchedAt: now - ageMs })); },
    deps(site: () => Promise<Response>, cachePut?: () => Promise<void>) {
      return {
        kv: kvApi,
        cache: {
          match: async (k: string) => (cache.has(k) ? new Response(cache.get(k)!.body) : undefined),
          put: cachePut ?? (async (k: string, r: Response) => { cache.set(k, { body: await r.text(), cc: r.headers.get("cache-control") }); }),
        },
        fetch: (async () => { counts.fetches++; return site(); }) as any,
        now: () => now,
        log: (l: any) => logs.push(l),
      };
    },
  };
}

const ok = (body: string, cc: string | null = "public, max-age=300") => async () =>
  new Response(body, { status: 200, headers: cc === null ? {} : { "cache-control": cc } });
const bigPage = async () => new Response(new ReadableStream({
  start(c) { for (let i = 0; i < 4; i++) c.enqueue(new TextEncoder().encode("<html>" + "x".repeat(2000))); c.close(); },
}), { status: 200 });
const status = (n: number) => async () => new Response("no", { status: n });

describe("ensureCimdCached", () => {
  it("leaves a cached document alone and never fetches", async () => {
    const f = fakes();
    f.cache.set(CLAUDE, { body: CLAUDE_DOC, cc: null });
    expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(ok(CLAUDE_DOC)))).outcome).toBe("cached");
    expect(f.counts.fetches).toBe(0);
  });

  it("caches a good fetch for the site's max-age and hands it back to keep, writing nothing yet", async () => {
    const f = fakes();
    const r = await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(ok(CLAUDE_DOC)));
    expect(r).toEqual({ outcome: "fetched", fresh: CLAUDE_DOC });
    expect(f.cache.get(CLAUDE)).toEqual({ body: CLAUDE_DOC, cc: "public, max-age=300" });
    expect(f.counts.kvPuts).toBe(0);
  });

  it("does not cache what the site marks no-store, and caches 60 s when it sends no directive", async () => {
    const f = fakes();
    expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(ok(CLAUDE_DOC, "no-store")))).outcome).toBe("fetched_uncacheable");
    expect(f.cache.size).toBe(0);
    await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(ok(CLAUDE_DOC, null)));
    expect(f.cache.get(CLAUDE)?.cc).toBe("public, max-age=60");
  });

  it("serves the last good copy when the site answers with a page over the cap (ZD 28525's error)", async () => {
    const f = fakes();
    f.copy(3 * HOUR);
    expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(bigPage))).outcome).toBe("last_good");
    expect(f.cache.get(CLAUDE)).toEqual({ body: CLAUDE_DOC, cc: `public, max-age=${FALLBACK_CACHE_SECONDS}` });
    expect(f.logs[0]).toMatchObject({ event: "cimd_last_good_used", client_id: CLAUDE, problem: "over the size cap or not UTF-8", age_s: 3 * 3600 });
  });

  it("serves the last good copy on a 403, a 503, a throw, or a page that is not this client's document", async () => {
    for (const site of [status(403), status(503), async () => { throw new Error("network down"); }, ok(CLAUDE_DOC.replace(CLAUDE, "https://evil.example/x"))]) {
      const f = fakes();
      f.copy(HOUR);
      expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(site as any))).outcome).toBe("last_good");
      expect(f.cache.get(CLAUDE)?.body).toBe(CLAUDE_DOC);
      expect(f.counts.kvPuts).toBe(0);
    }
  });

  it("treats 404 and 410 as the vendor withdrawing the document: no fallback, copy deleted", async () => {
    for (const n of [404, 410]) {
      const f = fakes();
      f.copy(HOUR);
      expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(status(n)))).outcome).toBe("withdrawn");
      expect(f.cache.size).toBe(0);
      expect(f.kv.has(KEY)).toBe(false);
    }
  });

  it("uses a copy up to a day old for sign-in and up to 7 days for token calls", async () => {
    const f = fakes();
    f.copy(2 * DAY);
    expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(status(403)))).outcome).toBe("no_copy");
    expect(f.cache.size).toBe(0);
    expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: TOKEN_MAX_AGE_SECONDS }, f.deps(status(403)))).outcome).toBe("last_good");
    f.cache.clear();
    f.copy(TOKEN_MAX_AGE_SECONDS * 1000 + 1000);
    expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: TOKEN_MAX_AGE_SECONDS }, f.deps(status(403)))).outcome).toBe("no_copy");
    expect(f.logs.at(-1)).toMatchObject({ event: "cimd_origin_failed", last_good: "too old or invalid" });
  });

  it("never serves a copy past its age limit: the fallback's cache time is clamped to what is left", async () => {
    const f = fakes();
    f.copy(TOKEN_MAX_AGE_SECONDS * 1000 - 60_000);
    await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: TOKEN_MAX_AGE_SECONDS }, f.deps(status(403)));
    expect(f.cache.get(CLAUDE)?.cc).toBe("public, max-age=60");
  });

  it("accepts a copy written by a location whose clock runs a little ahead", async () => {
    const f = fakes();
    f.copy(-2000);
    expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(status(403)))).outcome).toBe("last_good");
  });

  it("caches nothing when there is no copy, so the library fails as before", async () => {
    const f = fakes();
    expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(status(403)))).outcome).toBe("no_copy");
    expect(f.cache.size).toBe(0);
    expect(f.logs[0]).toMatchObject({ event: "cimd_origin_failed", problem: "HTTP 403", last_good: "none" });
  });

  it("says so when the cache refuses the copy, instead of claiming it was used", async () => {
    const f = fakes();
    f.copy(HOUR);
    const r = await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(status(403), async () => { throw new Error("cache down"); }));
    expect(r.outcome).toBe("cache_failed");
    expect(f.logs[0]).toMatchObject({ event: "cimd_last_good_cache_failed" });
  });

  it("skips everything but the vendors' own documents, and runs without a cache", async () => {
    const f = fakes();
    for (const id of ["abc123", "https://attacker.example/oauth/x", "https://claude.ai/other", "https://claude.ai/oauth/x?n=1", "https://u@claude.ai/oauth/x"]) {
      expect((await ensureCimdCached({ clientId: id, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, f.deps(ok(CLAUDE_DOC)))).outcome).toBe("skipped");
    }
    expect((await ensureCimdCached({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS }, { ...f.deps(ok(CLAUDE_DOC)), cache: undefined })).outcome).toBe("skipped");
    expect(f.counts.fetches).toBe(0);
  });
});

describe("keepLastGood", () => {
  it("stores the copy with an expiry, and rewrites an unchanged one at most hourly", async () => {
    const f = fakes();
    await keepLastGood(f.kvApi, CLAUDE, CLAUDE_DOC, f.now);
    expect(JSON.parse(f.kv.get(KEY)!)).toEqual({ body: CLAUDE_DOC, fetchedAt: f.now });
    expect(f.ttls.get(KEY)).toBe(TOKEN_MAX_AGE_SECONDS);
    await keepLastGood(f.kvApi, CLAUDE, CLAUDE_DOC, f.now + 10 * 60_000);
    expect(f.counts.kvPuts).toBe(1);
    await keepLastGood(f.kvApi, CLAUDE, CLAUDE_DOC, f.now + 2 * HOUR);
    expect(f.counts.kvPuts).toBe(2);
    await keepLastGood(f.kvApi, CLAUDE, CLAUDE_DOC.replace("Claude\"", "Claude 2\""), f.now + 2 * HOUR + 1000);
    expect(f.counts.kvPuts).toBe(3);
  });

  it("keeps nothing for other URLs or documents that are not this client's", async () => {
    const f = fakes();
    await keepLastGood(f.kvApi, "https://attacker.example/oauth/x", CLAUDE_DOC, f.now);
    await keepLastGood(f.kvApi, CLAUDE, "<html>", f.now);
    expect(f.counts.kvPuts).toBe(0);
  });
});

describe("cimdWantOf", () => {
  const form = (body: string | ReadableStream, headers: Record<string, string> = {}) => new Request("https://mcp.example.test/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body, duplex: "half",
  } as RequestInit);

  it("reads /authorize's query (sign-in age) and /oauth/token's form body (token age) without consuming it", async () => {
    const authz = new Request("https://mcp.example.test/authorize?response_type=code&client_id=" + encodeURIComponent(CLAUDE));
    expect(await cimdWantOf(authz)).toEqual({ clientId: CLAUDE, maxAgeSeconds: SIGN_IN_MAX_AGE_SECONDS });
    const token = form("grant_type=refresh_token&refresh_token=r&client_id=" + encodeURIComponent(CLAUDE));
    expect(await cimdWantOf(token)).toEqual({ clientId: CLAUDE, maxAgeSeconds: TOKEN_MAX_AGE_SECONDS });
    expect(await token.text()).toContain("grant_type=refresh_token");
  });

  it("stops reading a token body past 16 KB, declared or streamed", async () => {
    const long = "client_id=" + encodeURIComponent(CLAUDE) + "&pad=" + "x".repeat(20_000);
    expect(await cimdWantOf(form(long))).toBeUndefined();
    const streamed = new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new TextEncoder().encode("x".repeat(1000))); c.close(); } });
    expect(await cimdWantOf(form(streamed))).toBeUndefined();
  });

  it("ignores other paths (synchronously, so /mcp pays nothing) and other client ids", async () => {
    expect(cimdWantOf(new Request("https://mcp.example.test/mcp?client_id=" + encodeURIComponent(CLAUDE)))).toBeUndefined();
    expect(await cimdWantOf(new Request("https://mcp.example.test/authorize?client_id=abc123"))).toBeUndefined();
    expect(await cimdWantOf(new Request("https://mcp.example.test/authorize?client_id=" + encodeURIComponent("https://attacker.example/oauth/x")))).toBeUndefined();
  });

  it("knows the vendor URLs seen in production", () => {
    for (const id of [CLAUDE, "https://claude.ai/oauth/claude-code-client-metadata", "https://chatgpt.com/oauth/codex/client.json",
      "https://chatgpt.com/oauth/codex/o9xIHRCxeRtM/client.json", "https://chatgpt.com/oauth/client.json"]) {
      expect(isVendorCimdUrl(id)).toBe(true);
    }
    for (const id of ["https://claude.ai/", "http://claude.ai/oauth/x", "https://claude.ai:8443/oauth/x", "https://nousresearch.github.io/oauth/x"]) {
      expect(isVendorCimdUrl(id)).toBe(false);
    }
  });
});

describe("the installed OAuth library", () => {
  it("still reads the cache we fill first, under the same name and cap", async () => {
    // The tests' tsconfig carries only the Workers types, so node:fs comes in untyped. Vitest runs from the repo root.
    const { readFileSync } = await import("node:fs" as any);
    const dist: string = readFileSync("node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js", "utf8");
    expect(dist).toContain(`CIMD_CACHE_NAME = "${CIMD_CACHE_NAME}"`);
    expect(dist).toContain("CIMD_MAX_SIZE_BYTES = 5 * 1024");
    expect(CIMD_MAX_BYTES).toBe(5 * 1024);
    expect(dist).toContain("return await caches.open(CIMD_CACHE_NAME)");
    expect(dist).toContain("cached = await cache?.match(metadataUrl)");
    // The call site, not the declaration: the cache is read before the origin fetch.
    expect(dist).toMatch(/const cachedDocument = await tryResolveFromCache\(cache, metadataUrl, server, abortController\.signal\);\s*if \(cachedDocument\) return cachedDocument;\s*const response = await fetchCimdOrigin/);
  });
});
