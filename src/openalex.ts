/**
 * Thin client for the OpenAlex REST API.
 * Docs: https://help.openalex.org/api/
 */

export const USER_AGENT = "openalex-mcp-server/0.1 (https://github.com/ourresearch/openalex-mcp-server; mailto:support@openalex.org)";

export interface OpenAlexClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** Where stored full text is served (oxjob #2540). Default https://content.openalex.org. */
  contentBaseUrl?: string;
  /** How to name the key in messages, e.g. "your personal OpenAlex key" or "the X organization key". */
  keyLabel?: string;
  /** Called once when OpenAlex rejects the key (401): the grant holding it is stale. Never called on a 403. */
  onUnauthorized?: () => void;
  timeoutMs?: number;
  /**
   * `oql_style` for the OQL routes (POST / and /query): "core" previews the API's new-form echo before its
   * default flips (oxjob #1555), for local runs and the smoke. Unset in production.
   */
  oqlStyle?: string;
  /** How many times a request refused by a per-second limit (PER_SECOND_REASONS) is sent again. Default 1. */
  rateRetries?: number;
  /**
   * Send each get() as POST /private-request with its path and query in the body, so text we mustn't keep stays out of
   * request logs, which record URLs (oxjob #3401). The API proxy takes it only from accounts it lists. Default false.
   */
  privateRequests?: boolean;
  /**
   * The secret that tells the API proxy a call is the connector's, so it waits its turn at the per-second limits instead
   * of getting a 429 (oxjob #4119). Sent only to baseUrl. Unset = no header.
   */
  connectorToken?: string;
}

export interface Budget {
  remaining?: number;
  limit?: number;
  resetSeconds?: number;
}

export interface ListResponse<T = any> {
  meta: {
    count: number;
    page?: number;
    per_page?: number;
    groups_count?: number | null;
    cost_usd?: number;
  };
  results: T[];
  group_by?: Array<{ key: string; key_display_name: string; count: number }>;
}

export class OpenAlexError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterSeconds?: number,
    /** Worth one automatic retry. */
    public readonly transient = false,
    /** The API's JSON error body, when it sent one. */
    public readonly body?: any
  ) {
    super(message);
    this.name = "OpenAlexError";
  }
}

/**
 * The API's own names for its per-second limits. Only these get `rateRetries`: a second later the same request is
 * welcome. Limits that ration on purpose (a new account's pace, semantic search under heavy load) keep the one retry,
 * or none when they ask for a longer wait (oxjob #1686).
 */
const PER_SECOND_REASONS = new Set(["requests_per_second", "semantic_search", "broad_boolean_query", "wide_or_filter"]);

export type Params = Record<string, string | number | boolean | undefined | null>;

/**
 * The URL parameter that brings pulled works back (oxjob #2264). The API's default view leaves out works their
 * publisher, host or authors retracted, withdrew or removed (is_pulled) from every works list, search, count,
 * group_by and OQL run; `include_pulled=true` includes them. Sent only as true, never as false: an explicit false
 * would override the API reading a user's own is_retracted / is_pulled filter as a request for them.
 */
export function pulledParams(include: boolean | undefined): Params {
  return include ? { include_pulled: "true" } : {};
}

export class OpenAlexClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly contentBaseUrl: string;
  readonly keyLabel: string;
  private readonly onUnauthorized?: () => void;
  private unauthorizedFired = false;
  private readonly timeoutMs: number;
  private readonly oqlStyle?: string;
  private readonly rateRetries: number;
  private readonly privateRequests: boolean;
  private readonly connectorToken?: string;
  /** Credits spent through this client instance (sum of X-RateLimit-Credits-Used). */
  creditsUsed = 0;
  /** Last seen daily budget headers (X-RateLimit-Remaining/Limit/Reset). */
  lastBudget: Budget = {};

  constructor(opts: OpenAlexClientOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.openalex.org").replace(/\/+$/, "");
    this.contentBaseUrl = (opts.contentBaseUrl ?? "https://content.openalex.org").replace(/\/+$/, "");
    this.keyLabel = opts.keyLabel ?? "your OpenAlex key";
    this.onUnauthorized = opts.onUnauthorized;
    this.timeoutMs = opts.timeoutMs ?? 25_000;
    this.oqlStyle = opts.oqlStyle || undefined;
    this.rateRetries = opts.rateRetries ?? 1;
    this.privateRequests = opts.privateRequests ?? false;
    this.connectorToken = opts.connectorToken || undefined;
  }

  /**
   * One line about the daily budget, or null when there is plenty left. Appended to tool
   * results so the model can warn the user before the key runs dry (oxjob #1266).
   */
  budgetNote(): string | null {
    return budgetNote(this.lastBudget, this.keyLabel);
  }

  buildUrl(path: string, params: Params = {}): string {
    const url = new URL(this.baseUrl + (path.startsWith("/") ? path : "/" + path));
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === "") continue;
      url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  /**
   * GET, sent again on transient failures (query timeout, a per-second limit, 5xx): see retrying(). `once`: never sent
   * again, for a call the answer can do without.
   */
  async get<T = any>(path: string, params: Params = {}, opts: { once?: boolean } = {}): Promise<T> {
    if (opts.once && !this.privateRequests) return this.getOnce<T>(path, params);
    if (this.privateRequests) {
      const { pathname, search } = new URL(this.buildUrl(path, params));
      const body = JSON.stringify({ path: pathname + search });
      return this.retrying(() => this.request<T>(`${this.baseUrl}/private-request`, { method: "POST", body, contentType: "application/json" }));
    }
    return this.retrying(() => this.getOnce<T>(path, params));
  }

  /**
   * One retry for a transient failure, `rateRetries` for a per-second limit. With more than one, each wait has a random part:
   * requests refused together would otherwise come back together and be refused again (oxjob #3401).
   */
  private async retrying<T>(send: () => Promise<T>): Promise<T> {
    for (let tried = 0; ; tried++) {
      try {
        return await send();
      } catch (e) {
        if (!(e instanceof OpenAlexError && e.transient)) throw e;
        const tries = PER_SECOND_REASONS.has(e.body?.reason) ? this.rateRetries : 1;
        if (tried >= tries) throw e;
        // the random part goes on top of the wait asked for (3 s at most), so it still spreads requests told to wait 3 s
        const spread = tries > 1 ? Math.random() * Math.min(2000, 500 * (tried + 1)) : 200;
        await new Promise((r) => setTimeout(r, Math.min(3000, (e.retryAfterSeconds ?? 1) * 1000) + spread));
      }
    }
  }

  /**
   * POST an OQL/OQO query to the API root (no URL length limit). Same retry policy as get(). `query` rides in the
   * URL, where the executor reads it (e.g. pulledParams(true)).
   */
  async post<T = any>(body: Record<string, any>, query: Params = {}): Promise<T> {
    const url = this.buildUrl("/", { oql_style: this.oqlStyle, ...query });
    const init = { method: "POST" as const, body: JSON.stringify(body), contentType: "application/json" };
    return this.retrying(() => this.request<T>(url, init));
  }

  /**
   * The free OQL check (GET /query/oql/<q>, #1533): parse, canonical text, validation, and for queries the
   * new executor runs, a `check` block with limits, time estimate and price. A refused query comes back as
   * HTTP 400 with the same body, so it is returned here rather than thrown. `style` asks for the echo in one form
   * (`pipeline` = today's step form, which the tools' string handling reads; #1555). `query` adds URL parameters
   * (e.g. pulledParams(true), to check the query as it will run).
   */
  async checkOql<T = any>(oql: string, style?: string, query: Params = {}): Promise<T> {
    try {
      return await this.getOnce<T>("/query/oql/" + encodeURIComponent(oql), { oql_style: style ?? this.oqlStyle, ...query });
    } catch (e) {
      if (e instanceof OpenAlexError && e.status === 400 && e.body && typeof e.body === "object") return e.body as T;
      throw e;
    }
  }

  /**
   * OpenAlex's stored full text of a work as GROBID TEI (content.openalex.org, 100 credits; oxjob #2540), or null when
   * it has none. Credits count toward the tool call like any API call; read at most maxBytes.
   */
  async getStoredTei(workId: string, maxBytes = 1_500_000): Promise<string | null> {
    let res: Response;
    try {
      res = await fetch(`${this.contentBaseUrl}/works/${encodeURIComponent(workId)}.grobid-xml`, {
        headers: { Authorization: `Bearer ${this.apiKey}`, "User-Agent": USER_AGENT, Accept: "application/xml" },
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 15_000)),
      });
    } catch {
      return null;
    }
    this.noteHeaders(res);
    // Any refusal (no stored text, an empty budget) just means this source has nothing; the caller tries the next.
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return readCapped(res, maxBytes);
  }

  /** Credits spent and the daily budget, from any OpenAlex response's headers. */
  private noteHeaders(res: Response) {
    const used = Number(res.headers.get("x-ratelimit-credits-used") ?? 0);
    if (Number.isFinite(used)) this.creditsUsed += used;
    const remaining = res.headers.get("x-ratelimit-remaining");
    const limit = res.headers.get("x-ratelimit-limit");
    const reset = res.headers.get("x-ratelimit-reset");
    this.lastBudget = {
      remaining: remaining ? Number(remaining) : undefined,
      limit: limit ? Number(limit) : undefined,
      resetSeconds: reset ? Number(reset) : undefined,
    };
  }

  private async getOnce<T = any>(path: string, params: Params = {}): Promise<T> {
    return this.request<T>(this.buildUrl(path, params), { method: "GET" });
  }

  private async request<T = any>(url: string, init: { method: "GET" | "POST"; body?: string; contentType?: string }): Promise<T> {
    let res: Response;
    try {
      // fetch follows redirects (the default): the API answers a works filter naming is_retracted / is_pulled with a
      // 302 to the same URL plus include_pulled=true (oxjob #2264), and that must land, so never set redirect: "manual".
      res = await fetch(url, {
        method: init.method,
        body: init.body,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "User-Agent": USER_AGENT,
          Accept: "application/json",
          ...(init.contentType ? { "Content-Type": init.contentType } : {}),
          ...(this.connectorToken ? { "X-OpenAlex-Connector-Token": this.connectorToken } : {}),
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e: any) {
      const why = e?.name === "TimeoutError" ? "timed out" : `failed (${e?.message ?? e})`;
      throw new OpenAlexError(`Request to OpenAlex ${why}. Try a narrower query or retry in a moment.`, 0);
    }

    this.noteHeaders(res);

    if (res.ok) {
      return (await res.json()) as T;
    }

    let body: any = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON error body */
    }
    const apiMessage: string | undefined = body?.message ?? body?.error;

    if (res.status === 404) {
      throw new OpenAlexError(apiMessage ?? "Not found in OpenAlex. Check the ID or DOI.", 404);
    }
    if (res.status === 429) {
      const retry = Number(res.headers.get("retry-after") ?? body?.retryAfter ?? this.lastBudget.resetSeconds ?? 0);
      if (retry > 0 && retry <= 3) {
        throw new OpenAlexError(apiMessage ?? "OpenAlex rate limit hit; retry shortly.", 429, retry, true, body);
      }
      // Only `daily_budget` means the day's budget is gone. A new account's pace and semantic search under heavy load ask
      // for a longer wait with plenty of budget left, so say what the API said. (No reason and a long wait: a day's budget.)
      if (apiMessage && (body?.reason ? body.reason !== "daily_budget" : retry > 0 && retry <= 600)) {
        throw new OpenAlexError(apiMessage + keywordHint(url, apiMessage), 429, retry || undefined, false, body);
      }
      const who = `${capitalize(this.keyLabel)} has used up its daily OpenAlex budget`;
      const when = resetPhrase(retry > 0 ? retry : this.lastBudget.resetSeconds);
      const fix = " Single-record lookups (get_work, get_entity) are free and still work. For more: add prepaid usage or a plan at https://openalex.org/pricing (takes effect immediately, no reconnect needed), or wait for the reset.";
      throw new OpenAlexError(`${who}.${when}${fix}`, 429, retry || undefined);
    }
    if (res.status === 400) {
      const v = body?.validation;
      if (v && Array.isArray(v.errors) && v.errors.length) {
        const lines = v.errors.map((e: any) => {
          const where = typeof e.position === "number" ? ` (at character ${e.position})` : "";
          return `${e.message}${where}`;
        });
        throw new OpenAlexError(`Query is not valid OQL${lines.length > 1 ? ":" : ":"} ${lines.join(" | ")}`, 400, undefined, false, body);
      }
      // The pipeline engine refuses with {error, message, fix} (too many groups, too slow; #1530).
      const fix = typeof body?.fix === "string" && body.fix ? ` Fix: ${body.fix}` : "";
      throw new OpenAlexError(`OpenAlex rejected the query: ${trimFieldList(apiMessage ?? "bad request")}${fix}`, 400, undefined, false, body);
    }
    if (res.status === 401) {
      // Only a 401 says the key itself was refused (rotated or deleted). A 403 refuses one request for a key that still
      // works (a plan gate, a key not yet activated, the enforcement list), so it must never drop the grant (#1762).
      if (!this.unauthorizedFired) {
        this.unauthorizedFired = true;
        try { this.onUnauthorized?.(); } catch { /* best effort */ }
      }
      throw new OpenAlexError(
        `OpenAlex rejected ${this.keyLabel} (it was probably rotated at https://openalex.org/settings/api). Reconnect the OpenAlex connector to log in again.`,
        res.status
      );
    }
    if (res.status === 403) {
      throw new OpenAlexError(`OpenAlex refused this request for ${this.keyLabel} (HTTP 403)${apiMessage ? `: ${apiMessage}` : "."}`, 403, undefined, false, body);
    }
    if (res.status === 504 && body?.reason === "api_slow") {
      // The proxy's 504 for a request narrowing can't help (a record lookup, semantic search): OpenAlex was slow (#2003).
      throw new OpenAlexError(
        `OpenAlex was slow to answer and stopped waiting${apiMessage ? `: ${apiMessage}` : "."} Retry in a minute.`,
        504, 60, true
      );
    }
    if (res.status === 504 || body?.reason === "query_timeout") {
      throw new OpenAlexError(
        "The query took too long and OpenAlex stopped it. Narrow it: fewer OR terms, add a year or type filter, or use keyword mode instead of semantic.",
        504, 1, true
      );
    }
    if (res.status === 503 && apiMessage && keywordHint(url, apiMessage)) {
      // Semantic search is paused, for a minute or more: another try now would only be refused again.
      throw new OpenAlexError(apiMessage + keywordHint(url, apiMessage), 503, Number(res.headers.get("retry-after")) || undefined, false, body);
    }
    throw new OpenAlexError(`OpenAlex returned HTTP ${res.status}${apiMessage ? `: ${apiMessage}` : ""}. Retry in a moment.`, res.status, undefined, res.status >= 500);
  }
}

/** The way on when the API rations or pauses semantic search under heavy load: keyword search is never rationed for a key. */
function keywordHint(url: string, apiMessage: string): string {
  return url.includes("search.semantic=") && /^Semantic search is under heavy load/.test(apiMessage)
    ? " Keyword search is not affected: for results now, run this search again as a keyword search (2-5 key terms work best)."
    : "";
}

/** Read at most maxBytes of a body as UTF-8 text, cancelling the rest (oxjob #2540: stored and fetched review text). */
export async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - size;
    chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
    size += Math.min(value.byteLength, room);
    if (size >= maxBytes) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  return new TextDecoder("utf-8").decode(bytes);
}

/** OpenAlex 400s for bad filters list every valid field; keep the message readable. */
function trimFieldList(msg: string): string {
  const idx = msg.indexOf("Valid fields are");
  if (idx === -1 || msg.length < 600) return msg;
  return msg.slice(0, idx).trim() + " See https://help.openalex.org/api/filtering/ for valid filter fields.";
}

const capitalize = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

function resetPhrase(seconds: number | undefined): string {
  if (!seconds || seconds <= 0) return "";
  if (seconds < 3600) return ` It resets in about ${Math.max(1, Math.round(seconds / 60))} minutes.`;
  const hours = Math.ceil(seconds / 3600);
  return ` It resets in about ${hours} hour${hours === 1 ? "" : "s"}.`;
}

/** Warn when under 20% or under 2,000 credits; silent otherwise. Exported for tests. */
export function budgetNote(b: Budget, keyLabel: string): string | null {
  if (b.remaining === undefined || !Number.isFinite(b.remaining)) return null;
  const limit = b.limit && Number.isFinite(b.limit) ? b.limit : undefined;
  const low = b.remaining < 2000 || (limit !== undefined && limit > 0 && b.remaining / limit < 0.2);
  if (!low) return null;
  const left = limit !== undefined ? `${b.remaining.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} credits` : `${b.remaining.toLocaleString("en-US")} credits`;
  const dollars = ` (about $${(b.remaining / 10000).toFixed(2)})`;
  return `Budget: ${left}${dollars} left today on ${keyLabel}.${resetPhrase(b.resetSeconds)} More at https://openalex.org/pricing.`;
}
