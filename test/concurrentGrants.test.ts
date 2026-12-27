import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

// oxjob #4117 (ZD 31274): one OpenAlex account connected from several Claude organizations. Every claude.ai
// organization signs in as the same CIMD client (one client_id, one redirect URI), so the library's default in
// completeAuthorization revoked the first organization's grant when the second connected, and the first one's next
// refresh failed. Here the real library runs the whole sign-in (/authorize, consent callback, /oauth/token, refresh)
// on an in-memory KV; only cloudflare:workers, the CIMD document and users-api's code exchange are faked.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.mock("../src/sentry", () => ({
  reportError: () => {},
  withErrorReporting: (_inv: any, _name: string, fn: () => any) => fn(),
}));

const CLAUDE_CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
// claude.ai's own document, as it answered on 27 Dec 2026.
const CLAUDE_DOCUMENT = {
  client_id: CLAUDE_CLIENT, client_name: "Claude", client_uri: "https://claude.ai", redirect_uris: [CLAUDE_CALLBACK],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
  response_types: ["code"], token_endpoint_auth_method: "none",
};
const MCP = "https://mcp.example.test/mcp";
const USER = "user-4117";

/** Workers KV, in memory: get (text or json), put, delete, list by prefix (one page). */
function memoryKv() {
  const m = new Map<string, string>();
  return {
    map: m,
    get: async (k: string, o?: any) => {
      const v = m.get(k);
      if (v === undefined) return null;
      return o === "json" || o?.type === "json" ? JSON.parse(v) : v;
    },
    put: async (k: string, v: string) => { m.set(k, v); },
    delete: async (k: string) => { m.delete(k); },
    list: async ({ prefix = "" }: { prefix?: string } = {}) =>
      ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  };
}

const realFetch = globalThis.fetch;
let worker: any;
beforeAll(async () => {
  (globalThis as any).Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === CLAUDE_CLIENT) {
      return new Response(JSON.stringify(CLAUDE_DOCUMENT), { headers: { "content-type": "application/json", "cache-control": "public, max-age=300" } });
    }
    if (url === "https://user.openalex.org/oauth/exchange") {
      const { code } = JSON.parse(init.body);
      const [requestId, keyKind] = code.split("|");
      return Response.json({ user_id: USER, api_key: `key-${keyKind}`, key_kind: keyKind, request_id: requestId, email: "u@example.test" });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as any;
  worker = (await import("../src/index")).default;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).Cloudflare;
});

function setup() {
  const kv = memoryKv();
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {} } as any;
  const env = {
    ENVIRONMENT: "test", OPENALEX_API_BASE: "https://api.openalex.org", MCP_PUBLIC_URL: MCP,
    OPENALEX_WEB_BASE: "https://openalex.org", USERS_API_BASE: "https://user.openalex.org",
    OAUTH_EXCHANGE_SECRET: "test-only", OAUTH_KV: kv,
  } as any;
  const call = async (req: Request) => {
    const res = await worker.fetch(req, env, ctx);
    await Promise.all(pending.splice(0));
    return res;
  };
  return { kv, call, grants: () => [...kv.map.keys()].filter((k) => k.startsWith(`grant:${USER}:`)).length };
}

async function s256(verifier: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const form = (fields: Record<string, string>) =>
  ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

/** One connection, start to finish, as a client does it: returns its tokens. */
async function connect(call: (r: Request) => Promise<Response>, clientId: string, redirectUri: string, keyKind = "personal") {
  const verifier = "v".repeat(20) + crypto.randomUUID();
  const authorize = new URL("https://mcp.example.test/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, state: "s1",
    code_challenge: await s256(verifier), code_challenge_method: "S256", resource: MCP, scope: "openalex:query" })) authorize.searchParams.set(k, v);
  const toConsent = await call(new Request(authorize));
  expect(toConsent.status, await toConsent.clone().text()).toBe(302);
  const requestId = new URL(toConsent.headers.get("location")!).searchParams.get("request")!;
  expect(requestId).toBeTruthy();
  const back = await call(new Request(`https://mcp.example.test/oauth/callback?request=${requestId}&code=${encodeURIComponent(`${requestId}|${keyKind}`)}`,
    { headers: { "Sec-Fetch-Site": "same-site" } }));
  expect(back.status, await back.clone().text()).toBe(302);
  const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
  expect(code).toBeTruthy();
  const tokens = await call(new Request("https://mcp.example.test/oauth/token",
    form({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource: MCP })));
  expect(tokens.status, await tokens.clone().text()).toBe(200);
  return (await tokens.json()) as { access_token: string; refresh_token: string };
}

const refresh = (call: (r: Request) => Promise<Response>, clientId: string, refreshToken: string) =>
  call(new Request("https://mcp.example.test/oauth/token", form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: MCP })));

describe("isCimdClientId reads a client_id as the library does (#4117)", () => {
  it("is an https URL with a path, never a DCR id", async () => {
    const { isCimdClientId } = await import("../src/auth");
    for (const id of [CLAUDE_CLIENT, "https://claude.ai/oauth/claude-code-client-metadata", "https://chatgpt.com/oauth/codex/client.json", "https://x.example/"]) {
      expect(isCimdClientId(id), id).toBe(true);
    }
    for (const id of ["https://x.example", "https://x.example?a=/b", "http://x.example/client.json", "Xk2pQ9rT0aBcDeFg", "", "claude.ai/oauth/x"]) {
      expect(isCimdClientId(id), id).toBe(false);
    }
  });
});

describe("one OpenAlex account in several Claude organizations (#4117)", () => {
  it("keeps every organization's connection: a new one doesn't revoke the others", async () => {
    const { call, grants } = setup();
    const orgA = await connect(call, CLAUDE_CLIENT, CLAUDE_CALLBACK, "organization");
    const orgB = await connect(call, CLAUDE_CLIENT, CLAUDE_CALLBACK, "personal");
    const orgC = await connect(call, CLAUDE_CLIENT, CLAUDE_CALLBACK, "personal");
    expect(grants()).toBe(3);
    for (const t of [orgA, orgB, orgC]) {
      const res = await refresh(call, CLAUDE_CLIENT, t.refresh_token);
      expect(res.status, await res.clone().text()).toBe(200);
    }
  });

  it("still gives a DCR client one grant per installation: reconnecting it replaces the old grant", async () => {
    const { call, grants } = setup();
    const redirectUri = "http://localhost:33418/callback";
    const reg = await call(new Request("https://mcp.example.test/oauth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [redirectUri], token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    }));
    expect(reg.status, await reg.clone().text()).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };
    const first = await connect(call, client_id, redirectUri);
    const second = await connect(call, client_id, redirectUri);
    expect(grants()).toBe(1);
    expect((await refresh(call, client_id, first.refresh_token)).status).toBe(400);
    expect((await refresh(call, client_id, second.refresh_token)).status).toBe(200);
  });
});
