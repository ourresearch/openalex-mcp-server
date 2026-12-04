/**
 * Which redirect URIs an OAuth client here may use (oxjob #2323).
 *
 * Registration is open (DCR, by design) and CIMD clients name their own URIs, so the redirect URI is the one thing
 * that decides where an authorization code goes. The MCP authorization spec (2025-11-25, Communication Security):
 * "All redirect URIs MUST be either localhost or use HTTPS." So the rule is an allowlist:
 * - https: to any host;
 * - http: only to a loopback host (native apps such as Claude Code listen on http://localhost:<port>/callback,
 *   RFC 8252 7.3);
 * - a private-use app scheme (RFC 8252 7.1) only when it has the reverse-domain form the RFC asks for (the scheme
 *   contains a ".", e.g. com.example.app:/cb), or is a known native MCP client's own scheme (KNOWN_APP_SCHEMES).
 * Everything else is refused: other network or browser-internal schemes (ftp:, javascript:, data:, ...) and the
 * browser-launch schemes that wrap a web URL (microsoft-edge:http://attacker.example/cb opens a plain-http page in a
 * browser). A private-use URI that wraps another URL is refused too.
 *
 * The same rule runs at registration, at /authorize (clients registered before the rule, and CIMD documents, which
 * skip registration) and again just before the final redirect (requests parked before a deploy).
 */

export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Private-use schemes of native MCP clients that don't use the reverse-domain form. Add one only for a real client
 * (the production OAUTH_KV census in #2323's step file is the source).
 */
const KNOWN_APP_SCHEMES = new Set([
  "cursor:", "vscode:", "vscode-insiders:", "vscodium:", "windsurf:", "zed:",
  // seen in production registrations (census 2026-12-03): Claude Code, WorkBuddy, CodeBuddy, Cherry Studio
  "claude:", "workbuddy:", "workbuddy-ai:", "codebuddycn:", "cherrystudio:",
]);

/** A URL wrapped inside a private-use URI: "<scheme>:http://..." or "<scheme>://https://...". */
const WRAPPED_URL = /^\/*(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|javascript|vbscript|data|file|blob|about|ftp|wss?):)/i;

/** An app link's authority: a host (or bracketed IP literal) and, optionally, a port of digits. No user info. */
const APP_AUTHORITY = /^(?:\[[0-9a-f:.]+\]|[^:@[\]]+)(?::\d+)?$/i;

/**
 * Does the text after a private-use scheme carry another URI? The fixed list in WRAPPED_URL misses opaque wrappers
 * it doesn't name (com.example.app:view-source:http://...), so the rule is structural (#2323 step 3):
 * - "//authority/...": the authority may hold only a host and a numeric port (cursor://anysphere.cursor-mcp/...);
 * - anything else: it may not start, after any slashes, with "<scheme>:".
 */
function wrapsAnotherUri(rest: string): boolean {
  if (WRAPPED_URL.test(rest)) return true;
  // "//authority" only with two slashes: "///x" has an empty authority and its path is checked like an opaque one.
  if (rest.startsWith("//") && !rest.startsWith("///")) {
    const authority = rest.slice(2).split(/[/?#]/, 1)[0];
    return authority !== "" && !APP_AUTHORITY.test(authority);
  }
  return /^\/*[a-z][a-z0-9+.-]*:/i.test(rest);
}

export const MAX_REDIRECT_URIS = 10;
export const MAX_REDIRECT_URI_LENGTH = 512;
export const MAX_CLIENT_NAME_LENGTH = 120;

const SCHEME_RULE =
  "redirect URIs must use https, http only on localhost, a reverse-domain app scheme (com.example.app:/callback, " +
  "RFC 8252 7.1) or a listed native MCP client's scheme (MCP authorization spec)";

/** RFC 8252 7.1 reverse-domain form: two or more dot-separated labels (a scheme like "a." or "a+b.c" is not one). */
const REVERSE_DOMAIN = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/;

/** Why this redirect URI may not receive an authorization code, or null when it may. */
export function redirectUriProblem(uri: unknown): string | null {
  if (typeof uri !== "string") return "redirect URI must be a string";
  // Checked here, not only at registration, so CIMD documents and /authorize get the same cap.
  if (uri.length > MAX_REDIRECT_URI_LENGTH) return `redirect URIs must be at most ${MAX_REDIRECT_URI_LENGTH} characters`;
  // WHATWG URL parsing silently drops tabs and newlines ("java\tscript:" parses as javascript:), so refuse them first.
  if (/[\s\x00-\x1f\x7f-\x9f]/.test(uri)) return "redirect URI must not contain spaces or control characters";
  // The URL parser reads "\" as "/" in http(s) URLs, so a host check and a browser could disagree on the host.
  if (uri.includes("\\")) return "redirect URI must not contain a backslash";
  if (uri.includes("#")) return "redirect URI must not contain a fragment (RFC 6749 3.1.2)";
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return "redirect URI is not a valid URL";
  }
  if (u.username || u.password) return "redirect URI must not contain a user name or password";
  if (u.protocol === "https:") {
    // Our own pages count as "came from OpenAlex" at /oauth/callback (callbackGuard.ts), so a client that sends the
    // browser back to an OpenAlex address could chain one sign-in into another past the confirm page (#2323 step 3).
    const host = u.hostname.replace(/\.+$/, "");
    return host === "openalex.org" || host.endsWith(".openalex.org") ? "redirect URI must not point at OpenAlex itself" : null;
  }
  if (u.protocol === "http:") return LOOPBACK_HOSTS.has(u.hostname) ? null : SCHEME_RULE;
  const reverseDomain = REVERSE_DOMAIN.test(u.protocol.slice(0, -1));
  if (!reverseDomain && !KNOWN_APP_SCHEMES.has(u.protocol)) return SCHEME_RULE;
  // The raw text after the first ":" is what the app (or a browser it hands off to) receives.
  if (wrapsAnotherUri(uri.slice(uri.indexOf(":") + 1))) return "redirect URI must not wrap another URL";
  return null;
}

/** The schemes of a registration's redirect URIs, for the refusal log line (never the whole URI). */
export function redirectSchemes(uris: unknown): string[] {
  if (!Array.isArray(uris)) return [];
  return uris.slice(0, MAX_REDIRECT_URIS).map((u) =>
    typeof u === "string" ? (/^([a-z][a-z0-9+.-]{0,40}):/i.exec(u)?.[1]?.toLowerCase() ?? "?") : typeof u);
}

export interface RegistrationProblem {
  code: "invalid_redirect_uri" | "invalid_client_metadata";
  description: string;
}

/** Why this dynamic client registration is refused, or null to allow it. Input is the raw registration body. */
export function registrationProblem(meta: Record<string, unknown>): RegistrationProblem | null {
  const uris = meta.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0) {
    return { code: "invalid_redirect_uri", description: "redirect_uris is required" };
  }
  if (uris.length > MAX_REDIRECT_URIS) {
    return { code: "invalid_redirect_uri", description: `at most ${MAX_REDIRECT_URIS} redirect_uris` };
  }
  for (const uri of uris) {
    if (typeof uri !== "string") return { code: "invalid_redirect_uri", description: "redirect_uris must be strings" };
    const problem = redirectUriProblem(uri);
    if (problem) return { code: "invalid_redirect_uri", description: problem };
  }
  if (typeof meta.client_name === "string" && meta.client_name.length > MAX_CLIENT_NAME_LENGTH) {
    return { code: "invalid_client_metadata", description: `client_name must be at most ${MAX_CLIENT_NAME_LENGTH} characters` };
  }
  return null;
}
