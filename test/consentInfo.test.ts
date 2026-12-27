import { describe, it, expect } from "vitest";
import { consentInfo, destinationKind } from "../src/consentInfo";

// #2323 step 2: the consent page shows where the code goes and whether OpenAlex recognises the destination, from the
// request the Worker validated, never from the consent link.
const req = (clientId: string, redirectUri: string) => ({ responseType: "code", clientId, redirectUri, scope: [], state: "s" }) as any;

describe("consentInfo", () => {
  it("marks a self-registered client named Claude, sending its code elsewhere, as not verified and names the host", () => {
    const info = consentInfo(req("aB3dEfGhIjKlMnOp", "https://attacker.example/cb"), "Claude", 590);
    expect(info).toEqual({
      client_name: "Claude", verified: false, registration: "dcr", client_id_host: null,
      redirect_kind: "web", redirect_host: "attacker.example", redirect_scheme: null, expires_in: 590,
    });
  });

  it("verifies by destination: a vendor's exact https callback, with OpenAlex's name, whatever the client_id", () => {
    expect(consentInfo(req("https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/api/mcp/auth_callback"), "x", 600))
      .toMatchObject({ client_name: "Claude", verified: true, registration: "cimd", client_id_host: "claude.ai", redirect_host: "claude.ai" });
    expect(consentInfo(req("https://chatgpt.com/oauth/client.json", "https://chatgpt.com/connector_platform_oauth_redirect"), "x", 600))
      .toMatchObject({ client_name: "ChatGPT", verified: true, client_id_host: "chatgpt.com" });
    // our own plugin's callback, by its exact id; another plugin's stays unverified (oxjob #1294)
    const plugin = (id: string) => consentInfo(req(`https://chatgpt.com/oauth/${id}/client.json`, `https://chatgpt.com/connector/oauth/${id}`), "ChatGPT", 600);
    expect(plugin("op9kBDaiY97I")).toMatchObject({ client_name: "ChatGPT", verified: true });
    expect(plugin("someoneElse1")).toMatchObject({ client_name: "ChatGPT", verified: false });
    expect(consentInfo(req("aB3dEfGhIjKlMnOp", "https://claude.com/api/mcp/auth_callback"), "My Claude", 600))
      .toMatchObject({ client_name: "Claude", verified: true, registration: "dcr" });
    expect(consentInfo(req("aB3dEfGhIjKlMnOp", "https://claude.ai/api/mcp/auth_callback/x"), "Claude", 600))
      .toMatchObject({ verified: false });
    expect(consentInfo(req("https://www.perplexity.ai/.well-known/mcp-client.json", "https://www.perplexity.ai/rest/connections/oauth_callback"), "x", 600))
      .toMatchObject({ client_name: "Perplexity", verified: true, registration: "cimd", client_id_host: "www.perplexity.ai" });
    expect(consentInfo(req("aB3dEfGhIjKlMnOp", "https://enterprise.perplexity.com/rest/connections/oauth_callback"), "x", 600))
      .toMatchObject({ client_name: "Perplexity", verified: true, registration: "dcr" });
    expect(consentInfo(req("aB3dEfGhIjKlMnOp", "https://perplexity.ai.attacker.example/rest/connections/oauth_callback"), "Perplexity", 600))
      .toMatchObject({ verified: false });
  });

  it("never verifies a loopback or app-scheme destination, even with a known client_id: any local program could send it", () => {
    const code = consentInfo(req("https://claude.ai/oauth/claude-code-client-metadata", "http://localhost:51234/callback"), "Claude Code", 600);
    expect(code).toMatchObject({ client_name: "Claude Code", verified: false, registration: "cimd", client_id_host: "claude.ai",
      redirect_kind: "loopback", redirect_host: "localhost:51234", redirect_scheme: null });
    expect(consentInfo(req("c1", "http://[::1]:8080/cb"), "A", 600)).toMatchObject({ redirect_kind: "loopback", redirect_host: "[::1]:8080" });
    expect(consentInfo(req("c1", "cursor://anysphere.cursor-mcp/oauth/callback"), "Cursor", 600))
      .toMatchObject({ redirect_kind: "app", redirect_scheme: "cursor", redirect_host: "anysphere.cursor-mcp", verified: false });
    expect(consentInfo(req("c1", "com.example.app:/oauth/cb"), "App", 600))
      .toMatchObject({ redirect_kind: "app", redirect_scheme: "com.example.app", redirect_host: null });
  });

  it("does not verify a look-alike client_id document, and names the host that published it", () => {
    const info = consentInfo(req("https://claude.ai.attacker.example/oauth/mcp-oauth-client-metadata", "https://attacker.example/cb"), "Claude", 600);
    expect(info).toMatchObject({ verified: false, registration: "cimd", client_id_host: "claude.ai.attacker.example", redirect_host: "attacker.example" });
  });

  it("shows look-alike letters in a host as punycode, and keeps a port", () => {
    expect(consentInfo(req("c1", "https://cl\u0430ude.ai/cb"), "Claude", 600).redirect_host).toBe("xn--clude-5ve.ai");
    expect(consentInfo(req("c1", "https://a.example:8443/cb"), "A", 600).redirect_host).toBe("a.example:8443");
  });

  it("cleans the self-chosen name: no control or direction characters, no blank name, at most 120 characters", () => {
    expect(consentInfo(req("c1", "https://a.example/cb"), "Cla\u202eude\u200b\n  Code", 600).client_name).toBe("Claude Code");
    expect(consentInfo(req("c1", "https://a.example/cb"), "   \u200f ", 600).client_name).toBe("An MCP client");
    expect(consentInfo(req("c1", "https://a.example/cb"), "x".repeat(300), 600).client_name).toHaveLength(120);
  });

  it("reports whole seconds left, never negative", () => {
    expect(consentInfo(req("c1", "https://a.example/cb"), "A", -5).expires_in).toBe(0);
    expect(consentInfo(req("c1", "https://a.example/cb"), "A", 0.6).expires_in).toBe(0);
  });
});

describe("destinationKind (#2323 step 3)", () => {
  it("names a vendor's exact callback, loopback http, app schemes and other web hosts", () => {
    for (const [uri, kind] of [
      ["https://claude.ai/api/mcp/auth_callback", "vendor"], ["https://claude.com/api/mcp/auth_callback", "vendor"],
      ["https://chatgpt.com/connector_platform_oauth_redirect", "vendor"],
      ["https://www.perplexity.ai/rest/connections/oauth_callback", "vendor"],
      ["https://testing.perplexity.com/rest/connections/oauth_callback", "vendor"],
      ["https://www.perplexity.ai/rest/connections/other", "web"],
      ["http://localhost:1/cb", "loopback"], ["http://127.0.0.1:9/cb", "loopback"], ["http://[::1]:9/cb", "loopback"],
      ["cursor://anysphere.cursor-mcp/oauth/callback", "app"], ["com.example.app:/cb", "app"],
      ["https://attacker.example/cb", "web"], ["https://claude.ai/api/mcp/auth_callback?x=1", "web"],
      ["https://chatgpt.com/other", "web"], ["https://chatgpt.com/connector/oauth/op9kBDaiY97I", "web"], ["not a url", "web"],
    ]) expect(destinationKind(uri), uri).toBe(kind);
  });
});
