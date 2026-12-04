/**
 * What the consent page at openalex.org shows about a parked authorization request (oxjob #2323, step 2).
 *
 * Registration is open (DCR) and CIMD clients name themselves, so a client's name proves nothing: anyone can register
 * a client called "Claude". Until this, the consent page read that name from its own URL (`?client=`), which anyone
 * can edit too. The MCP authorization spec (2025-11-25) says the server "MUST clearly display the redirect URI
 * hostname during authorization", and its Security Best Practices say the consent screen must show where the code
 * will be sent. So the page now asks this Worker, by request id, for:
 * - where the authorization code goes (the redirect URI's host, "an app on this computer" for loopback, or the app
 *   scheme), read from the request the Worker validated and will redirect to;
 * - whether OpenAlex recognises the client (VERIFIED_CLIENT_IDS, VERIFIED_REDIRECT_URIS), and if so, OpenAlex's own
 *   name for it instead of the self-chosen one.
 * The request id is 32 random bytes and the record lives 10 minutes, so nothing here is guessable, and it holds
 * nothing a person holding the consent link couldn't see on the consent page.
 */
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";

/**
 * CIMD documents OpenAlex trusts, by exact client_id URL. The document lives on the vendor's own host, so a request
 * carrying this client_id was configured by that vendor (for a loopback redirect, any app on the person's own
 * computer could reuse it, which a remote attacker can't exploit: the code goes to that computer).
 */
const VERIFIED_CLIENT_IDS: Record<string, string> = {
  "https://claude.ai/oauth/mcp-oauth-client-metadata": "Claude",
  "https://claude.ai/oauth/claude-code-client-metadata": "Claude Code",
  "https://chatgpt.com/oauth/client.json": "ChatGPT",
};

/**
 * Exact web redirect URIs that only the vendor can receive codes at. A DCR client sending its code here hands it to
 * that vendor whatever it calls itself, so OpenAlex can name the vendor. Only https URIs on the vendor's own host.
 */
const VERIFIED_REDIRECT_URIS: Record<string, string> = {
  "https://claude.ai/api/mcp/auth_callback": "Claude",
  "https://chatgpt.com/connector_platform_oauth_redirect": "ChatGPT",
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface ConsentInfo {
  /** The name to show: OpenAlex's own name when verified, else the name the client chose for itself. */
  client_name: string;
  /** True when OpenAlex recognises the client (its client_id document or its redirect URI); see above. */
  verified: boolean;
  /** "cimd": the client_id is the URL of the client's own metadata document; "dcr": it registered here. */
  registration: "cimd" | "dcr";
  /** For CIMD: the host that published the client's metadata document (and so chose its name). */
  client_id_host: string | null;
  /** Where the authorization code goes: a web host, an app on this computer (loopback), or an app by its scheme. */
  redirect_kind: "web" | "loopback" | "app";
  /** For "web": the host (with port, if any) that receives the code. Punycode, so look-alike letters show as xn--. */
  redirect_host: string | null;
  /** For "app": the URI scheme without the colon (e.g. "cursor"). */
  redirect_scheme: string | null;
  /** Seconds left before this request expires. */
  expires_in: number;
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
  let redirect_kind: ConsentInfo["redirect_kind"];
  let redirect_host: string | null = null;
  let redirect_scheme: string | null = null;
  if (u.protocol === "https:") {
    redirect_kind = "web";
    redirect_host = u.host;
  } else if (u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname)) {
    redirect_kind = "loopback";
  } else {
    redirect_kind = "app";
    redirect_scheme = u.protocol.slice(0, -1);
  }
  const verifiedName =
    (clientIdHost ? VERIFIED_CLIENT_IDS[request.clientId] : undefined) ?? VERIFIED_REDIRECT_URIS[request.redirectUri];
  return {
    client_name: (verifiedName ?? selfChosenName).slice(0, 120),
    verified: Boolean(verifiedName),
    registration: clientIdHost ? "cimd" : "dcr",
    client_id_host: clientIdHost,
    redirect_kind,
    redirect_host,
    redirect_scheme,
    expires_in: Math.max(0, Math.round(expiresIn)),
  };
}
