import { describe, it, expect, vi } from "vitest";

const PROPS = { userId: "user-1", apiKey: "k-personal", keyKind: "personal", personalApiKey: "k-personal" };
vi.mock("@cloudflare/workers-oauth-provider", () => {
  class AuthorizationError extends Error {}
  class OAuthProvider {
    constructor(private opts: any) {}
    fetch(req: Request, env: any, ctx: any) {
      return new URL(req.url).pathname.startsWith("/mcp")
        ? this.opts.apiHandler.fetch(req, env, Object.assign(ctx, { props: PROPS }))
        : this.opts.defaultHandler.fetch(req, env, ctx);
    }
  }
  return { AuthorizationError, OAuthProvider };
});
vi.mock("../src/sentry", () => ({
  reportError: () => {},
  withErrorReporting: (_inv: any, _name: string, fn: () => any) => fn(),
}));

const worker = (await import("../src/index")).default;

async function request(method: string, headers: Record<string, string> = {}) {
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException: () => {} } as any;
  const env = {
    ENVIRONMENT: "test", OPENALEX_API_BASE: "https://api.openalex.org", MCP_PUBLIC_URL: "https://mcp.example.test/mcp",
    OPENALEX_WEB_BASE: "https://openalex.org", USERS_API_BASE: "https://user.openalex.org", OAUTH_KV: {},
    OAUTH_PROVIDER: { revokeGrant: vi.fn(async () => {}) },
  } as any;
  const res = await worker.fetch(new Request("https://mcp.example.test/mcp", {
    method,
    headers: { Authorization: "Bearer user-1:grant-9:secret", Accept: "text/event-stream", ...headers },
  }), env, ctx);
  await Promise.all(waits);
  return res;
}

describe("stateless /mcp methods", () => {
  it("answers GET with 405 instead of an empty SSE stream", async () => {
    const res = await request("GET");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST, OPTIONS");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("content-type")).not.toContain("text/event-stream");
  });

  it("answers DELETE with 405", async () => {
    const res = await request("DELETE");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST, OPTIONS");
  });

  it("keeps CORS preflight working", async () => {
    const res = await request("OPTIONS", {
      Accept: "*/*",
      Origin: "https://client.example",
      "Access-Control-Request-Method": "POST",
    });
    expect(res.status).toBeLessThan(400);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});
