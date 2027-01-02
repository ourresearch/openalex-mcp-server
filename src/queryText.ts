/**
 * openalex-query-writer (oxjob #1494): plain words to OQL, served as api.openalex.org/query/text. The Worker's entry
 * is src/queryWriter.ts (an entry module may export only handlers, so the logic and its constants live here).
 *
 * This Worker has no public route. The API proxy (openalex-api-proxy) lets a question in when the caller has any
 * budget left (one credit), calls this over a service binding, and charges the X-Credits-Cost this returns on an
 * answer: what the model and the confidence check cost us times PRICE_MULTIPLIER, in credits (10,000 = $1). Errors are free, as everywhere
 * in the API, and a question that costs more than the caller had left is absorbed (Jason, 2026-10-11). The searches
 * the agent runs go out on the caller's own key and are charged by the proxy like any other call.
 *
 *   GET  /query/text/<question>
 *   POST /query/text   {"text": "...", "current_query": "<OQL the page shows>", "history": [{"text": "...", "oql": "..."}],
 *                       "institution": {"id": "I...", "name": "..."}}   history: the chat's earlier turns, oldest first (last 6)
 *
 * 200: {text, route, oql, sort, note, confidence, count, preview, meta: {path, model, effort, turns, elapsed_ms, cost}}
 *   meta.fell_back_from: the model that was unavailable, when meta.model took over from it (#1660)
 *   route "title" / "search_string": a pasted title or a Boolean search string, answered with no model (frontDoor.ts);
 *     "title" also answers a citation's shorthand ("Tian 2023 (Food Chemistry)"), with meta.path "citation"
 *   route "id" / "name" / "keywords": an identifier, the full name of one institution, journal, funder or person, or
 *     plain keywords, answered with no model (plainInput.ts); never on a follow-up. Keywords that find almost nothing
 *     or look like a name go to the model; if it has no answer, they answer after all, free, with the model's error
 *     in meta.model_error (#1660)
 *   route "help_desk": a how-to with no subject, answered from help.openalex.org: {answer, link}, oql null (router.ts)
 *   route "query": the agent's query, plus left_out (a second question left out), out_of_reach and howto when they apply
 *   route "ask": no query; `note` asks the person something back ("whose works?"), free
 *   route "unavailable": no query; the model refused to serve where the request came from (modelRefusedHere), and
 *     `note` says the free routes still work, free
 * 422: no query found; 400: a bad request; 502: the model failed. The proxy charges none of these (errors are free).
 *
 * The front door (Jason, 2026-10-11): deterministic pass, then the router, then the help desk or the agent. The agent
 * is chat.ts's: Claude Opus 5.5 at xhigh effort with #1555's one-page guide, whose searches may use only the person's
 * own words (searchWords.ts). The confidence is Jev's probability that the result answers the question (its verifier
 * agreed with #1494's judge at AUROC 0.76-0.84).
 */
import Anthropic from "@anthropic-ai/sdk";
import { CHAT_EFFORT, CHAT_MODEL, publicPreview, runChat, runOql, type ChatEvent, type Institution, type MeLookup, type Preview, type Turn } from "./chat";
import { authorShort } from "./ids";
import { UsersApiClient } from "./users";
import { oqlIsNumbers, oqlThingFirst, splitOqlSteps } from "./oql";
import { frontDoor, keywordFallback, type FreeAnswer } from "./frontDoor";
import { HELP_EFFORT, HELP_MODEL, helpDesk, routeQuestion, type RouteResult } from "./router";
import { OpenAlexClient } from "./openalex";
import { JEV_URL, JEV_MODEL } from "./sameWork";
import { accountOf, coloOf, type Account } from "./proxyCaller";

export { accountOf, USER_ID_HEADER, ORG_ID_HEADER, type Account } from "./proxyCaller";

export interface QueryWriterEnv {
  ENVIRONMENT?: string;
  OPENALEX_API_BASE: string;
  /** `core` previews the API's new-form OQL echo before its default flips (#1555). */
  OQL_STYLE?: string;
  ANTHROPIC_API_KEY?: string;
  TYPESAFE_API_KEY?: string;
  /** The agent's effort (low | medium | high | xhigh); unset = CHAT_EFFORT. A wrangler var, so it changes without code. */
  CHAT_EFFORT?: string;
  /** The agent's model; unset = CHAT_MODEL (Opus 5.5). */
  CHAT_MODEL?: string;
  /** A follow-up (the page already shows a query): its own model and effort, for speed; unset = the agent's. */
  FOLLOWUP_MODEL?: string;
  FOLLOWUP_EFFORT?: string;
  /** The price as a multiple of our model cost; unset = PRICE_MULTIPLIER. A wrangler var, so it can come down without code. */
  PRICE_MULTIPLIER?: string;
  /**
   * "keywords": a one-word name that is also a search word ("Cell", "Nature") runs as keywords with a "did you mean"
   * note. Unset: the model reads it. Off until the rule is confirmed (#1660).
   */
  ONE_WORD_NAMES?: string;
  /** users-api, for the profile the caller claimed ("my papers"); unset = no lookup. */
  USERS_API_BASE?: string;
}

/**
 * A question about the asker's own works, in the questions this chat has had so far. Shortcut: English plus a few
 * phrasings in Portuguese, Spanish, French and German, the languages real questions came in (#1494 EXPLORE § 22);
 * a miss only means the agent answers without knowing who is asking, as before. Telling the agent on every question
 * would catch every phrasing, but needs an eval first: the line could pull an author filter into unrelated questions.
 */
const OWN_WORKS = new RegExp([
  String.raw`\bmy\s+(own\s+)?(works?|papers?|publications?|articles?|outputs?|citations?|h-?index|profile|co-?authors?|collaborators?|books?|preprints?|datasets?|orcid|author\s+(id|profile))\b`,
  String.raw`\bI\s+(have\s+)?(published|wrote|written|authored|co-?authored)\b`,
  String.raw`\b(by|cited?|cites|citing)\s+me\b`,
  String.raw`\b(meus|minhas|mis|mes|meine)\s+(artigos|trabalhos|publicações|publicacoes|artículos|publicaciones|trabajos|articles|publications|travaux|artikel|publikationen|veröffentlichungen|arbeiten)\b`,
].join("|"), "iu");

export function asksAboutOwnWorks(parsed: Pick<QueryTextRequest, "text" | "history">): boolean {
  return [parsed.text, ...parsed.history.map((h) => h.text)].some((t) => OWN_WORKS.test(t));
}

/** How long the agent may wait on the profile lookup; past it, it answers without knowing who is asking. */
export const ME_LOOKUP_MS = 2000;

/**
 * The author profile the caller claimed: null when the account has none, undefined when it can't be told (an org key,
 * users-api slow or down). Never throws. Two quick reads on the caller's key: users-api's /users/me, then the name.
 */
export async function claimedAuthor(
  key: string, usersApiBase: string | undefined, openalex: { get(path: string, params?: any): Promise<any> }, fetchImpl?: typeof fetch,
): Promise<MeLookup> {
  if (!usersApiBase) return undefined;
  const lookup = async (): Promise<MeLookup> => {
    const me = await new UsersApiClient({ apiKey: key, baseUrl: usersApiBase, timeoutMs: ME_LOOKUP_MS, fetchImpl }).me();
    const id = authorShort(me.author_id);
    if (!id) return null;
    const author = await openalex.get(`/authors/${id}`, { select: "id,display_name" });
    return { id, name: String(author?.display_name || id).replace(/[[\]()]/g, "") };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), ME_LOOKUP_MS); });
  try {
    return await Promise.race([lookup(), late]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Jason, 2026-10-20: charge on the expensive side while it's new, and bring it down later. */
export const PRICE_MULTIPLIER = 3;

export const MAX_TEXT_CHARS = 2000;
/** The page's query: the OQL cap the MCP tools use. It goes into every model turn, so it is capped like the question. */
export const MAX_QUERY_CHARS = 20000;
/** The person's institution, which goes into the agent's system prompt. */
export const MAX_INSTITUTION_ID_CHARS = 100;
export const MAX_INSTITUTION_NAME_CHARS = 300;
export const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1e6;

const VERIFY_INSTRUCTIONS =
  "The assistant's query result answers the question as the person meant it: right set of works or things, right measure, nothing central missing or wrongly restricted.";

export interface QueryTextRequest { text: string; currentQuery: string | null; institution: Institution | null; history: Turn[] }

/** Earlier turns kept as context: the page sends its last 6 (#1744); longer threads keep their newest. */
export const MAX_HISTORY = 6;

/** The page's chat history, `[{text, oql}]` oldest first; anything malformed is dropped, never an error. */
export function parseHistory(raw: unknown): Turn[] {
  if (!Array.isArray(raw)) return [];
  const turns = raw.flatMap((h: any) => {
    const text = typeof h?.text === "string" ? h.text.trim().slice(0, MAX_TEXT_CHARS) : "";
    if (!text) return [];
    const oql = typeof h?.oql === "string" && h.oql.trim() ? h.oql.trim().slice(0, 4000) : null;
    return [{ text, oql }];
  });
  return turns.slice(-MAX_HISTORY);
}

/** Read a /query/text request, or say why it won't do (status 400/404/405). */
export async function parseRequest(req: Request): Promise<QueryTextRequest | { status: number; error: string }> {
  const url = new URL(req.url);
  const m = url.pathname.match(/^\/query\/text(?:\/(.*))?$/i);
  if (!m) return { status: 404, error: "Not found. Use /query/text." };
  let text = "";
  let currentQuery: string | null = null;
  let institution: Institution | null = null;
  let history: Turn[] = [];
  if (req.method === "GET") {
    try {
      text = m[1] ? decodeURIComponent(m[1]) : (url.searchParams.get("text") ?? "");
    } catch {
      return { status: 400, error: "The question in the URL isn't valid percent-encoding." };
    }
    currentQuery = url.searchParams.get("current_query");
  } else if (req.method === "POST") {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return { status: 400, error: "The body must be JSON: {\"text\": \"your question\"}." };
    }
    text = typeof body?.text === "string" ? body.text : "";
    currentQuery = typeof body?.current_query === "string" && body.current_query.trim() ? body.current_query : null;
    if (body?.institution && typeof body.institution.id === "string") {
      institution = { id: body.institution.id, name: String(body.institution.name ?? body.institution.id) };
    }
    history = parseHistory(body?.history);
  } else {
    return { status: 405, error: "Use GET /query/text/<question> or POST /query/text." };
  }
  text = text.trim();
  if (!text) return { status: 400, error: "Say what you're looking for: GET /query/text/<question> or POST {\"text\": \"...\"}." };
  if (text.length > MAX_TEXT_CHARS) return { status: 400, error: `The question is too long (${text.length} characters; ${MAX_TEXT_CHARS} at most).` };
  // Refused before any model call, so a caller can't set the input size of the model runs we pay for (#1762).
  if (currentQuery && currentQuery.length > MAX_QUERY_CHARS) {
    return { status: 400, error: `current_query is too long (${currentQuery.length} characters; ${MAX_QUERY_CHARS} at most).` };
  }
  if (institution && (institution.id.length > MAX_INSTITUTION_ID_CHARS || institution.name.length > MAX_INSTITUTION_NAME_CHARS)) {
    return { status: 400, error: `institution is too long (id ${MAX_INSTITUTION_ID_CHARS} characters at most, name ${MAX_INSTITUTION_NAME_CHARS}).` };
  }
  return { text, currentQuery, institution, history };
}

/** The caller's OpenAlex key, as the proxy passed it on (Authorization header, or the api_key parameter). */
export function callerKey(req: Request): string | null {
  const auth = req.headers.get("Authorization") ?? "";
  const bearer = auth.replace(/^Bearer\s+/i, "").trim();
  if (bearer && bearer !== auth) return bearer;
  return new URL(req.url).searchParams.get("api_key");
}

/** Jev's probability that the result answers the question; null when Jev is unavailable. Never throws. */
export async function confidence(
  apiKey: string | undefined, question: string, answer: { oql: string; sort: string | null; note: string; preview: Preview },
  fetchImpl: typeof fetch = fetch,
): Promise<{ p: number | null; costUsd: number }> {
  if (!apiKey) return { p: null, costUsd: 0 };
  const { top_groups, top_rows, summary_all, count } = answer.preview;
  const state = {
    question, assistant_query: answer.oql, sort: answer.sort, assistant_note: answer.note,
    result_preview: { count, top_groups, top_rows, summary_all },
  };
  try {
    const res = await fetchImpl(JEV_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: JEV_MODEL, state, questions: { answers: { type: "noul", instructions: VERIFY_INSTRUCTIONS } } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { p: null, costUsd: 0 };
    const d: any = await res.json();
    const p = d?.answers?.answers?.noul;
    const tokens = Number(d?.usage?.input_tokens ?? 0);
    return { p: typeof p === "number" ? Math.round(p * 1000) / 1000 : null, costUsd: tokens * JEV_USD_PER_INPUT_TOKEN };
  } catch {
    return { p: null, costUsd: 0 };
  }
}

/** Credits for a cost in dollars, rounded up (10,000 credits = $1). */
export const creditsFor = (usd: number) => Math.max(0, Math.ceil(usd * 10000));

/** A response's meta.cost: the price, in credits and dollars (our model cost times the multiplier; the cost itself isn't shown). */
const costOf = (usd: number, multiplier: number) => {
  const credits = creditsFor(usd * multiplier);
  return { credits, usd: credits / 10000 };
};

/** The price multiple for this Worker: its PRICE_MULTIPLIER var when it's a number >= 1, else the default. */
export function multiplierOf(env: QueryWriterEnv): number {
  const m = Number(env.PRICE_MULTIPLIER);
  return Number.isFinite(m) && m >= 1 ? m : PRICE_MULTIPLIER;
}

/** What each reply said, so the outcome line reads it without parsing the response back. */
const sent = new WeakMap<Response, Record<string, any>>();

function reply(status: number, body: Record<string, any>, credits: number): Response {
  const res = new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Credits-Cost": String(credits) },
  });
  sent.set(res, body);
  return res;
}

interface AgentRun {
  answer: Extract<ChatEvent, { type: "answer" }> | null;
  /** no query: what the agent asks the person back */
  ask: string | null;
  error: string | null;
  /** the failed model call's HTTP status and API error type, when that is what stopped it */
  errorStatus?: number;
  errorType?: string;
  turns: number;
  wordRetries: number;
  /** what the agent did on the way (look up a name, try a query), for the page and for debugging slow answers */
  steps: Array<{ tool: string; detail: string; ms: number }>;
  costUsd: number;
  /** what the run ended on, and the unavailable model it took over from, if any */
  model: string;
  effort: string;
  fellBackFrom?: string;
}

/** The OQL agent on one question, its events collected. */
async function runAgent(deps: Parameters<typeof runChat>[0] & { model: string; effort: string }, parsed: QueryTextRequest,
  started: number, me?: MeLookup): Promise<AgentRun> {
  const run: AgentRun = { answer: null, ask: null, error: null, turns: 0, wordRetries: 0, steps: [], costUsd: 0, model: deps.model, effort: deps.effort };
  const out = await runChat(deps, {
    messages: [{ role: "user", content: parsed.text }],
    currentQuery: parsed.currentQuery,
    history: parsed.history,
    institution: parsed.institution,
    me,
  }, (e) => {
    if (e.type === "step") run.steps.push({ tool: e.tool, detail: e.detail, ms: Date.now() - started });
    else if (e.type === "answer") run.answer = e;
    else if (e.type === "ask") run.ask = e.question;
    else if (e.type === "error" && !run.error) ({ message: run.error, status: run.errorStatus, errorType: run.errorType } = e);
    else if (e.type === "done") ({ turns: run.turns, word_retries: run.wordRetries } = e);
  });
  ({ cost_usd: run.costUsd, model: run.model, effort: run.effort, fell_back_from: run.fellBackFrom } = out);
  return run;
}

type Deps = { anthropic?: any; openalex?: any; fetchImpl?: typeof fetch; guide?: string; route?: (text: string, currentQuery: string | null) => Promise<RouteResult> };

/**
 * One question to one answer. Exported for tests; the deps default to the real clients. `log`, when given (the Worker
 * passes console.log, whose lines go to Better Stack), gets one outcome line per request, a thrown one included.
 */
export async function handle(req: Request, env: QueryWriterEnv, deps: Deps = {}, log?: (line: string) => void): Promise<Response> {
  const started = Date.now();
  const parsed = await parseRequest(req);
  const asked = "error" in parsed ? null : parsed;
  let res: Response | undefined;
  try {
    res = "error" in parsed ? reply(parsed.status, { error: parsed.error }, 0) : await answer(req, parsed, env, deps, started);
    return res;
  } finally {
    try {
      log?.(JSON.stringify(outcomeLine(res?.status ?? 500, (res && sent.get(res)) ?? {}, asked, Date.now() - started, accountOf(req), coloOf(req))));
    } catch { /* the line never breaks a reply */ }
  }
}

/**
 * The model refused the call because of where it came from, not what it asked: Anthropic answers 403 "forbidden"
 * ("Request not allowed") to a call from a region it doesn't serve, and a Worker runs, and calls out, in the Cloudflare
 * data center nearest the person (#1494: one account, 23 and 27 Nov 2026; replays from the US answered). We don't
 * route around it (Anthropic's Supported Regions Policy covers the people a product serves): the person gets a reply
 * saying so, and the free routes (an id, a link, a title, a name, keywords) still answer them. Another 403 (a key
 * without access, type "permission_error") stays a 502.
 */
function modelRefusedHere(run: Pick<AgentRun, "errorStatus" | "errorType">): boolean {
  return run.errorStatus === 403 && run.errorType === "forbidden";
}
export const REFUSED_HERE_NOTE = "Questions in plain words aren't available in your region, so I can't answer this one. "
  + "A paper's title, DOI or link, a name, or plain search words still work here.";

/** The kind of answer a query gives: one number, a table of groups, a list of things, or the general form (oql.ts). */
export function shapeOf(oql: string | null | undefined): "number" | "table" | "list" | "general" | null {
  const q = oql?.trim();
  if (!q) return null;
  if (splitOqlSteps(q).length > 1) return "general";
  if (oqlThingFirst(q)) return "table";
  if (oqlIsNumbers(q)) return /\sby\s/i.test(q) ? "table" : "number";
  return "list";
}

const num = (v: unknown) => (typeof v === "number" ? v : null);

/** The longest query a line carries; longer ones are cut (a question is already capped at MAX_TEXT_CHARS). */
export const MAX_LOGGED_QUERY_CHARS = 4000;

/**
 * How a request fared, and what was asked: the question, the page's query on a follow-up, the query the answer set and
 * the account's ids, kept like the search terms in the API's request logs (30 days in Better Stack). Never the key, the
 * institution or the answer's rows. The weekly health numbers for /query/text (answered, empty results, help desk,
 * follow-ups, time, price) and the weekly read of what people ask come from these lines (#1494).
 */
export function outcomeLine(
  status: number, body: Record<string, any>, asked: QueryTextRequest | null, ms: number,
  account: Account = { userId: null, orgId: null }, colo: string | null = null,
): Record<string, unknown> {
  const meta = body.meta ?? {};
  const steps: Array<{ tool: string }> = meta.steps ?? [];
  const cut = (q: unknown, max = MAX_LOGGED_QUERY_CHARS) => (typeof q === "string" && q ? q.slice(0, max) : null);
  return {
    // v 4 (1 Dec 2026): colo, and route "unavailable" with the model's refusal in error; v 5 (10 Dec 2026): path, how
    // the answer was made (model, help_desk, or a front-door route: "citation" answers under the route "title")
    event: "query_text", v: 5, status, route: body.route ?? null, path: meta.path ?? null, ms, colo,
    error: cut(body.error ?? meta.model_error, 300), me: meta.me ?? null,
    user_id: account.userId, org_id: account.orgId,
    text: asked?.text ?? null, current_query: cut(asked?.currentQuery), oql: cut(body.oql), sort: body.sort ?? null,
    follow_up: !!asked?.currentQuery, history: asked?.history.length ?? 0, institution: !!asked?.institution,
    words: asked?.text.match(/\S+/g)?.length ?? null,
    credits: meta.cost?.credits ?? 0, model: meta.model ?? null, fell_back_from: meta.fell_back_from ?? null,
    effort: meta.effort ?? null, turns: meta.turns ?? null,
    lookups: steps.filter((s) => s.tool === "find_entity").length, tries: steps.filter((s) => s.tool === "run_oql").length,
    word_retries: meta.word_retries ?? 0, new_words: meta.new_words?.length ?? 0,
    count: num(body.count), confidence: num(body.confidence), shape: shapeOf(body.oql),
    left_out: !!body.left_out, out_of_reach: !!body.out_of_reach, howto: !!body.howto,
  };
}

/** Model outcomes that fall back to a keyword search on a fresh question (chat.ts's error texts); never a failed call. */
const NO_QUERY_FALLBACK = /^The model declined this request|^The assistant stopped without a query|^The assistant ran out of steps without a query/;

/**
 * The front door sends about eight lookups at once, on the caller's own key, beside whatever their page is loading. One
 * refused by the per-second limit and not sent again made a free search ("microplastics") a paid question to the model
 * (#1660). Only the front door's calls get this many: the agent's come a few at a time and keep the one retry.
 */
const FRONT_DOOR_RATE_RETRIES = 3;

async function answer(req: Request, parsed: QueryTextRequest, env: QueryWriterEnv, deps: Deps, started: number): Promise<Response> {
  const key = callerKey(req);
  if (!key) return reply(401, { error: "Send your OpenAlex API key as \"Authorization: Bearer YOUR_KEY\"." }, 0);
  if (!env.ANTHROPIC_API_KEY && !deps.anthropic) return reply(503, { error: "The query writer isn't configured." }, 0);

  const anthropic = deps.anthropic ?? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const client = (rateRetries?: number) => deps.openalex
    ?? new OpenAlexClient({ apiKey: key, baseUrl: env.OPENALEX_API_BASE, oqlStyle: env.OQL_STYLE, keyLabel: "your OpenAlex key", rateRetries });
  const openalex = client();
  const doorApi = client(FRONT_DOOR_RATE_RETRIES);

  // Before any model (frontDoor.ts): an identifier, the full name of an institution, journal, funder or person, a
  // pasted title a lookup confirms, a Boolean search string, or plain keywords. No model, so no model cost; the
  // searches themselves are charged by the proxy like any call. A follow-up gets only the title and Boolean checks.
  // "my papers": who is asking, looked up beside the front door (the agent waits for whatever is left of it)
  const mePending = asksAboutOwnWorks(parsed) ? claimedAuthor(key, env.USERS_API_BASE, openalex, deps.fetchImpl) : Promise.resolve(undefined);
  const door = await frontDoor(parsed.text, (q) => runOql(doorApi, q), {
    oa: doorApi, followUp: !!parsed.currentQuery, oneWordNames: env.ONE_WORD_NAMES === "keywords",
  });
  const free = (a: FreeAnswer<Preview>, meta: Record<string, unknown>) => reply(200, {
    // a citation's shorthand answers under the route "title", which clients already show as a query
    text: parsed.text, route: a.path === "citation" ? "title" : a.path, oql: a.oql, sort: null, note: a.note, confidence: null, count: a.preview.count ?? null,
    preview: publicPreview(a.preview),
    meta: { ...meta, path: a.path, cost: { credits: 0, usd: 0 } },
  }, 0);
  if (door.path !== "model") return free(door, { model: null, effort: null, turns: 0, elapsed_ms: Date.now() - started });

  // The router (a how-to with no subject goes to the help desk: an answer from help.openalex.org with a link, no
  // query) runs beside the agent rather than before it: nearly every message is a data question, so the agent's first
  // turn doesn't wait the router's ~1 s. A help-desk route stops the agent; a help desk that fails runs it again.
  // A follow-up edits the page's query, a smaller task than a fresh question: it may run on a faster model (#1494 evals).
  const followUp = !!parsed.currentQuery;
  const forFirst = { model: env.CHAT_MODEL || CHAT_MODEL, effort: env.CHAT_EFFORT || CHAT_EFFORT };
  const forFollowUp = { model: env.FOLLOWUP_MODEL || forFirst.model, effort: env.FOLLOWUP_EFFORT || forFirst.effort };
  const [own, other] = followUp ? [forFollowUp, forFirst] : [forFirst, forFollowUp];
  // each stands in for the other: a 429 on Haiku failed whole questions while Opus was free (#1660)
  // A follow-up moves up at once; a first question moves down only once the SDK's retries have failed too.
  const fallback = other.model === own.model ? undefined : { ...other, atOnce: followUp };
  const multiplier = multiplierOf(env);
  const routing = deps.route ? deps.route(parsed.text, parsed.currentQuery) : routeQuestion(anthropic, parsed.text, parsed.currentQuery);
  const me = await mePending;   // the router never needs it
  const agent = (signal?: AbortSignal, from = { ...own, fallback }) =>
    runAgent({ anthropic, openalex, guide: deps.guide, ...from, signal }, parsed, started, me);
  const stop = new AbortController();
  const first = agent(stop.signal);
  const routed = await routing;
  let preUsd = routed.costUsd;
  let run: AgentRun;
  if (routed.route === "help_desk") {
    stop.abort();
    const stopped = await first;
    preUsd += stopped.costUsd;   // what the stopped agent spent before it stopped
    const help = await helpDesk(anthropic, parsed.text, deps.fetchImpl ?? fetch);
    preUsd += help.costUsd;
    if (help.text) {
      const cost = costOf(preUsd, multiplier);
      return reply(200, {
        text: parsed.text, route: "help_desk", answer: help.text, link: help.link || null, oql: null, sort: null, note: null,
        confidence: null, count: null, preview: null,
        meta: { path: "help_desk", model: HELP_MODEL, effort: HELP_EFFORT, turns: help.turns, elapsed_ms: Date.now() - started, cost },
      }, cost.credits);
    }
    // already moved off an unavailable model: stay there, one switch a question (#1660)
    run = stopped.fellBackFrom ? await agent(undefined, { ...other, fallback: undefined }) : await agent();
    run.fellBackFrom ??= stopped.fellBackFrom;
  } else {
    run = await first;
  }
  const { answer, ask, error, turns, wordRetries, steps, model, effort, fellBackFrom } = run;

  const conf = answer
    ? await confidence(env.TYPESAFE_API_KEY, parsed.text, answer, deps.fetchImpl ?? fetch)
    : { p: null, costUsd: 0 };
  const cost = costOf(preUsd + run.costUsd + conf.costUsd, multiplier);
  const meta = {
    path: "model", tried: routed.route === "help_desk" ? [...door.tried, "help_desk"] : door.tried,
    model, effort, fell_back_from: fellBackFrom, turns, elapsed_ms: Date.now() - started, cost,
    // the no-new-words check: submits refused for new search words, and any left when the turns ran out
    word_retries: wordRetries, new_words: answer?.new_words ?? [], steps,
    // asked about their own works: the claimed profile was found ("profile"), the account has none ("none")
    me: me === undefined ? undefined : me ? "profile" : "none",
  };
  // the model has no answer (refused here, a failed call, no query): the front door's weak answer beats an error (#1660)
  if (!answer && !ask && door.weak) return free(door.weak, { ...meta, model_error: error });
  const refused = !answer && !ask && modelRefusedHere(run);
  if (!answer && (ask || refused)) {
    // a question back (whose works?), or the model refused for the caller's region: a reply on the page, and free,
    // like an error
    return reply(200, {
      text: parsed.text, route: ask ? "ask" : "unavailable", oql: null, sort: null, note: ask ?? REFUSED_HERE_NOTE,
      confidence: null, count: null, preview: null,
      meta: { ...meta, model_error: refused ? error : undefined, cost: { credits: 0, usd: 0 } },
    }, 0);
  }
  if (!answer && !followUp && NO_QUERY_FALLBACK.test(error ?? "")) {
    // the model declined or wrote no query: the person's words as a keyword search, free, rather than a red error
    const kw = await keywordFallback(doorApi, parsed.text);
    if (kw) {
      return reply(200, {
        text: parsed.text, route: "keywords", oql: kw.oql, sort: null,
        note: "We couldn't write a query for this, so these are the works with your words in the title, abstract or keywords.",
        confidence: null, count: kw.preview.count ?? null, preview: publicPreview(kw.preview),
        meta: { ...meta, path: "keywords", model_error: error, cost: { credits: 0, usd: 0 } },
      }, 0);
    }
  }
  if (!answer) {
    const modelFailed = (error ?? "").startsWith("The model call failed");
    return reply(modelFailed ? 502 : 422, { text: parsed.text, error: error ?? "No query found.", meta }, cost.credits);
  }
  return reply(200, {
    text: parsed.text,
    route: "query",
    oql: answer.oql,
    sort: answer.sort,
    note: answer.note,
    // two questions in one: the one left out; what one query can't answer; a line of how-to when they asked how
    left_out: answer.left_out,
    out_of_reach: answer.out_of_reach,
    howto: answer.howto,
    confidence: conf.p,
    count: answer.preview.count ?? null,
    preview: answer.preview,
    meta,
  }, cost.credits);
}

