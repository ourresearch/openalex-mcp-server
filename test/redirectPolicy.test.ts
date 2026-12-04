import { describe, it, expect } from "vitest";
import { redirectSchemes, redirectUriProblem, registrationProblem } from "../src/redirectPolicy";

// oxjob #2323: the MCP authorization spec says every redirect URI MUST be https or localhost.
describe("redirectUriProblem", () => {
  it("allows https, loopback http and private-use app schemes", () => {
    for (const uri of [
      "https://attacker.example/cb",
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "http://localhost:33418/callback",
      "http://127.0.0.1:8080/cb",
      "http://[::1]:9000/cb",
      "http://127.1/cb", // the URL parser normalizes this to 127.0.0.1, still loopback
      "cursor://anysphere.cursor-retrieval/oauth/callback",
      "vscode://vscode.github-authentication/did-authenticate",
    ]) expect(redirectUriProblem(uri), uri).toBeNull();
  });

  it("refuses a redirect URI on OpenAlex's own site, which could chain one sign-in into another (#2323 step 3)", () => {
    for (const uri of ["https://mcp.openalex.org/oauth/callback?request=x&error=access_denied", "https://openalex.org/cb", "https://OPENALEX.ORG./cb", "https://openalex.org../cb", "https://a.b.openalex.org/cb"]) {
      expect(redirectUriProblem(uri), uri).toMatch(/OpenAlex itself/);
    }
    for (const uri of ["https://notopenalex.org/cb", "https://openalex.org.example/cb"]) expect(redirectUriProblem(uri), uri).toBeNull();
  });

  it("refuses plain http to any other host", () => {
    for (const uri of [
      "http://attacker.example/cb",
      "http://localhost.attacker.example/cb",
      "http://localhost@attacker.example/cb",
      "http://10.0.0.1/cb",
      "HTTP://ATTACKER.EXAMPLE/cb",
      "http:attacker.example/cb",
      "http://localhost./cb",
    ]) expect(redirectUriProblem(uri), uri).toMatch(/https|user name/);
  });

  it("refuses other network and browser-internal schemes", () => {
    for (const uri of ["ftp://attacker.example/cb", "ws://attacker.example/cb", "wss://attacker.example/cb", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "blob:https://a.example/x", "about:blank"]) {
      expect(redirectUriProblem(uri), uri).toMatch(/https/);
    }
  });

  it("allows only reverse-domain or known native-client private-use schemes", () => {
    for (const uri of [
      "com.example.app:/oauth2redirect",
      "com.example.app://localhost:8080/cb",
      "vscode-insiders://vscode.github-authentication/did-authenticate",
      "windsurf://codeium.windsurf/oauth/callback",
      "zed://oauth/callback",
      "Cursor://anysphere.cursor-mcp/oauth/callback",
      // real clients in the 2026-12-03 production census
      "claude://claude.ai/mcp-auth-callback/sdk",
      "workbuddy://workbuddy/mcp/custom-mcp%3Aopenalex/oauth/callback",
      "workbuddy-ai://workbuddy/mcp/custom-mcp%3Aopenalex/oauth/callback",
      "vscodium://saoudrizwan.claude-dev/mcp-auth/callback/a979400ee07737ee",
      "codebuddycn://codebuddy-ide/mcp/openalex/oauth/callback",
      "cherrystudio://plugins/mcp/oauth-callback",
    ]) expect(redirectUriProblem(uri), uri).toBeNull();
    for (const uri of [
      "microsoft-edge:http://attacker.example/cb",
      "microsoft-edge:https://attacker.example/cb",
      "googlechrome://attacker.example/cb",
      "x-safari-https://attacker.example/cb",
      "firefox:http://attacker.example/cb",
      "ldap://attacker.example/cb",
      "intent://attacker.example/cb",
      "myapp://cb",
      "a.:/cb",
      "a..b:/cb",
      "a+b.c:/cb",
    ]) expect(redirectUriProblem(uri), uri).toMatch(/https/);
  });

  it("refuses a private-use URI that wraps another URL", () => {
    for (const uri of [
      "cursor:http://attacker.example/cb",
      "cursor://https://attacker.example/cb",
      "claude:http://attacker.example/cb",
      "claude://https://attacker.example/cb",
      "com.example.app:https://attacker.example/cb",
      "com.example.app:javascript:alert(1)",
      "com.example.app:///http://attacker.example/cb",
      // opaque wrappers the fixed list doesn't name, and an authority that isn't host[:port] (#2323 step 3)
      "com.example.app:view-source:http://attacker.example/cb",
      "com.example.app:/view-source:http://attacker.example/cb",
      "com.example.app:x-callback:attacker",
      "com.example.app:///view-source:http://attacker.example/cb",
      "com.example.app:///x-callback:attacker",
    ]) expect(redirectUriProblem(uri), uri).toMatch(/wrap another URL/);
    // An authority that isn't host[:port]: the URL parser or the user-info rule may refuse it first.
    for (const uri of [
      "cursor://view-source:http://attacker.example/cb",
      "cursor://anysphere.cursor-mcp:x/oauth/callback",
      "cursor://user@anysphere.cursor-mcp/oauth/callback",
      "cursor://:@anysphere.cursor-mcp/oauth/callback",
      "com.example.app://:8080/cb",
    ]) expect(redirectUriProblem(uri), uri).toMatch(/wrap another URL|not a valid URL|user name/);
  });

  it("refuses whitespace before a wrapped URL, which the URL parser would keep or drop (#2323 step 3)", () => {
    for (const uri of ["com.example.app: https://attacker.example/cb", "com.example.app:\thttps://attacker.example/cb", "com.example.app:\nhttps://attacker.example/cb"]) {
      expect(redirectUriProblem(uri), JSON.stringify(uri)).toMatch(/spaces or control characters/);
    }
  });

  it("still allows app links with a host and a numeric port, or a plain path (#2323 step 3)", () => {
    for (const uri of [
      "com.example.app://localhost:8080/cb",
      "com.example.app://localhost:8080?x=1",
      "com.example.app://[::1]:8080/cb",
      "com.example.app://",
      "com.example.app:///oauth2redirect",
      "com.example.app:/oauth2redirect",
      "com.example.app:oauth2redirect",
      "com.googleusercontent.apps.123-abc:/oauth2redirect",
      "workbuddy://workbuddy/mcp/custom-mcp%3Aopenalex/oauth/callback",
    ]) expect(redirectUriProblem(uri), uri).toBeNull();
  });

  it("refuses non-strings, backslashes and over-long URIs on every path", () => {
    expect(redirectUriProblem(42)).toMatch(/string/);
    expect(redirectUriProblem(undefined)).toMatch(/string/);
    expect(redirectUriProblem("https://a.example\\@attacker.example/cb")).toMatch(/backslash/);
    expect(redirectUriProblem("https://a.example/" + "x".repeat(600))).toMatch(/512/);
  });

  it("refuses whitespace and control characters the URL parser would silently drop", () => {
    for (const uri of ["java\tscript:alert(1)", "http://local\thost.attacker.example/cb", " https://a.example/cb", "https://a.example/cb\n"]) {
      expect(redirectUriProblem(uri), JSON.stringify(uri)).toMatch(/control characters/);
    }
  });

  it("refuses fragments, user info and unparseable URIs", () => {
    expect(redirectUriProblem("https://a.example/cb#frag")).toMatch(/fragment/);
    expect(redirectUriProblem("https://user:pw@a.example/cb")).toMatch(/user name/);
    expect(redirectUriProblem("http://attacker.example@localhost/cb")).toMatch(/user name/);
    expect(redirectUriProblem("not a url")).toMatch(/control characters|valid URL/);
    expect(redirectUriProblem("nourl")).toMatch(/valid URL/);
  });
});

describe("registrationProblem", () => {
  it("allows a normal registration", () => {
    expect(registrationProblem({ client_name: "Claude Code", redirect_uris: ["http://localhost:5000/callback"] })).toBeNull();
  });

  it("refuses when any redirect URI is plain http to a remote host", () => {
    expect(registrationProblem({ redirect_uris: ["https://ok.example/cb", "http://attacker.example/cb"] })).toMatchObject({ code: "invalid_redirect_uri" });
  });

  it("refuses missing or empty redirect_uris", () => {
    expect(registrationProblem({})).toMatchObject({ code: "invalid_redirect_uri" });
    expect(registrationProblem({ redirect_uris: [] })).toMatchObject({ code: "invalid_redirect_uri" });
  });

  it("caps the number and length of redirect URIs and the client name length", () => {
    const uris = Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`);
    expect(registrationProblem({ redirect_uris: uris })?.description).toMatch(/at most 10/);
    expect(registrationProblem({ redirect_uris: ["https://a.example/" + "x".repeat(600)] })?.description).toMatch(/512/);
    expect(registrationProblem({ redirect_uris: ["https://a.example/cb"], client_name: "x".repeat(121) })).toMatchObject({ code: "invalid_client_metadata" });
  });

  it("names only the schemes of refused redirect URIs, for the log line", () => {
    expect(redirectSchemes(["Trae://x/cb", "https://a.example/cb", 7, "no scheme"])).toEqual(["trae", "https", "number", "?"]);
    expect(redirectSchemes("https://a.example/cb")).toEqual([]);
  });
});
