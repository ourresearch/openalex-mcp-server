import { describe, it, expect } from "vitest";
import { consentInfo } from "../src/consentInfo";

// #2323 step 2: the consent page shows where the code goes and whether OpenAlex recognises the client, from the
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

  it("verifies Claude, Claude Code and ChatGPT by their own client_id documents, with OpenAlex's name for each", () => {
    const claude = consentInfo(req("https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/api/mcp/auth_callback"), "x", 600);
    expect(claude).toMatchObject({ client_name: "Claude", verified: true, registration: "cimd", client_id_host: "claude.ai", redirect_host: "claude.ai" });
    const code = consentInfo(req("https://claude.ai/oauth/claude-code-client-metadata", "http://localhost:51234/callback"), "x", 600);
    expect(code).toMatchObject({ client_name: "Claude Code", verified: true, redirect_kind: "loopback", redirect_host: null });
    const gpt = consentInfo(req("https://chatgpt.com/oauth/client.json", "https://chatgpt.com/connector_platform_oauth_redirect"), "x", 600);
    expect(gpt).toMatchObject({ client_name: "ChatGPT", verified: true, client_id_host: "chatgpt.com" });
  });

  it("verifies a self-registered client only when its code goes to a vendor's exact callback", () => {
    expect(consentInfo(req("aB3dEfGhIjKlMnOp", "https://claude.ai/api/mcp/auth_callback"), "My Claude", 600))
      .toMatchObject({ client_name: "Claude", verified: true, registration: "dcr" });
    expect(consentInfo(req("aB3dEfGhIjKlMnOp", "https://claude.ai/api/mcp/auth_callback/x"), "Claude", 600))
      .toMatchObject({ verified: false });
  });

  it("does not verify a look-alike client_id document, and names the host that published it", () => {
    const info = consentInfo(req("https://claude.ai.attacker.example/oauth/mcp-oauth-client-metadata", "https://attacker.example/cb"), "Claude", 600);
    expect(info).toMatchObject({ verified: false, registration: "cimd", client_id_host: "claude.ai.attacker.example", redirect_host: "attacker.example" });
  });

  it("shows look-alike letters in a host as punycode", () => {
    expect(consentInfo(req("c1", "https://clаude.ai/cb"), "Claude", 600).redirect_host).toBe("xn--clude-5ve.ai");
  });

  it("names an app scheme without a host, and keeps a port on a web host", () => {
    expect(consentInfo(req("c1", "cursor://anysphere.cursor-mcp/oauth/callback"), "Cursor", 600))
      .toMatchObject({ redirect_kind: "app", redirect_scheme: "cursor", redirect_host: null, verified: false });
    expect(consentInfo(req("c1", "https://a.example:8443/cb"), "A", 600).redirect_host).toBe("a.example:8443");
  });

  it("caps the name and never reports negative time left", () => {
    const info = consentInfo(req("c1", "https://a.example/cb"), "x".repeat(300), -5);
    expect(info.client_name).toHaveLength(120);
    expect(info.expires_in).toBe(0);
  });
});
