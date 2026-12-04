import { describe, it, expect, vi, beforeAll } from "vitest";

// oxjob #1762: /authorize must never auto-redirect an error to a redirect URI the client registered itself (open DCR
// or CIMD). The OAuth library imports cloudflare:workers, so it is faked: its provider hands every request to the
// public handler, and parseAuthRequest is scripted per test.
vi.mock("@cloudflare/workers-oauth-provider", () => {
  class AuthorizationError extends Error {
    code: string; description: string; redirectUri?: string; state?: string; issuer?: string;
    constructor(code: string, o: { description: string; redirectUri?: string; state?: string; issuer?: string }) {
      super(o.description);
      this.code = code;
      this.description = o.description;
      this.redirectUri = o.redirectUri;
      this.state = o.state;
      this.issuer = o.issuer;
    }
  }
  class OAuthProvider {
    constructor(private opts: any) { (globalThis as any).__oauthProviderOptions = opts; }
    fetch(req: Request, env: any, ctx: any) { return this.opts.defaultHandler.fetch(req, env, ctx); }
  }
  return { AuthorizationError, OAuthProvider };
});
vi.mock("../src/sentry", () => ({
  reportError: () => {},
  withErrorReporting: (_inv: any, _name: string, fn: () => any) => fn(),
}));

const { AuthorizationError } = (await import("@cloudflare/workers-oauth-provider")) as any;
const worker = (await import("../src/index")).default;

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
const env = (parseAuthRequest: () => Promise<any>, kv = new Map<string, string>()) => ({
  ENVIRONMENT: "test",
  OPENALEX_API_BASE: "https://api.openalex.org",
  MCP_PUBLIC_URL: "https://mcp.example.test/mcp",
  OPENALEX_WEB_BASE: "https://openalex.org",
  USERS_API_BASE: "https://user.openalex.org",
  OAUTH_KV: { put: async (k: string, v: string) => { kv.set(k, v); }, get: async (k: string) => kv.get(k) ?? null, delete: async (k: string) => { kv.delete(k); } },
  OAUTH_PROVIDER: { parseAuthRequest, lookupClient: async () => ({ clientName: "Some client" }) },
}) as any;

const authorize = (e: any) => worker.fetch(new Request("https://mcp.example.test/authorize?response_type=token&client_id=c1&redirect_uri=https%3A%2F%2Felsewhere.example%2Flanding&state=s1"), e, ctx);

describe("/authorize errors", () => {
  it("are shown on this host, never redirected to the self-registered redirect_uri", async () => {
    for (const code of ["unsupported_response_type", "invalid_request", "invalid_target"]) {
      const res = await authorize(env(async () => {
        throw new AuthorizationError(code, { description: "PKCE is required", redirectUri: "https://elsewhere.example/landing", state: "s1", issuer: "https://mcp.example.test" });
      }));
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      const html = await res.text();
      expect(html).toContain(code);
      expect(html).not.toContain("elsewhere.example");
    }
  });

  it("escape the library's description", async () => {
    const res = await authorize(env(async () => { throw new AuthorizationError("invalid_request", { description: "<script>x</script>" }); }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("&lt;script&gt;");
  });

  it("refuse a plain-http remote redirect URI from an older client or CIMD document (#2323)", async () => {
    const kv = new Map<string, string>();
    const res = await authorize(env(async () => ({ responseType: "code", clientId: "c1", redirectUri: "http://attacker.example/cb", scope: [], state: "s1" }), kv));
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).not.toContain("attacker.example");
    expect(kv.size).toBe(0);
  });

  it("let a loopback http redirect URI through to the consent page (#2323)", async () => {
    const res = await authorize(env(async () => ({ responseType: "code", clientId: "c1", redirectUri: "http://localhost:33418/callback", scope: [], state: "s1" })));
    expect(res.status).toBe(302);
  });

  it("refuse other network and browser schemes, fragments and user info (#2323)", async () => {
    for (const redirectUri of ["ftp://attacker.example/cb", "ws://attacker.example/cb", "https://attacker.example/cb#x", "https://user@attacker.example/cb", "java\tscript:alert(1)", "microsoft-edge:http://attacker.example/cb", "ldap://attacker.example/cb", "https://a.example/" + "x".repeat(600)]) {
      const kv = new Map<string, string>();
      const res = await authorize(env(async () => ({ responseType: "code", clientId: "c1", redirectUri, scope: [], state: "s1" }), kv));
      expect(res.status, redirectUri).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(kv.size).toBe(0);
    }
  });

  it("leave a valid request going to the consent page", async () => {
    const kv = new Map<string, string>();
    const res = await authorize(env(async () => ({ responseType: "code", clientId: "c1", redirectUri: "https://elsewhere.example/landing", scope: [], state: "s1" }), kv));
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).origin + new URL(res.headers.get("location")!).pathname).toBe("https://openalex.org/oauth/consent");
    expect(kv.size).toBe(1);
  });
});

describe("/oauth/callback (#2323)", () => {
  it("refuses a request parked before the redirect rule shipped, without redirecting", async () => {
    const id = "a".repeat(43);
    const kv = new Map<string, string>([[`pending:${id}`, JSON.stringify({ request: { responseType: "code", clientId: "c1", redirectUri: "http://attacker.example/cb", scope: [], state: "s1" }, clientName: "Claude", createdAt: Date.now() })]]);
    const res = await worker.fetch(new Request(`https://mcp.example.test/oauth/callback?request=${id}&code=x`), env(async () => ({}), kv), ctx);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).not.toContain("attacker.example");
  });
});

describe("/oauth/callback acts only for a browser the consent page sent (#2323 step 3, FL37)", () => {
  const id = "c".repeat(43);
  const parked = (redirectUri: string) =>
    new Map<string, string>([[`pending:${id}`, JSON.stringify({ request: { responseType: "code", clientId: "c1", redirectUri, scope: [], state: "s1" }, clientName: "Claude", createdAt: Date.now() })]]);
  const SAME_SITE = { "Sec-Fetch-Site": "same-site" };
  const CROSS_SITE = { "Sec-Fetch-Site": "cross-site" };
  const callback = (kv: Map<string, string>, query: string, headers: Record<string, string> = {}) =>
    worker.fetch(new Request(`https://mcp.openalex.org/oauth/callback?request=${id}&${query}`, { headers }), env(async () => ({}), kv), ctx);

  it("asks before acting on a link that didn't come from the consent page, and keeps the request unused", async () => {
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    globalThis.fetch = fetchSpy as any;
    try {
      for (const [redirectUri, headers, named] of [
        ["https://attacker.example/cb", CROSS_SITE, "attacker.example"],
        ["https://attacker.example/cb", { "Sec-Fetch-Site": "none" }, "attacker.example"],
        ["https://attacker.example/cb", { "Sec-Fetch-Site": "cross-site", Referer: "https://attacker.example/x" }, "attacker.example"],
        ["https://attacker.example/cb", { Referer: "https://attacker.example/x" }, "attacker.example"],
        ["https://attacker.example/cb", {}, "attacker.example"], // no header at all: unproven too
        ["cursor://anysphere.cursor-mcp/oauth/callback", CROSS_SITE, "cursor://anysphere.cursor-mcp"],
        ["https://claude.ai/api/mcp/auth_callback/x", CROSS_SITE, "claude.ai"], // a look-alike of a vendor callback is a web host
        ["com.example.app:/oauth2redirect", CROSS_SITE, "com.example.app:"], // an app link with no authority
      ] as const) {
        for (const query of ["code=signed-by-someone-else", "error=access_denied"]) {
          const kv = parked(redirectUri);
          const res = await callback(kv, query, headers as any);
          expect(res.status, `${redirectUri} ${query}`).toBe(200);
          expect(res.headers.get("location")).toBeNull();
          expect(res.headers.get("cache-control")).toBe("no-store");
          expect(res.headers.get("x-frame-options")).toBe("DENY");
          expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
          const html = await res.text();
          expect(html).toContain("didn't come straight from the OpenAlex consent page");
          expect(html).toContain(`Continue to ${named}`);
          const token = /name="confirm" value="([\w-]+)"/.exec(html)?.[1];
          const [k, v] = query.split("=");
          expect(html).toContain(`<form method="post" action="/oauth/callback"><input type="hidden" name="request" value="${id}"><input type="hidden" name="confirm" value="${token}"><input type="hidden" name="${k}" value="${v}"><button type="submit">Continue to ${named.replace(/&/g, "&amp;")}</button></form>`);
          expect(res.headers.get("set-cookie")).toBe(`__Host-oxmcp_c_${id.slice(0, 16)}=${id}.${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600`);
          expect(res.headers.get("referrer-policy")).toBe("same-origin");
          expect(kv.size).toBe(1); // unused: the person's click on Continue can still finish a real sign-in
        }
      }
      expect(fetchSpy).not.toHaveBeenCalled(); // no code exchange with users-api
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  const press = (kv: Map<string, string>, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    worker.fetch(new Request("https://mcp.openalex.org/oauth/callback", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString(),
    }), env(async () => ({}), kv), ctx);

  it("acts on a Continue press in a browser that sends neither header, when the token matches its cookie", async () => {
    const kv = parked("https://attacker.example/cb");
    const page = await callback(kv, "error=access_denied", CROSS_SITE);
    const cookie = page.headers.get("set-cookie")!.split(";")[0];
    const token = /name="confirm" value="([\w-]+)"/.exec(await page.text())![1];
    // No cookie (the form posted from elsewhere, or cookies blocked), a wrong token, another request's cookie name:
    // a plain refusal, not another Continue, and the request stays unused.
    for (const [fields, headers] of [
      [{ request: id, error: "access_denied", confirm: token }, {}],
      [{ request: id, error: "access_denied", confirm: token }, CROSS_SITE],
      [{ request: id, error: "access_denied", confirm: token + "x" }, { Cookie: cookie }],
      [{ request: id, error: "access_denied", confirm: token }, { Cookie: `__Host-oxmcp_c_${"d".repeat(16)}=${id}.${token}` }],
      [{ request: id, error: "access_denied", confirm: token }, { Cookie: cookie.replace("__Host-", "") }],
    ] as const) {
      const res = await press(kv, fields as any, headers as any);
      expect(res.status, JSON.stringify(headers)).toBe(400);
      expect(await res.text()).toContain("didn't send back what this page needs");
      expect(kv.size).toBe(1);
    }
    // A GET never takes the token: only the form's post does.
    expect(await (await callback(kv, `error=access_denied&confirm=${token}`, { Cookie: cookie })).text()).toContain("Continue to attacker.example");
    // The press itself, no Sec-Fetch-Site or Referer at all (an old browser): acts, and drops the cookie.
    const res = await press(kv, { request: id, error: "access_denied", confirm: token }, { Cookie: `other=1; ${cookie}` });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Return to attacker.example");
    expect(res.headers.get("set-cookie")).toMatch(/^__Host-oxmcp_c_\w+=; .*Max-Age=0$/);
    expect(kv.size).toBe(0);
  });

  it("answers a press for an app with 303, so the browser goes on with a GET", async () => {
    const kv = parked("cursor://anysphere.cursor-mcp/oauth/callback");
    const page = await callback(kv, "error=access_denied", CROSS_SITE);
    const cookie = page.headers.get("set-cookie")!.split(";")[0];
    const token = /name="confirm" value="([\w-]+)"/.exec(await page.text())![1];
    const res = await press(kv, { request: id, error: "access_denied", confirm: token }, { Cookie: cookie });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/^cursor:\/\/anysphere\.cursor-mcp\/oauth\/callback\?error=access_denied/);
  });

  it("reads only a small url-encoded form (8 KB)", async () => {
    const kv = parked("https://attacker.example/cb");
    for (const init of [
      { headers: { "content-type": "multipart/form-data; boundary=x" }, body: "--x\r\nbroken" },
      { headers: { "content-type": "application/json" }, body: JSON.stringify({ request: id }) },
      { headers: { "content-type": "application/x-www-form-urlencoded" }, body: `request=${id}&error=${"x".repeat(9000)}` },
      { headers: { "content-type": "application/x-www-form-urlencoded-x" }, body: `request=${id}&error=access_denied` },
    ]) {
      const res = await worker.fetch(new Request("https://mcp.openalex.org/oauth/callback", { method: "POST", ...init }), env(async () => ({}), kv), ctx);
      expect(res.status, init.headers["content-type"]).toBe(400);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(kv.size).toBe(1);
    }
  });

  it("never sends the browser back to the host it answers on, any port, nor shows a Continue for it", async () => {
    const staging = "https://mcp-staging.acct.workers.dev";
    for (const [redirectUri, headers] of [
      [`${staging}/oauth/callback?request=${"f".repeat(43)}&error=access_denied`, { "Sec-Fetch-Site": "same-origin" }],
      [`${staging}:8443/oauth/callback?request=${"f".repeat(43)}&error=access_denied`, CROSS_SITE],
      [`https://MCP-STAGING.acct.workers.dev./cb`, {}],
    ] as const) {
      const kv = parked(redirectUri);
      const res = await worker.fetch(new Request(`${staging}/oauth/callback?request=${id}&error=access_denied`, { headers: headers as any }), env(async () => ({}), kv), ctx);
      expect(res.status, redirectUri).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(await res.text()).toContain("not valid");
      expect(kv.size).toBe(0);
    }
  });

  it("still lets a loopback app finish against a Worker run locally", async () => {
    const res = await worker.fetch(new Request(`http://localhost:8788/oauth/callback?request=${id}&error=access_denied`, { headers: CROSS_SITE }), env(async () => ({}), parked("http://localhost:33418/callback")), ctx);
    expect(res.status).toBe(302);
  });

  it("off openalex.org, counts same-origin but not same-site (a sibling host or port could be same-site)", async () => {
    const at = (headers: Record<string, string>) => worker.fetch(new Request(`https://mcp-staging.acct.workers.dev/oauth/callback?request=${id}&error=access_denied`, { headers }), env(async () => ({}), parked("cursor://anysphere.cursor-mcp/oauth/callback")), ctx);
    expect(await (await at(SAME_SITE)).text()).toContain("Continue to cursor://anysphere.cursor-mcp");
    expect((await at({ "Sec-Fetch-Site": "same-origin" })).status).toBe(302);
    expect((await at({ "Sec-Fetch-Site": "cross-site", Referer: "https://openalex.org/oauth/consent?request=x" })).status).toBe(302);
  });

  it("refuses a streamed body over 8 KB that has no Content-Length", async () => {
    const kv = parked("https://attacker.example/cb");
    const big = new ReadableStream({ start(ctrl) { for (let n = 0; n < 9; n++) ctrl.enqueue(new TextEncoder().encode("x".repeat(1000))); ctrl.close(); } });
    const res = await worker.fetch(new Request("https://mcp.openalex.org/oauth/callback", { method: "POST", headers: { "content-type": "Application/X-WWW-Form-Urlencoded" }, body: big, duplex: "half" } as any), env(async () => ({}), kv), ctx);
    expect(res.status).toBe(400);
    expect(kv.size).toBe(1);
  });

  it("keeps one cookie per request, so two confirm pages in two tabs both work", async () => {
    const other = "e".repeat(43);
    const kv = parked("https://attacker.example/cb");
    kv.set(`pending:${other}`, kv.get(`pending:${id}`)!);
    const a = await callback(kv, "error=access_denied", CROSS_SITE);
    const b = await worker.fetch(new Request(`https://mcp.openalex.org/oauth/callback?request=${other}&error=access_denied`, { headers: CROSS_SITE }), env(async () => ({}), kv), ctx);
    const [ca, cb] = [a, b].map((r) => r.headers.get("set-cookie")!.split(";")[0]);
    expect(ca.split("=")[0]).not.toBe(cb.split("=")[0]);
    const ta = /name="confirm" value="([\w-]+)"/.exec(await a.text())![1];
    const res = await press(kv, { request: id, error: "access_denied", confirm: ta }, { Cookie: `${ca}; ${cb}` });
    expect(await res.text()).toContain("Return to attacker.example");
  });

  it("counts a Referer from this Worker's own pages like same-origin", async () => {
    const kv = parked("cursor://anysphere.cursor-mcp/oauth/callback");
    const res = await callback(kv, "error=access_denied", { Referer: "https://mcp.openalex.org/oauth/callback" });
    expect(res.status).toBe(302);
  });

  it("acts on a same-origin click like on the consent page's own navigation", async () => {
    const kv = parked("https://attacker.example/cb");
    const res = await callback(kv, "error=access_denied", { "Sec-Fetch-Site": "same-origin" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Return to attacker.example");
    expect(kv.size).toBe(0);
  });

  it("on Cancel from the consent page, shows a web host it doesn't recognise as a link, never redirects there", async () => {
    for (const headers of [SAME_SITE, { "Sec-Fetch-Site": "same-origin" }, { "Sec-Fetch-Site": "cross-site", Referer: "https://openalex.org/oauth/consent?request=x" }, { Referer: "https://openalex.org/" }] as Record<string, string>[]) {
      const kv = parked("https://attacker.example/cb");
      const res = await callback(kv, "error=access_denied", headers);
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("You didn't connect the app");
      expect(html).toContain('href="https://attacker.example/cb?error=access_denied&amp;');
      expect(html).toContain("state=s1");
      expect(html).toContain("Return to attacker.example");
    }
  });

  it("without a code from the consent page, shows the link with a 400", async () => {
    const res = await callback(parked("https://attacker.example/cb"), "", SAME_SITE);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("Return to attacker.example");
  });

  it("goes back to an app from the consent page, and to a vendor or loopback app from anywhere, with the state", async () => {
    for (const [redirectUri, headers] of [
      ["cursor://anysphere.cursor-mcp/oauth/callback", SAME_SITE],
      ["https://claude.ai/api/mcp/auth_callback", CROSS_SITE], ["https://chatgpt.com/connector_platform_oauth_redirect", CROSS_SITE],
      ["http://localhost:33418/callback", CROSS_SITE], ["http://localhost:33418/callback", SAME_SITE],
    ] as const) {
      const res = await callback(parked(redirectUri), "error=access_denied", headers as any);
      expect(res.status, redirectUri).toBe(302);
      const to = new URL(res.headers.get("location")!);
      expect(to.toString().startsWith(redirectUri), redirectUri).toBe(true);
      expect(to.searchParams.get("error")).toBe("access_denied");
      expect(to.searchParams.get("state")).toBe("s1");
    }
  });
});

describe("registration rate limit (#2323 step 3)", () => {
  const register = (limiter: any, ip = "203.0.113.9") => worker.fetch(new Request("https://mcp.example.test/oauth/register", {
    method: "POST", headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ client_name: "x", redirect_uris: ["https://a.example/cb"] }),
  }), { ...env(async () => ({})), REGISTER_LIMITER: limiter }, ctx);

  it("answers 429 before the library when the address is over the limit", async () => {
    const keys: string[] = [];
    const res = await register({ limit: async ({ key }: any) => { keys.push(key); return { success: false }; } });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toMatchObject({ error: "too_many_requests" });
    expect(keys).toEqual(["v4:203.0.113.9"]);
  });

  it("lets a registration under the limit through to the library", async () => {
    const res = await register({ limit: async () => ({ success: true }) });
    expect(res.status).toBe(404); // the faked library hands it to the public app, which has no such route
  });
});

describe("registration callback (#2323)", () => {
  // The library rejects a registration when the callback returns an object ({code, description, status}) and allows
  // it on undefined (workers-oauth-provider 0.10.3, handleClientRegistration).
  const callback = () => (globalThis as any).__oauthProviderOptions.clientRegistrationCallback;

  // The provider (and so its options) is built on the first request; make one here so no test depends on test order.
  beforeAll(async () => {
    await authorize(env(async () => ({ responseType: "code", clientId: "c1", redirectUri: "https://elsewhere.example/landing", scope: [], state: "s1" })));
  });

  it("refuses a plain-http remote redirect URI with invalid_redirect_uri", () => {
    expect(callback()({ clientMetadata: { redirect_uris: ["http://attacker.example/cb"] } })).toMatchObject({ code: "invalid_redirect_uri", status: 400 });
  });

  it("refuses a browser-launch scheme that wraps a web URL", () => {
    expect(callback()({ clientMetadata: { redirect_uris: ["microsoft-edge:http://attacker.example/cb"] } })).toMatchObject({ code: "invalid_redirect_uri", status: 400 });
  });

  it("allows a known native client's scheme", () => {
    expect(callback()({ clientMetadata: { client_name: "Cursor", redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback"] } })).toBeUndefined();
  });

  it("refuses an over-long client_name with invalid_client_metadata", () => {
    expect(callback()({ clientMetadata: { redirect_uris: ["https://a.example/cb"], client_name: "x".repeat(121) } })).toMatchObject({ code: "invalid_client_metadata", status: 400 });
  });

  it("allows Claude Code's loopback registration", () => {
    expect(callback()({ clientMetadata: { client_name: "Claude Code", redirect_uris: ["http://localhost:33418/callback"] } })).toBeUndefined();
  });
});

describe("/oauth/request/:id (#2323 step 2)", () => {
  const id = "b".repeat(43);
  const parked = (redirectUri: string, clientId = "c1", clientName = "Claude") =>
    new Map<string, string>([[`pending:${id}`, JSON.stringify({ request: { responseType: "code", clientId, redirectUri, scope: [], state: "s1" }, clientName, createdAt: Date.now() - 60_000 })]]);
  const get = (kv: Map<string, string>, origin?: string, reqId = id) =>
    worker.fetch(new Request(`https://mcp.example.test/oauth/request/${reqId}`, { headers: origin ? { Origin: origin } : {} }), env(async () => ({}), kv), ctx);

  it("tells the consent page where the code goes, from the parked request, without using it up", async () => {
    const kv = parked("https://attacker.example/cb");
    const res = await get(kv, "https://openalex.org");
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://openalex.org");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body: any = await res.json();
    expect(body).toMatchObject({ client_name: "Claude", verified: false, redirect_kind: "web", redirect_host: "attacker.example" });
    expect(body.expires_in).toBeGreaterThan(500);
    expect(body.expires_in).toBeLessThanOrEqual(540);
    expect(kv.size).toBe(1);
  });

  it("lets no other site read it from a browser", async () => {
    const res = await get(parked("https://a.example/cb"), "https://attacker.example");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers 404 for an unknown, malformed or expired request id", async () => {
    expect((await get(new Map())).status).toBe(404);
    expect((await get(parked("https://a.example/cb"), undefined, "short")).status).toBe(404);
  });

  it("answers 404 for a request with under a second left", async () => {
    const kv = new Map<string, string>([[`pending:${id}`, JSON.stringify({ request: { responseType: "code", clientId: "c1", redirectUri: "https://a.example/cb", scope: [], state: "s1" }, clientName: "A", createdAt: Date.now() - 599_500 })]]);
    expect((await get(kv)).status).toBe(404);
  });

  it("answers 404 for a request past its 10 minutes that KV still serves", async () => {
    const kv = new Map<string, string>([[`pending:${id}`, JSON.stringify({ request: { responseType: "code", clientId: "c1", redirectUri: "https://a.example/cb", scope: [], state: "s1" }, clientName: "A", createdAt: Date.now() - 601_000 })]]);
    expect((await get(kv)).status).toBe(404);
  });

  it("answers 404 for a request parked before a redirect rule shipped", async () => {
    const res = await get(parked("http://attacker.example/cb"));
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("attacker.example");
  });

  it("is read by the consent page the /authorize redirect names", async () => {
    const kv = new Map<string, string>();
    const res = await authorize(env(async () => ({ responseType: "code", clientId: "c1", redirectUri: "https://elsewhere.example/landing", scope: [], state: "s1" }), kv));
    const reqId = new URL(res.headers.get("location")!).searchParams.get("request")!;
    const info = await get(kv, "https://openalex.org", reqId);
    expect(await info.json()).toMatchObject({ client_name: "Some client", redirect_host: "elsewhere.example" });
  });
});
