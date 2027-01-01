/**
 * POST /query/sort (oxjob #1660): is what someone typed in the website's one search box a search, a question in plain
 * words, or a how-to about OpenAlex? {"text": "..."} answers {"route": "search" | "ask" | "help"}.
 *
 * The website runs the ordinary search at once and calls this beside it, so whatever goes wrong here, or takes too
 * long, answers "search". Free to the person; the API proxy lets in only the website and caps calls per network.
 *
 * Privacy, a hard rule: the model gets the text and nothing else (no account, key, IP or metadata), and the text is
 * never logged, nor readable in the cache key.
 */
import Anthropic from "@anthropic-ai/sdk";
import { priceOf, type AnthropicLike } from "./chat";
import { booleanSearch } from "./frontDoor";
import { oqlIsPipeline, oqlIsSentence, oqlThingFirst, splitOqlSteps } from "./oql";
import { parseId } from "./plainInput";

export type SortRoute = "search" | "ask" | "help";
type Source = "rules" | "cache" | "model" | "fallback";
interface Sorted { route: SortRoute; source: Source; cost: number }

export const SORT_MODEL = "claude-haiku-5-5";
export const SORT_EFFORT = "high";
export const MAX_SORT_CHARS = 1000;
export const SORT_TIMEOUT_MS = 2000;
const CACHE_SECONDS = 24 * 3600;
/** Raise the version when the prompt or model changes, so old answers aren't served for a day. */
const CACHE_PREFIX = "https://query-sort.openalex.org/v1/";

/** Word for word the prompt that was measured (oxjob natural-language-first-interface-design, work/classifier/run.py). */
export const SORT_PROMPT = `You sort what people type into the search box of OpenAlex, an open catalog of the world's scholarly works, authors, institutions and journals. Most people type words to look for, and must get a plain search for exactly those words.

route:
- "search": the text itself is what to look for: a topic or keywords, a title (also a title worded as a question or a command), the name of a person, institution or journal, a reference, an identifier, a Boolean or database search string, a query in OpenAlex's own query language, a pasted abstract.
- "ask": the text says in words what the person wants, or sets conditions that matching its words can't honour: a question, a request, papers by someone or from somewhere or since a year, a ranking, a count, a comparison.
- "help": about using OpenAlex itself, or a greeting.
When unsure between "search" and another route, choose "search".`;

const SORT_SCHEMA = {
  type: "object",
  properties: { route: { type: "string", enum: ["search", "ask", "help"] } },
  required: ["route"],
  additionalProperties: false,
};

const isRoute = (r: unknown): r is SortRoute => r === "search" || r === "ask" || r === "help";

/**
 * OQL in the forms a person wouldn't write by chance: `get works where ...`, a thing-first query, or the older
 * `works where ...` without its `get`. A new-form sentence ("get works about kelp since 2020") reads like a request
 * in plain words, so the model decides it.
 */
function isOql(text: string): boolean {
  const first = splitOqlSteps(text)[0] ?? "";
  if (oqlIsPipeline(first)) return !oqlIsSentence(first);
  const withGet = `get ${first}`;
  return !oqlIsSentence(withGet) && oqlThingFirst(withGet) === null;
}

/** Plainly a search, no model needed: an identifier, OQL, or a Boolean, quoted or field-tagged string. */
export function surelySearch(text: string): boolean {
  return parseId(text) !== null || isOql(text) || booleanSearch(text) !== null;
}

/** The cache key: a hash, so the text can't be read from it. */
export async function sortCacheKey(text: string): Promise<string> {
  const normal = text.trim().replace(/\s+/g, " ").toLowerCase();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normal)));
  return CACHE_PREFIX + [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type SortCache = Pick<Cache, "match" | "put">;
export interface SortDeps {
  anthropic?: AnthropicLike;
  /** null: no cache */
  cache?: SortCache | null;
  /** keeps the cache write going after the answer is sent */
  waitUntil?: (p: Promise<unknown>) => void;
}

async function openCache(): Promise<SortCache | null> {
  return typeof caches === "undefined" ? null : caches.open("query-sort");
}

async function cachedRoute(cache: SortCache | null, key: string): Promise<SortRoute | null> {
  const body: any = await (await cache?.match(key))?.json();
  return isRoute(body?.route) ? body.route : null;
}

/** One model call; throws on anything but a clean answer in time. */
async function askModel(anthropic: AnthropicLike, text: string): Promise<{ route: SortRoute; cost: number }> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { stop.abort(); reject(new Error("timeout")); }, SORT_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([late, anthropic.messages.create({
      model: SORT_MODEL, max_tokens: 2000, system: SORT_PROMPT,
      messages: [{ role: "user", content: text }],
      output_config: { format: { type: "json_schema", schema: SORT_SCHEMA }, effort: SORT_EFFORT },
    }, { signal: stop.signal })]);
    if (res.stop_reason !== "end_turn") throw new Error(`stopped: ${res.stop_reason}`);
    const route = JSON.parse(res.content.map((b) => (b.type === "text" ? b.text : "")).join("")).route;
    if (!isRoute(route)) throw new Error("no route");
    return { route, cost: priceOf(SORT_MODEL, res.usage as any) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Never throws: any trouble is a search, and is not cached. */
async function sortText(text: string, apiKey: string | undefined, deps: SortDeps): Promise<Sorted> {
  try {
    if (text.length > MAX_SORT_CHARS || surelySearch(text)) return { route: "search", source: "rules", cost: 0 };
    const cache = deps.cache !== undefined ? deps.cache : await openCache().catch(() => null);
    const key = await sortCacheKey(text);
    const hit = await cachedRoute(cache, key).catch(() => null);
    if (hit) return { route: hit, source: "cache", cost: 0 };
    // no retries: there is time for one call
    const { route, cost } = await askModel(deps.anthropic ?? new Anthropic({ apiKey, maxRetries: 0 }), text);
    const write = (async () => cache?.put(key, new Response(JSON.stringify({ route }), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${CACHE_SECONDS}` },
    })))().catch(() => undefined);
    if (deps.waitUntil) deps.waitUntil(write);
    else await write;
    return { route, source: "model", cost };
  } catch {
    return { route: "search", source: "fallback", cost: 0 };
  }
}

export const isSortRequest = (req: Request): boolean => /^\/query\/sort\/?$/i.test(new URL(req.url).pathname);

const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "X-Credits-Cost": "0" } });

export async function handleSort(
  req: Request, env: { ANTHROPIC_API_KEY?: string }, deps: SortDeps = {}, log?: (line: string) => void,
): Promise<Response> {
  const started = Date.now();
  if (req.method !== "POST") return reply(405, { error: "Use POST /query/sort." });
  const body: any = await req.json().catch(() => null);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return reply(400, { error: "The body must be JSON with what the person typed: {\"text\": \"...\"}." });
  const { route, source, cost } = await sortText(text, env.ANTHROPIC_API_KEY, deps);
  try {
    log?.(JSON.stringify({ event: "query_sort", route, source, ms: Date.now() - started, cost }));
  } catch { /* the line never breaks a reply */ }
  return reply(200, { route });
}
