/**
 * Cloudflare Worker entry: an OAuth 2.1 authorization server (workers-oauth-provider) wrapped
 * around the OpenAlex MCP server, served over Streamable HTTP at /mcp.
 *
 * Every /mcp request carries a bearer token issued here; the grant behind it holds the
 * OpenAlex API key of the user who consented at openalex.org (see auth.ts). There is no
 * shared server key and no header passthrough: every call spends the user's own budget.
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import { OAuthProvider, AuthorizationError } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./server";
import { OpenAlexClient } from "./openalex";
import { UsersApiClient } from "./users";
import { jevJudge } from "./sameWork";
import {
  type AuthEnv, type GrantProps, SCOPE, storePending, peekPending, takePending, randomId, consentUrl, exchangeCode, ExchangeError,
  grantIdOf, isCimdClientId, keyLabel, PENDING_TTL_SECONDS,
} from "./auth";
import { consentInfo, destinationKind } from "./consentInfo";
import { cameFromOpenAlexSite, clearConfirmCookie, confirmCookie, confirmedHere, pointsAtThisHost } from "./callbackGuard";
import { registerRateLimited, type RegisterLimitEnv } from "./registerLimit";
import { ICON_PNG_BASE64 } from "./icon";
import { redirectSchemes, redirectUriProblem, registrationProblem } from "./redirectPolicy";
import { reportError, withErrorReporting, type SentryEnv } from "./sentry";
import {
  cimdClientIdOf, ensureCimdCached, isVendorCimdUrl, keepLastGood, openCimdCache,
} from "./cimdLastGood";

/**
 * An assistant sends several searches in the same second, and the API takes one semantic or long Boolean search a second per
 * account, so all but the first are refused. A single retry sends them back together, to be refused again (oxjob #4114).
 * Per-second limits only (PER_SECOND_REASONS in openalex.ts): what the API rations on purpose is not asked more often.
 */
const USER_RATE_RETRIES = 4;

export interface Env extends AuthEnv, SentryEnv, RegisterLimitEnv {
  ENVIRONMENT: string;
  OPENALEX_API_BASE: string;
  /** `core` previews the API's new-form OQL echo before its default flips (#1555); unset in wrangler.jsonc. */
  OQL_STYLE?: string;
  /** Exact public MCP endpoint URL; doubles as the OAuth resource identifier (RFC 9728). */
  MCP_PUBLIC_URL: string;
  /** "true" to register find_experts (staging only until oxjob #1274 v2). */
  FIND_EXPERTS?: string;
  KEYWORD_SEARCH?: string;
  ALERT_TOOLS?: string;
  /** ChatGPT plugin-directory domain verification token (oxjob #1294); served verbatim at /.well-known/openai-apps-challenge. */
  OPENAI_APPS_CHALLENGE?: string;
  /** Jev (TypeSafe), which decides resolve_references' free-text matches (oxjob #1330); unset = the title score decides. */
  TYPESAFE_API_KEY?: string;
  /** Shared with openalex-api-proxy: our calls wait their turn instead of getting a per-second 429 (oxjob #4119). Unset = off. */
  CONNECTOR_TOKEN?: string;
  ANALYTICS?: AnalyticsEngineDataset;
}

const DOCS_URL = "https://help.openalex.org/access/connector/";

const MCP_CORS = {
  origin: "*",
  allowHeaders: ["Content-Type", "Authorization", "Accept", "Mcp-Session-Id", "Mcp-Protocol-Version", "Last-Event-ID"],
  exposeHeaders: ["Mcp-Session-Id", "Mcp-Protocol-Version", "WWW-Authenticate"],
  allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
};

/** Hono's default error handler (log, plain 500) plus a Sentry report (oxjob #1685): Hono catches route errors itself. */
function onAppError(err: Error, c: { text: (body: string, status: 500) => Response }): Response {
  if ("getResponse" in err && typeof err.getResponse === "function") return err.getResponse() as Response;
  console.error(err);
  reportError(err, { site: "route", handled: false });
  return c.text("Internal Server Error", 500);
}

// ---------------------------------------------------------------------------------------------
// Public handler: landing page, health, and the two halves of the consent round-trip.
// ---------------------------------------------------------------------------------------------
const publicApp = new Hono<{ Bindings: Env }>();
publicApp.onError(onAppError);
publicApp.use("/mcp", cors(MCP_CORS));
publicApp.use("/mcp/*", cors(MCP_CORS));

publicApp.get("/", (c) =>
  c.json({
    name: SERVER_NAME,
    version: SERVER_VERSION,
    description: "Official OpenAlex MCP server. Connect an MCP client (e.g. Claude) to the /mcp endpoint and log in with your OpenAlex account.",
    mcp_endpoint: c.env.MCP_PUBLIC_URL,
    transport: "streamable-http",
    auth: "oauth2",
    docs: DOCS_URL,
    source: "https://github.com/ourresearch/openalex-mcp-server",
    support: "support@openalex.org",
  })
);

/** Listing icon: the connectors directory and clients read the favicon from the server origin. */
const iconResponse = () => {
  const bytes = Uint8Array.from(atob(ICON_PNG_BASE64), (ch) => ch.charCodeAt(0));
  return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
};
publicApp.get("/favicon.ico", () => iconResponse());
publicApp.get("/icon-512.png", () => iconResponse());

/** ChatGPT plugin directory: the OpenAI portal issues a token that must be served verbatim at this path (oxjob #1294). */
publicApp.get("/.well-known/openai-apps-challenge", (c) =>
  c.env.OPENAI_APPS_CHALLENGE ? c.text(c.env.OPENAI_APPS_CHALLENGE) : c.notFound()
);

publicApp.get("/health", (c) =>
  c.json({ ok: true, env: c.env.ENVIRONMENT, oauth: true, exchange_secret: Boolean(c.env.OAUTH_EXCHANGE_SECRET) })
);

/** OAuth authorization endpoint: validate, park the request, send the user to openalex.org to consent. */
publicApp.get("/authorize", async (c) => {
  const env = c.env;
  let request;
  try {
    request = await env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  } catch (e: any) {
    if (e instanceof AuthorizationError) {
      // Never redirect an error to e.redirectUri. Every client here registered itself (open DCR, or CIMD, where the
      // client's own document names its URIs), so a redirect_uri that matched proves only that the requester chose
      // it: redirecting there would make this host an open redirector (RFC 9700 section 4.11.2). Show it here instead.
      return c.html(errorPage(`This connection request is not valid (${e.code}: ${e.description}). Go back to your app and connect again.`), 400);
    }
    return c.json({ error: "invalid_request", error_description: e?.message ?? String(e) }, 400);
  }
  // Registration refuses a plain-http remote redirect URI, but clients registered before that rule and CIMD
  // documents can still name one, so it is checked here too (#2323). Shown on this host, never redirected.
  const redirectProblem = redirectUriProblem(request.redirectUri);
  if (redirectProblem) {
    return c.html(errorPage(`This connection request is not valid (invalid_request: ${redirectProblem}). Go back to your app and connect again.`), 400);
  }
  const client = await env.OAUTH_PROVIDER.lookupClient(request.clientId);
  const clientName = (client?.clientName ?? "An MCP client").slice(0, 120);
  const id = await storePending(env, request, clientName);
  const callback = new URL("/oauth/callback", c.req.url).toString();
  return c.redirect(consentUrl(env, id, callback), 302);
});

/**
 * What the consent page shows (#2323): where the code goes and whether OpenAlex recognises the client, read from the
 * parked request, not from the consent link (anyone can edit that). Read-only: /oauth/callback still uses it up.
 * Only the consent page's own origin may read it from a browser.
 */
publicApp.use("/oauth/request/*", cors({
  origin: (origin, c) => (origin === new URL(c.env.OPENALEX_WEB_BASE).origin ? origin : null),
  allowMethods: ["GET"],
  maxAge: 600,
}));
publicApp.get("/oauth/request/:id", async (c) => {
  c.header("Cache-Control", "no-store");
  // The consent page retries a 404 twice and says which try this is. A retry that succeeds (oauth_request_info_late)
  // means a transient miss, likely KV propagation; correlate with /authorize timing before moving the store.
  const attempt = Math.max(0, Math.min(9, Math.trunc(Number(c.req.query("attempt")) || 0)));
  const pending = await peekPending(c.env, c.req.param("id"));
  const expiresIn = pending ? Math.floor((pending.createdAt + PENDING_TTL_SECONDS * 1000 - Date.now()) / 1000) : 0;
  // A request parked before a redirect rule shipped would be refused at the callback, so it isn't shown either; nor
  // is one with under a second left.
  if (!pending || expiresIn < 1 || redirectUriProblem(pending.request.redirectUri)) {
    console.log(JSON.stringify({ event: "oauth_request_info_miss", attempt,
      reason: !pending ? "not_found" : expiresIn < 1 ? "expiring" : "redirect_rule" }));
    return c.json({ error: "not_found", error_description: "This sign-in request isn't available: it expired, was used, or was never made. Go back to your app and connect again." }, 404);
  }
  if (attempt > 0) console.log(JSON.stringify({ event: "oauth_request_info_late", attempt }));
  return c.json(consentInfo(pending.request, pending.clientName, expiresIn));
});

/** The consent page sends the browser back here with either a signed code or an error. */
publicApp.get("/oauth/callback", (c) => oauthCallback(c, new URL(c.req.url).searchParams, false));

/**
 * The Continue button on the confirm page posts here, with the token paired with this browser's cookie. It sends a
 * small url-encoded form (at most 8 KB, room for a long code); anything else is refused.
 */
publicApp.post("/oauth/callback", async (c) => {
  callbackHeaders(c);
  const type = (c.req.header("Content-Type") ?? "").split(";", 1)[0].trim().toLowerCase();
  const body = type === "application/x-www-form-urlencoded" ? await readAtMost(c.req.raw, 8192) : null;
  if (body === null) return c.html(errorPage("This sign-in request is not valid. Go back to your app and connect again."), 400);
  const form = new URLSearchParams(body);
  const q = new URLSearchParams();
  for (const k of ["request", "code", "error", "confirm"]) if (form.get(k) !== null) q.set(k, form.get(k)!);
  return oauthCallback(c, q, true);
});

/** The request body as text, or null once it passes `limit` bytes (read in chunks, so a big body is never held). */
async function readAtMost(request: Request, limit: number): Promise<string | null> {
  if (Number(request.headers.get("Content-Length") ?? 0) > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * Callback pages are never cached or framed (a framed Continue button could be pressed by a trick), and send a
 * Referer only to this origin: the Continue press can show where it came from, the client never sees the code in one.
 */
function callbackHeaders(c: any) {
  c.header("Cache-Control", "no-store");
  c.header("X-Frame-Options", "DENY");
  c.header("Content-Security-Policy", "frame-ancestors 'none'");
  c.header("Referrer-Policy", "same-origin");
}

async function oauthCallback(c: any, q: URLSearchParams, pressedContinue: boolean) {
  const env = c.env as Env;
  callbackHeaders(c);
  const requestId = q.get("request");
  const parked = await peekPending(env, requestId);
  if (!parked) {
    return c.html(errorPage("This sign-in link has expired or was already used. Go back to your app and connect again."), 400);
  }
  // The callback acts on its own only for a browser the consent page sent here (callbackGuard.ts): a handed-out link
  // would otherwise make mcp.openalex.org bounce whoever follows it to the client's site (#2323 step 3, FL37). For an
  // unproven arrival it names the destination and waits for a click; the request stays unused until then. A vendor's
  // own callback and a loopback app gain an attacker nothing, so those act from any browser.
  // A redirect URI the rule refuses, or one on the host this Worker answers on (a client that could chain one sign-in
  // into another as same-origin, past the confirm page): used up and refused, never shown a Continue.
  if (redirectUriProblem(parked.request.redirectUri) || pointsAtThisHost(parked.request.redirectUri, c.req.url)) {
    await takePending(env, requestId);
    return c.html(errorPage("This connection request is not valid. Go back to your app and connect again."), 400);
  }
  const kind = destinationKind(parked.request.redirectUri);
  if ((kind === "web" || kind === "app")
      && !cameFromOpenAlexSite(c.req.raw, env.OPENALEX_WEB_BASE)
      && !(pressedContinue && confirmedHere(c.req.raw, requestId!, q.get("confirm")))) {
    console.log(JSON.stringify({ event: "oauth_callback_not_from_consent", kind, pressed_continue: pressedContinue,
      sec_fetch_site: c.req.header("Sec-Fetch-Site")?.slice(0, 20) ?? null, has_referer: Boolean(c.req.header("Referer")) }));
    if (pressedContinue) {
      // A press that proves nothing: a browser that keeps no cookies and sends neither header, or a form posted from
      // elsewhere. Say so once instead of showing Continue again; the request stays unused until it expires.
      return c.html(errorPage(`Your browser didn't send back what this page needs to continue (it may block cookies for ${new URL(c.req.url).host}). Go back to your app and connect again, or use another browser.`), 400);
    }
    const token = randomId(18);
    c.header("Set-Cookie", confirmCookie(requestId!, token));
    const fields: [string, string][] = [["request", requestId!], ["confirm", token]];
    for (const k of ["code", "error"]) if (q.get(k) !== null) fields.push([k, q.get(k)!]);
    return c.html(confirmPage(new URL(parked.request.redirectUri), fields));
  }
  const pending = await takePending(env, requestId);
  if (!pending) {
    return c.html(errorPage("This sign-in link has expired or was already used. Go back to your app and connect again."), 400);
  }
  if (pressedContinue) c.header("Set-Cookie", clearConfirmCookie(requestId!));
  // Same rules as above, on the record just taken: a request parked before the rule shipped must not complete (#2323).
  if (redirectUriProblem(pending.request.redirectUri) || pointsAtThisHost(pending.request.redirectUri, c.req.url)) {
    return c.html(errorPage("This connection request is not valid. Go back to your app and connect again."), 400);
  }
  const back = (error: string, description: string) => {
    const u = new URL(pending.request.redirectUri);
    u.searchParams.set("error", error);
    u.searchParams.set("error_description", description);
    if (pending.request.state) u.searchParams.set("state", pending.request.state);
    if (pending.request.issuer) u.searchParams.set("iss", pending.request.issuer);
    if (kind !== "web") return c.redirect(u.toString(), pressedContinue ? 303 : 302);
    // An error to a web host OpenAlex doesn't recognise waits for the person's click on a link that names the host,
    // even from the consent page: Cancel on an attacker's consent link must not land on the attacker's site.
    console.log(JSON.stringify({ event: "oauth_callback_error_shown", error }));
    const declined = error === "access_denied" && Boolean(q.get("error"));
    return c.html(returnPage(declined
      ? "You didn't connect the app to your OpenAlex account, so nothing was shared with it."
      : error === "temporarily_unavailable"
        ? "OpenAlex accounts are unavailable right now. Try connecting again in a minute."
        : "This sign-in didn't complete. Connect again from your app.", u), declined ? 200 : 400);
  };
  if (q.get("error")) return back("access_denied", "The user declined to connect their OpenAlex account.");
  const code = q.get("code");
  if (!code) return back("access_denied", "No consent code was returned.");

  let identity;
  try {
    identity = await exchangeCode(env, code, q.get("request")!);
  } catch (e: any) {
    const status = e instanceof ExchangeError ? e.status : 500;
    console.error("oauth exchange failed", status, e?.message);
    if (status >= 500) reportError(e, { site: "oauth_exchange", extra: { status } });
    return back(status >= 500 ? "temporarily_unavailable" : "access_denied", status >= 500 ? "OpenAlex accounts are unavailable right now; try again in a minute." : e?.message ?? "Consent could not be verified.");
  }

  const props: GrantProps = {
    userId: identity.user_id,
    email: identity.email,
    displayName: identity.display_name,
    apiKey: identity.api_key,
    keyKind: identity.key_kind,
    organizationName: identity.organization_name ?? undefined,
    clientName: pending.clientName,
    personalApiKey: identity.personal_api_key ?? (identity.key_kind === "personal" ? identity.api_key : undefined),
  };
  // completeAuthorization looks the client up again: make sure its metadata document is at hand (#2681).
  const keep = await seedCimd(env, pending.request.clientId);
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: pending.request,
    userId: identity.user_id,
    metadata: { clientName: pending.clientName, keyKind: identity.key_kind, organizationName: identity.organization_name ?? null, grantedAt: new Date().toISOString() },
    scope: [SCOPE],
    props,
    // Keep the user's other grants for a CIMD client: its client_id and redirect URI are shared by every connection
    // of that app (every Claude organization), so the library's default would sign the others out (#4117).
    // Its own default from 1.5.0. A DCR client keeps the default (one grant per installation). Key rotation still
    // ends every grant, each on its own 401 (handleMcp); a grant nobody uses again expires in KV with its refresh TTL.
    revokeExistingGrants: !isCimdClientId(pending.request.clientId),
  });
  if (keep) c.executionCtx.waitUntil(keep());
  return c.redirect(redirectTo, pressedContinue ? 303 : 302);
}

publicApp.notFound((c) => c.json({ error: "Not found. The MCP endpoint is /mcp.", docs: DOCS_URL }, 404));

const escHtml = (text: string) =>
  text.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);

function errorPage(message: string, extra = ""): string {
  return `<!doctype html><meta charset="utf-8"><title>OpenAlex MCP</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>OpenAlex</h1><p>${escHtml(message)}</p>${extra}</body>`;
}

/**
 * For a callback link that didn't arrive from OpenAlex's pages: name where it leads and wait for a press on Continue,
 * a form post (never a link a preview or prefetch could follow) carrying the token paired with this browser's cookie.
 * An app link is named by its scheme and any authority.
 */
function confirmPage(destination: URL, fields: [string, string][]): string {
  const where = destination.protocol === "https:" || destination.protocol === "http:" ? destination.host
    : destination.host ? `${destination.protocol}//${destination.host}` : destination.protocol;
  const inputs = fields.map(([k, v]) => `<input type="hidden" name="${escHtml(k)}" value="${escHtml(v)}">`).join("");
  return errorPage(`This sign-in link didn't come straight from the OpenAlex consent page. It continues to ${where}. Continue only if you just pressed Allow or Cancel on the OpenAlex page yourself.`,
    `<form method="post" action="/oauth/callback">${inputs}<button type="submit">Continue to ${escHtml(where)}</button></form>`);
}

/** An error page with a link back to the app's own https callback (carrying the error and state), named by its host. */
function returnPage(message: string, back: URL): string {
  return errorPage(message, `<p><a href="${escHtml(back.toString())}" rel="noreferrer">Return to ${escHtml(back.host)}</a>, or close this tab.</p>`);
}

// ---------------------------------------------------------------------------------------------
// Protected handler: the MCP server. The library has already validated the bearer token and
// decrypted the grant props for us.
// ---------------------------------------------------------------------------------------------
const mcpApp = new Hono<{ Bindings: Env }>();
mcpApp.onError(onAppError);
mcpApp.use("/mcp", cors(MCP_CORS));
mcpApp.use("/mcp/*", cors(MCP_CORS));

async function handleMcp(c: any) {
  // Stateless mode: there is no standalone GET SSE stream and no session to
  // DELETE. The transport would answer a GET with a 200 SSE stream that the
  // finally block below closes before any event, so clients retry and fail
  // initialization; answer 405 as the Streamable HTTP spec requires.
  if (c.req.method !== "POST") {
    c.header("Allow", "POST, OPTIONS");
    return c.json({ error: "method_not_allowed", error_description: "Use POST for the MCP endpoint." }, 405);
  }
  const env = c.env as Env;
  const props = (c.executionCtx as any)?.props as GrantProps | undefined;
  if (!props?.apiKey || !props.userId) {
    return c.json({ error: "invalid_token", error_description: "This connection has no OpenAlex account attached. Reconnect and log in." }, 401);
  }
  // A 401 from OpenAlex or users-api: the user rotated (or deleted) the key this grant holds. Revoke this grant only, so
  // this client re-authenticates; the user's other grants (other clients, other keys) revoke themselves on their own 401.
  const grantId = grantIdOf(c.req.header("Authorization"), props.userId);
  const revokeThisGrant = () => {
    if (!grantId) return;
    c.executionCtx?.waitUntil?.(env.OAUTH_PROVIDER.revokeGrant(grantId, props.userId).catch((e: any) => {
      console.error("revoke failed", e?.message);
      reportError(e, { site: "revoke_grant" });
    }));
  };
  const client = new OpenAlexClient({
    apiKey: props.apiKey,
    baseUrl: env.OPENALEX_API_BASE,
    oqlStyle: env.OQL_STYLE,
    keyLabel: keyLabel(props),
    onUnauthorized: revokeThisGrant,
    rateRetries: USER_RATE_RETRIES,
    connectorToken: env.CONNECTOR_TOKEN,
  });
  // users-api authenticates the *user's* key only; org-key grants made before #1269 carry no personal key.
  const personalKey = props.personalApiKey ?? (props.keyKind === "personal" ? props.apiKey : undefined);
  const users = personalKey
    ? new UsersApiClient({
        apiKey: personalKey,
        baseUrl: env.USERS_API_BASE,
        onUnauthorized: revokeThisGrant,
      })
    : null;
  const server = createServer({
    client,
    users,
    account: {
      userId: props.userId,
      email: props.email,
      displayName: props.displayName,
      keyKind: props.keyKind,
      organizationName: props.organizationName,
      clientName: props.clientName,
      usersApiReady: Boolean(personalKey),
    },
    features: { findExperts: env.FIND_EXPERTS === "true", keywordSearch: env.KEYWORD_SEARCH === "true", alertTools: env.ALERT_TOOLS === "true" },
    sameWork: env.TYPESAFE_API_KEY ? jevJudge(env.TYPESAFE_API_KEY) : undefined,
    onToolCall: (info) => {
      try {
        env.ANALYTICS?.writeDataPoint({
          indexes: [info.tool],
          blobs: [info.tool, info.ok ? "ok" : "error", props.keyKind, env.ENVIRONMENT, props.userId],
          doubles: [info.ms, info.credits, info.status ?? 0],
        });
      } catch {
        /* metrics are best-effort */
      }
    },
  });
  // Stateless: no session IDs, every request is independent. Plain JSON responses keep
  // things simple for clients that don't need streaming.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(c.req.raw);
  } finally {
    c.executionCtx?.waitUntil?.(transport.close().then(() => server.close()).catch(() => {}));
  }
}

mcpApp.all("/mcp", handleMcp);
mcpApp.all("/mcp/*", handleMcp);
mcpApp.notFound((c) => c.json({ error: "Not found. The MCP endpoint is /mcp.", docs: DOCS_URL }, 404));

// ---------------------------------------------------------------------------------------------
// The OAuth provider. `resourceMetadata.resource` must be the exact public MCP URL, which differs
// between staging and production, so the provider is built per environment (once, then cached).
// ---------------------------------------------------------------------------------------------
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(env: Env): OAuthProvider<Env> {
  const resource = env.MCP_PUBLIC_URL;
  let p = providers.get(resource);
  if (p) return p;
  p = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: { fetch: (req, env, ctx) => mcpApp.fetch(req, env, ctx) },
    defaultHandler: { fetch: (req, env, ctx) => publicApp.fetch(req, env, ctx) },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    // Claude's directory prefers CIMD (client_id = the client's own HTTPS metadata URL) over DCR for
    // high-traffic servers, but Claude Code and older clients still use DCR: support both.
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: "/oauth/register",
    // Registration stays open (public clients like Claude Code need it), but only for redirect URIs the MCP spec
    // allows, with caps on list size and lengths (#2323).
    clientRegistrationCallback: ({ clientMetadata }) => {
      const problem = registrationProblem(clientMetadata);
      if (!problem) return undefined;
      // One line per refusal (to Better Stack), so a real app whose scheme isn't listed yet shows up (#2323).
      console.log(JSON.stringify({ event: "oauth_register_refused", code: problem.code, reason: problem.description,
        schemes: redirectSchemes(clientMetadata?.redirect_uris),
        client_name: typeof clientMetadata?.client_name === "string" ? clientMetadata.client_name.slice(0, 60) : null }));
      return { ...problem, status: 400 };
    },
    scopesSupported: [SCOPE],
    resourceMetadata: {
      resource,
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "OpenAlex MCP server",
    },
    accessTokenTTL: 3600,
    refreshTokenTTL: 60 * 60 * 24 * 90,
    clientRegistrationTTL: 60 * 60 * 24 * 90,
  });
  providers.set(resource, p);
  return p;
}

/**
 * Put a vendor CIMD client's metadata document in the library's cache before it looks (cimdLastGood.ts, #2681).
 * Returns, for a document fresh from the site, the step that keeps it as the last good copy: run it only once the
 * library has accepted the document. Never throws.
 */
async function seedCimd(env: Env, clientId: string | undefined): Promise<(() => Promise<void>) | undefined> {
  if (!isVendorCimdUrl(clientId)) return undefined;
  try {
    const { fresh } = await ensureCimdCached(clientId, { kv: env.OAUTH_KV, cache: await openCimdCache() });
    if (fresh !== undefined) return () => keepLastGood(env.OAUTH_KV, clientId, fresh, Date.now());
  } catch (e: any) {
    console.warn("cimd seed failed", e?.message ?? String(e));
  }
  return undefined;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return withErrorReporting({ env, waitUntil: (p) => ctx.waitUntil(p), request }, "fetch", async () => {
      // Before the library: a registration over the per-address limit never reaches KV (#2323 step 3).
      const limited = await registerRateLimited(request, env);
      if (limited) return limited;
      const named = cimdClientIdOf(request); // undefined, synchronously, for everything but vendor /authorize and /oauth/token
      const keep = named ? await seedCimd(env, await named.catch(() => undefined)) : undefined;
      const response = await providerFor(env).fetch(request, env, ctx);
      // A 2xx or 3xx here means the library resolved the client from the document we cached (/authorize sends the
      // browser on to consent; /oauth/token issued tokens).
      if (keep && response.status < 400) ctx.waitUntil(keep());
      return response;
    });
  },
  /** Nightly KV sweep for expired grants/tokens (cron trigger in wrangler.jsonc). */
  scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    const inv = { env, waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p) };
    ctx.waitUntil(providerFor(env).purgeExpiredData(env).catch((e: any) => {
      console.error("purge failed", e?.message);
      reportError(e, { site: "purge_expired", inv });
    }));
  },
};
