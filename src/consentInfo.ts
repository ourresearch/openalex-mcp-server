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
};

export interface ConsentInfo {
  /** The name to show: OpenAlex's own when verified, else the name the client chose for itself (cleaned). */
  client_name: string;
  /** True only when the code goes to a vendor's exact https callback (VERIFIED_REDIRECT_URIS). */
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
  const verifiedName = VERIFIED_REDIRECT_URIS[request.redirectUri];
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
 * May /oauth/callback send an error (the person declined, or no valid code came back) to this redirect URI? Nobody
 * has consented at that point, and anyone can register a client and start /authorize, so a redirect to a web host
 * the client chose would make mcp.openalex.org an open redirector (RFC 9700 4.11.2; #1762 FL37), the same reason
 * /authorize shows its errors on its own page. A vendor's exact callback, a loopback address and an app scheme stay
 * on the vendor or on the person's own computer, so those get the error the OAuth spec asks for (RFC 6749 4.1.2.1).
 */
export function errorRedirectAllowed(redirectUri: string): boolean {
  if (VERIFIED_REDIRECT_URIS[redirectUri]) return true;
  let u: URL;
  try {
    u = new URL(redirectUri);
  } catch {
    return false;
  }
  if (u.protocol === "https:") return false;
  if (u.protocol === "http:") return LOOPBACK_HOSTS.has(u.hostname);
  return true; // an app scheme, already allowed by redirectPolicy.ts
}
