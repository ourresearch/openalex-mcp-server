/**
 * What the consent page at openalex.org shows about a parked authorization request (oxjob #2323, step 2).
 *
 * Registration is open (DCR) and CIMD clients name themselves, so a client's name proves nothing: anyone can register
 * a client called "Claude". Until this, the consent page read that name from its own URL (`?client=`), which anyone
 * can edit too. The MCP authorization spec (2025-11-25) says the server "MUST clearly display the redirect URI
 * hostname during authorization", and its Security Best Practices say the consent screen must show where the code
 * will be sent. So the page now asks this Worker, by request id, for:
 * - where the authorization code goes (the redirect URI's host, flagged loopback for an app on the person's own
 *   computer, or the app scheme), read from the request the Worker validated and will redirect to;
 * - whether OpenAlex recognises the destination (VERIFIED_REDIRECT_URIS), and if so, OpenAlex's own name for it.
 * The request id is 32 random bytes and the record lives 10 minutes, so nothing here is guessable, and it holds
 * nothing a person holding the consent link couldn't see on the consent page.
 *
 * "Verified" rests on where the code goes, never on the client_id: a client_id (a CIMD URL included) is public, so
 * any app can send one. Only a vendor's own https callback guarantees that vendor receives the code. A loopback or
 * app-scheme redirect reaches whatever program on the computer listens there, so it is never verified.
 */
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { LOOPBACK_HOSTS } from "./redirectPolicy";

/** Exact https redirect URIs only the vendor can receive codes at, with OpenAlex's name for the vendor's app. */
const VERIFIED_REDIRECT_URIS: Record<string, string> = {
  "https://claude.ai/api/mcp/auth_callback": "Claude",
  "https://claude.com/api/mcp/auth_callback": "Claude",
  "https://chatgpt.com/connector_platform_oauth_redirect": "ChatGPT",
  // Perplexity's eight, as its client metadata document lists them (https://www.perplexity.ai/.well-known/mcp-client.json,
  // read 2026-12-17). Every host is Perplexity's own (oxjob #1294).
  "https://www.perplexity.ai/rest/connections/oauth_callback": "Perplexity",
  "https://www.perplexity.com/rest/connections/oauth_callback": "Perplexity",
  "https://enterprise.perplexity.ai/rest/connections/oauth_callback": "Perplexity",
  "https://enterprise.perplexity.com/rest/connections/oauth_callback": "Perplexity",
  "https://staging.perplexity.ai/rest/connections/oauth_callback": "Perplexity",
  "https://staging.perplexity.com/rest/connections/oauth_callback": "Perplexity",
  "https://testing.perplexity.ai/rest/connections/oauth_callback": "Perplexity",
  "https://testing.perplexity.com/rest/connections/oauth_callback": "Perplexity",
};

/**
 * Our own plugin's callback in ChatGPT's directory (oxjob #1294): shown as ChatGPT on the consent page, and nothing more
 * (destinationKind stays "web", so /oauth/callback keeps its confirm step). OpenAI gives a plugin its own callback,
 * https://chatgpt.com/connector/oauth/{id}; the draft's page in OpenAI's portal shows ours (read 27 Dec 2026; check it again
 * once published). Exact id, never the pattern: anyone can make a ChatGPT plugin that sends people to our sign-in and the
 * token to their own server, and only the id tells it from ours.
 */
const OWN_PLUGIN_REDIRECT_URIS: Record<string, string> = {
  "https://chatgpt.com/connector/oauth/op9kBDaiY97I": "ChatGPT",
};

export interface ConsentInfo {
  /** The name to show: OpenAlex's own when verified, else the name the client chose for itself (cleaned). */
  client_name: string;
  /** True only when the code goes to a vendor's exact https callback (VERIFIED_ or OWN_PLUGIN_REDIRECT_URIS). */
  verified: boolean;
  /** "cimd": the client_id is the URL of the client's own metadata document; "dcr": it registered here. */
  registration: "cimd" | "dcr";
  /** For CIMD: the host that published the client's metadata document (and so chose its name). */
  client_id_host: string | null;
  /** Where the code goes: a web host, a loopback address (an app on this computer), or an app by its URI scheme. */
  redirect_kind: "web" | "loopback" | "app";
  /**
   * The redirect URI's host with port, if it has one. Web and loopback hosts come back in punycode, so look-alike
   * letters show as xn--. For "app" it is the app link's authority (cursor://anysphere.cursor-mcp/...), which the app
   * reads, not a network destination; non-ASCII there comes back percent-encoded.
   */
  redirect_host: string | null;
  /** For "app": the URI scheme without the colon (e.g. "cursor"). */
  redirect_scheme: string | null;
  /** Seconds left before this request expires. */
  expires_in: number;
}

/** Control and bidirectional-formatting characters, which can hide or reorder the text around a name. */
const UNSAFE_NAME_CHARS = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

function cleanName(name: string): string {
  const clean = name.replace(UNSAFE_NAME_CHARS, "").replace(/\s+/g, " ").trim().slice(0, 120);
  return clean || "An MCP client";
}

function cimdHost(clientId: string): string | null {
  if (!clientId.startsWith("https://")) return null;
  try {
    return new URL(clientId).host;
  } catch {
    return null;
  }
}

/** The consent page's view of a parked request. `selfChosenName` is the name the client gave itself. */
export function consentInfo(request: AuthRequest, selfChosenName: string, expiresIn: number): ConsentInfo {
  const clientIdHost = cimdHost(request.clientId);
  const u = new URL(request.redirectUri); // validated at /authorize (redirectPolicy.ts)
  const isWeb = u.protocol === "https:" || u.protocol === "http:";
  const redirect_kind: ConsentInfo["redirect_kind"] = !isWeb ? "app" : LOOPBACK_HOSTS.has(u.hostname) ? "loopback" : "web";
  const verifiedName = VERIFIED_REDIRECT_URIS[request.redirectUri] ?? OWN_PLUGIN_REDIRECT_URIS[request.redirectUri];
  return {
    client_name: verifiedName ?? cleanName(selfChosenName),
    verified: Boolean(verifiedName),
    registration: clientIdHost ? "cimd" : "dcr",
    client_id_host: clientIdHost,
    redirect_kind,
    redirect_host: u.host || null,
    redirect_scheme: isWeb ? null : u.protocol.slice(0, -1),
    expires_in: Math.max(0, Math.floor(expiresIn)),
  };
}

/**
 * Where a redirect URI sends the browser, for /oauth/callback's rules (#2323 step 3): "vendor" for an exact vendor
 * callback (VERIFIED_REDIRECT_URIS), else the consent page's redirect_kind ("loopback", "app" or "web").
 */
export function destinationKind(redirectUri: string): "vendor" | ConsentInfo["redirect_kind"] {
  if (VERIFIED_REDIRECT_URIS[redirectUri]) return "vendor";
  let u: URL;
  try {
    u = new URL(redirectUri);
  } catch {
    return "web"; // unreachable after redirectPolicy.ts; the strictest kind if it ever happens
  }
  if (u.protocol === "https:" || u.protocol === "http:") return LOOPBACK_HOSTS.has(u.hostname) ? "loopback" : "web";
  return "app";
}
