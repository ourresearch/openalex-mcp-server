import { describe, it, expect } from "vitest";
import {
  CIMD_CACHE_NAME, CIMD_MAX_BYTES, FALLBACK_CACHE_SECONDS, LAST_GOOD_MAX_AGE_SECONDS,
  cimdClientIdOf, ensureCimdCached, isCimdUrl,
} from "../src/cimdLastGood";

// oxjob #2681: a CIMD client's site that fails our fetch (claude.ai answering with a page over the 5120-byte cap,
// chatgpt.com with 403) must not fail sign-in or token refresh when we hold a recent good copy of its document.

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_DOC = JSON.stringify({
  client_id: CLAUDE, client_name: "Claude", client_uri: "https://claude.ai",
  redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"], token_endpoint_auth_method: "none",
});
const DAY = 24 * 60 * 60 * 1000;

function fakes(now = 1_800_000_000_000) {
  const kv = new Map<string, string>();
  const cache = new Map<string, { body: string; cc: string | null }>();
  const logs: any[] = [];
  let kvPuts = 0;
  return {
    kv, cache, logs, now, get kvPuts() { return kvPuts; },
    deps(fetchImpl: (url: string) => Promise<Response>) {
      return {
        kv: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kvPuts++; kv.set(k, v); } },
        cache: {
          match: async (k: string) => (cache.has(k) ? new Response(cache.get(k)!.body) : undefined),
          put: async (k: string, r: Response) => { cache.set(k, { body: await r.text(), cc: r.headers.get("cache-control") }); },
        },
        fetch: ((url: string) => fetchImpl(url)) as any,
        now: () => now,
        log: (l: any) => logs.push(l),
      };
    },
  };
}

const ok = (body: string, cc = "public, max-age=300") => async () => new Response(body, { status: 200, headers: { "cache-control": cc } });
const bigPage = async () => new Response("<html>" + "x".repeat(CIMD_MAX_BYTES * 3) + "</html>", { status: 200 });
const forbidden = async () => new Response("blocked", { status: 403 });

describe("ensureCimdCached", () => {
  it("leaves a cached document alone and never fetches", async () => {
    const f = fakes();
    f.cache.set(CLAUDE, { body: CLAUDE_DOC, cc: null });
    let fetched = 0;
    const r = await ensureCimdCached(CLAUDE, f.deps(async () => { fetched++; return new Response(CLAUDE_DOC); }));
    expect(r).toBe("cached");
    expect(fetched).toBe(0);
  });

  it("caches a good fetch for the site's max-age and keeps it as the last good copy", async () => {
    const f = fakes();
    expect(await ensureCimdCached(CLAUDE, f.deps(ok(CLAUDE_DOC)))).toBe("fetched");
    expect(f.cache.get(CLAUDE)).toEqual({ body: CLAUDE_DOC, cc: "public, max-age=300" });
    expect(JSON.parse(f.kv.get("cimd-last-good:" + CLAUDE)!)).toEqual({ body: CLAUDE_DOC, fetchedAt: f.now });
  });

  it("rewrites an unchanged last good copy at most once a day", async () => {
    const f = fakes();
    f.kv.set("cimd-last-good:" + CLAUDE, JSON.stringify({ body: CLAUDE_DOC, fetchedAt: f.now - 60_000 }));
    await ensureCimdCached(CLAUDE, f.deps(ok(CLAUDE_DOC)));
    expect(f.kvPuts).toBe(0);
    f.cache.clear();
    f.kv.set("cimd-last-good:" + CLAUDE, JSON.stringify({ body: CLAUDE_DOC, fetchedAt: f.now - 2 * DAY }));
    await ensureCimdCached(CLAUDE, f.deps(ok(CLAUDE_DOC)));
    expect(f.kvPuts).toBe(1);
  });

  it("serves the last good copy when the site answers with a page over the cap (the 28525 error)", async () => {
    const f = fakes();
    f.kv.set("cimd-last-good:" + CLAUDE, JSON.stringify({ body: CLAUDE_DOC, fetchedAt: f.now - 3 * DAY }));
    expect(await ensureCimdCached(CLAUDE, f.deps(bigPage))).toBe("last_good");
    expect(f.cache.get(CLAUDE)).toEqual({ body: CLAUDE_DOC, cc: `public, max-age=${FALLBACK_CACHE_SECONDS}` });
    expect(f.logs[0]).toMatchObject({ event: "cimd_last_good_used", client_id: CLAUDE, problem: "over the size cap or not UTF-8" });
  });

  it("serves the last good copy on a 403, a throw, or a document for another client", async () => {
    for (const site of [forbidden, async () => { throw new Error("network down"); }, ok(CLAUDE_DOC.replace(CLAUDE, "https://evil.example/x"))]) {
      const f = fakes();
      f.kv.set("cimd-last-good:" + CLAUDE, JSON.stringify({ body: CLAUDE_DOC, fetchedAt: f.now - DAY }));
      expect(await ensureCimdCached(CLAUDE, f.deps(site as any))).toBe("last_good");
      expect(f.kv.get("cimd-last-good:" + CLAUDE)).toContain("claude.ai/api/mcp/auth_callback");
      expect(f.kvPuts).toBe(0);
    }
  });

  it("never serves a copy older than 7 days, and caches nothing then", async () => {
    const f = fakes();
    f.kv.set("cimd-last-good:" + CLAUDE, JSON.stringify({ body: CLAUDE_DOC, fetchedAt: f.now - LAST_GOOD_MAX_AGE_SECONDS * 1000 - 1000 }));
    expect(await ensureCimdCached(CLAUDE, f.deps(bigPage))).toBe("no_copy");
    expect(f.cache.size).toBe(0);
    expect(f.logs[0]).toMatchObject({ event: "cimd_origin_failed", last_good: "too old or invalid" });
  });

  it("caches nothing when there is no copy, so the library fails as before", async () => {
    const f = fakes();
    expect(await ensureCimdCached(CLAUDE, f.deps(forbidden))).toBe("no_copy");
    expect(f.cache.size).toBe(0);
    expect(f.logs[0]).toMatchObject({ event: "cimd_origin_failed", problem: "HTTP 403", last_good: "none" });
  });

  it("skips client_ids that are not CIMD URLs, and runs without a cache", async () => {
    const f = fakes();
    expect(await ensureCimdCached("abc123", f.deps(ok(CLAUDE_DOC)))).toBe("skipped");
    expect(await ensureCimdCached(CLAUDE, { ...f.deps(ok(CLAUDE_DOC)), cache: undefined })).toBe("skipped");
  });
});

describe("cimdClientIdOf", () => {
  it("reads /authorize's query and /oauth/token's form body without consuming it", async () => {
    const authz = new Request("https://mcp.example.test/authorize?response_type=code&client_id=" + encodeURIComponent(CLAUDE));
    expect(await cimdClientIdOf(authz)).toBe(CLAUDE);
    const token = new Request("https://mcp.example.test/oauth/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=refresh_token&refresh_token=r&client_id=" + encodeURIComponent(CLAUDE),
    });
    expect(await cimdClientIdOf(token)).toBe(CLAUDE);
    expect(await token.text()).toContain("grant_type=refresh_token");
  });

  it("ignores other paths and plain client ids", async () => {
    expect(await cimdClientIdOf(new Request("https://mcp.example.test/mcp?client_id=" + encodeURIComponent(CLAUDE)))).toBeUndefined();
    expect(await cimdClientIdOf(new Request("https://mcp.example.test/authorize?client_id=abc123"))).toBeUndefined();
  });

  it("follows the library's CIMD test: https with a path", () => {
    expect(isCimdUrl(CLAUDE)).toBe(true);
    expect(isCimdUrl("https://claude.ai/")).toBe(false);
    expect(isCimdUrl("http://claude.ai/x")).toBe(false);
  });
});

describe("the installed OAuth library", () => {
  it("still reads the cache we fill, under the same name and cap", async () => {
    // The tests' tsconfig carries only the Workers types, so node:fs comes in untyped. Vitest runs from the repo root.
    const { readFileSync } = await import("node:fs" as any);
    const dist: string = readFileSync("node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js", "utf8");
    expect(dist).toContain(`CIMD_CACHE_NAME = "${CIMD_CACHE_NAME}"`);
    expect(dist).toContain("CIMD_MAX_SIZE_BYTES = 5 * 1024");
    expect(dist).toContain("tryResolveFromCache(cache, metadataUrl, server");
  });
});
