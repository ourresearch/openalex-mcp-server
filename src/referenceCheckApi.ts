/**
 * openalex-reference-checker (oxjob #3401): a list of references against OpenAlex, served as
 * api.openalex.org/references/check. The Worker's entry is src/referenceChecker.ts (an entry module may export only
 * handlers, so the logic and its constants live here); one reference's check is checkReferences.ts.
 *
 *   POST /references/check   {"references": ["Piwowar H, et al. The state of OA. PeerJ 2018;6:e4375.", ...]}
 *
 * This Worker has no public route: only the API proxy reaches it, over a service binding. The proxy checks the caller's
 * key, says in X-Credits-Remaining what they have left, and charges the X-Credits-Cost this returns:
 * CREDITS_PER_TEXT_SEARCH for each reference whose text was searched, nothing for one its ID settled or one that errored.
 * The lookups and searches run on a service key of ours, never the caller's: on theirs the proxy would charge them twice.
 *
 * 200: {meta: {count, found, uncertain, id_mismatch, not_found, error, text_searches}, results: [...]} in the order sent
 * 400: a bad request; 413: a body too large; 429: more than the caller has left; 503: search is under strain
 * (Retry-After), or a secret is missing. All free.
 */
import { checkReference, splitReference, type CheckedReference, type CheckStatus } from "./checkReferences";
import { OpenAlexClient, OpenAlexError, readCapped } from "./openalex";
import { pool } from "./pool";
import { accountOf, coloOf } from "./proxyCaller";
import { jevJudge } from "./sameWork";

export interface ReferenceCheckerEnv {
  ENVIRONMENT?: string;
  OPENALEX_API_BASE: string;
  /** Secret: the OpenAlex key the lookups and searches run on. */
  OPENALEX_SERVICE_KEY?: string;
  /** Secret: Jev. */
  TYPESAFE_API_KEY?: string;
  /** Secret: reads the API proxy's GET /search-health. */
  SEARCH_HEALTH_KEY?: string;
}

export const MAX_REFERENCES = 100;
export const MIN_REFERENCE_CHARS = 3;
export const MAX_REFERENCE_CHARS = 1000;
/** Room for the largest valid list, its non-ASCII characters escaped as \uXXXX. */
export const MAX_BODY_BYTES = 1_000_000;
export const CREDITS_PER_TEXT_SEARCH = 10;
/**
 * References checked at once. A Worker holds six connections waiting for an answer and queues the rest, with their
 * timeouts already running. On 100 text references under an imitated six-connection limit (oxjob #3401), 4 at a time
 * queued 3% of calls and took 6 s; 5 queued about 30% and saved 1 s; 8 queued 95%.
 */
const CONCURRENCY = 4;
/** Jev answers in about 0.1 s; the rest is room for a queued call. A failure is retried once and pauses nobody else. */
const JEV_TIMEOUT_MS = 5000;

const HEALTH_FRESH_MS = 15_000;
/** How long a last-known bad state still counts when search health can't be read. */
const HEALTH_STALE_MS = 5 * 60_000;
/** ORANGE and RED last at least five minutes (openalex-api-proxy src/searchHealth.ts). */
const RETRY_AFTER_SECONDS = 300;

let lastHealth: { state: string; at: number } | null = null;
export function resetSearchHealth() { lastHealth = null; }

/** The API's search health (GREEN, YELLOW, ORANGE or RED), read at most every 15 s per isolate; "unknown" when it can't be. */
async function searchHealth(env: ReferenceCheckerEnv): Promise<string> {
  const age = lastHealth ? Date.now() - lastHealth.at : Infinity;
  if (lastHealth && age < HEALTH_FRESH_MS) return lastHealth.state;
  try {
    const res = await fetch(`${env.OPENALEX_API_BASE.replace(/\/+$/, "")}/search-health`, {
      headers: { "X-Health-Key": env.SEARCH_HEALTH_KEY! },
      signal: AbortSignal.timeout(2000),
    });
    const state = res.ok ? ((await res.json()) as any)?.state : undefined;
    if (typeof state !== "string") throw new Error(`search health answered ${res.status}`);
    lastHealth = { state, at: Date.now() };
    return state;
  } catch {
    return lastHealth && age < HEALTH_STALE_MS ? lastHealth.state : "unknown";
  }
}

/** Read the request, or say why it won't do. */
export async function parseRequest(req: Request): Promise<{ references: string[] } | { status: number; error: string }> {
  if (!/^\/references\/check\/?$/i.test(new URL(req.url).pathname)) return { status: 404, error: "Not found. Use POST /references/check." };
  if (req.method !== "POST") return { status: 405, error: "Use POST /references/check." };
  const raw = await readCapped(new Response(req.body), MAX_BODY_BYTES + 1);
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return { status: 413, error: `The body is too large (${MAX_BODY_BYTES} bytes at most).` };
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return { status: 400, error: 'The body must be JSON: {"references": ["a reference", "a DOI"]}.' };
  }
  const refs = body?.references;
  if (!Array.isArray(refs) || !refs.length) return { status: 400, error: 'Send {"references": [...]}, a list of 1 to 100 strings.' };
  if (refs.length > MAX_REFERENCES) return { status: 400, error: `Too many references (${refs.length}; ${MAX_REFERENCES} at most in one call).` };
  for (const [i, r] of refs.entries()) {
    if (typeof r !== "string") return { status: 400, error: `references[${i}] must be a string.` };
    const n = r.trim().length;
    if (n < MIN_REFERENCE_CHARS || r.length > MAX_REFERENCE_CHARS) {
      return { status: 400, error: `references[${i}] must be ${MIN_REFERENCE_CHARS} to ${MAX_REFERENCE_CHARS} characters long.` };
    }
  }
  return { references: refs };
}

interface Outcome {
  status: number;
  body: Record<string, any>;
  credits?: number;
  retryAfter?: number;
  /** For the log line only. */
  health?: string;
  failures?: string[];
}

/** One call. `log`, when given, gets one outcome line per request, a thrown one included. */
export async function handle(req: Request, env: ReferenceCheckerEnv, log?: (line: string) => void): Promise<Response> {
  const started = Date.now();
  let out: Outcome | undefined;
  try {
    out = await answer(req, env);
    return new Response(JSON.stringify(out.body), {
      status: out.status,
      headers: {
        "Content-Type": "application/json",
        "X-Credits-Cost": String(out.credits ?? 0),
        ...(out.retryAfter ? { "Retry-After": String(out.retryAfter) } : {}),
      },
    });
  } finally {
    try {
      const { userId, orgId } = accountOf(req);
      // Counts and the account's ids only: never a key, nor the references, which are people's unpublished drafts.
      log?.(JSON.stringify({
        event: "reference_check", v: 1, status: out?.status ?? 500, ms: Date.now() - started, colo: coloOf(req),
        error: out?.body.error ?? null, user_id: userId, org_id: orgId, ...out?.body.meta,
        credits: out?.credits ?? 0, search_health: out?.health ?? null, failures: out?.failures ?? [],
      }));
    } catch { /* the line never breaks a reply */ }
  }
}

/** What the caller has left, as the proxy says; null when it doesn't say. */
function creditsRemaining(req: Request): number | null {
  const h = req.headers.get("X-Credits-Remaining")?.trim();
  const n = h ? Number(h) : NaN;
  return Number.isFinite(n) ? n : null;
}

async function answer(req: Request, env: ReferenceCheckerEnv): Promise<Outcome> {
  const parsed = await parseRequest(req);
  if ("error" in parsed) return { status: parsed.status, body: { error: parsed.error } };
  if (!env.OPENALEX_SERVICE_KEY || !env.TYPESAFE_API_KEY || !env.SEARCH_HEALTH_KEY) {
    return { status: 503, body: { error: "The reference checker isn't configured." } };
  }

  // The most this list can cost: a reference with an ID and text is searched only when the two disagree.
  const remaining = creditsRemaining(req);
  const most = CREDITS_PER_TEXT_SEARCH * parsed.references.filter((r) => splitReference(r).text).length;
  if (remaining !== null && most > remaining) {
    return { status: 429, body: { error: `This list can cost up to ${most} credits and you have ${remaining} left. Nothing was checked or charged. Send fewer references, or see https://openalex.org/pricing.` } };
  }

  const health = await searchHealth(env);
  if (health === "ORANGE" || health === "RED") {
    return { status: 503, health, retryAfter: RETRY_AFTER_SECONDS, body: { error: "OpenAlex search is under heavy load, so references can't be checked right now. Nothing was charged. Try again in a few minutes." } };
  }

  const client = new OpenAlexClient({ apiKey: env.OPENALEX_SERVICE_KEY, baseUrl: env.OPENALEX_API_BASE });
  const judge = jevJudge(env.TYPESAFE_API_KEY, (...args) => fetch(...args), JEV_TIMEOUT_MS, { retries: 1, sharedPause: false });
  const failures: string[] = [];
  let textSearches = 0;
  const results = await pool(parsed.references, CONCURRENCY, async (ref): Promise<CheckedReference> => {
    try {
      const { result, searched } = await checkReference(client, ref, judge);
      if (searched) textSearches++;
      return result;
    } catch (e: any) {
      // The error's own text stays out: it speaks of our service key.
      failures.push(e instanceof OpenAlexError ? `openalex ${e.status}` : String(e?.name ?? "Error"));
      return {
        raw_reference_string: ref, status: "error", match_probability: null, matched_on: null, work_id: null, work: null,
        is_retracted: false, is_pulled: false, note: "This reference couldn't be checked and wasn't charged. Try it again.",
      };
    }
  });
  const count = (s: CheckStatus) => results.filter((r) => r.status === s).length;
  const meta = {
    count: results.length, found: count("found"), uncertain: count("uncertain"), id_mismatch: count("id_mismatch"),
    not_found: count("not_found"), error: count("error"), text_searches: textSearches,
  };
  return { status: 200, body: { meta, results }, credits: textSearches * CREDITS_PER_TEXT_SEARCH, health, failures };
}
