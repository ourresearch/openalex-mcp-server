/**
 * openalex-reference-checker (oxjob #3401): a list of references against OpenAlex, served as
 * api.openalex.org/references/check. The Worker's entry is src/referenceChecker.ts (an entry module may export only
 * handlers, so the logic and its constants live here); one reference's check is checkReferences.ts.
 *
 *   POST /references/check   {"references": ["Piwowar H, et al. The state of OA. PeerJ 2018;6:e4375.", ...]}
 *
 * This Worker has no public route: only the API proxy reaches it, over a service binding. The proxy checks the caller's
 * key, says in X-Credits-Remaining what they have left, and charges the X-Credits-Cost this returns: per reference, 10
 * when its text was searched, 1 when its printed ID was only compared with its text, 0 for an ID alone or an error.
 * The lookups and searches run on a service key of ours, never the caller's: on theirs the proxy would charge them twice.
 *
 * 200: {meta: {count, found, uncertain, not_found, error, identifier_mismatches, text_searches, cost_usd}, results: [...]}
 * in the order sent. Anything else is {error, message, reason}, free: 400 invalid_request, 413 too_large, 429
 * insufficient_credits, and with Retry-After 503 search_overloaded (search is under strain) or unavailable (a secret is
 * missing, or no reference could be checked).
 */
import { checkError, checkReference, COULD_NOT_CHECK, CREDITS_TEXT_SEARCHED, splitReference, type CheckedReference, type CheckStatus } from "./checkReferences";
import { OpenAlexClient, OpenAlexError, readCapped } from "./openalex";
import { pool } from "./pool";
import { accountOf, coloOf } from "./proxyCaller";
import { jevJudge, type SameWorkJudge } from "./sameWork";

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
const USD_PER_CREDIT = 0.0001;
/**
 * References checked at once. A Worker holds six connections waiting for an answer and queues the rest, with their
 * timeouts already running. On 100 text references under an imitated six-connection limit (oxjob #3401), 4 at a time
 * queued 3% of calls and took 6 s; 5 queued about 30% and saved 1 s; 8 queued 95%.
 */
const CONCURRENCY = 4;
/** Jev answers in about 0.1 s; the rest is room for a queued call. A failure is retried once and pauses nobody else. */
const JEV_TIMEOUT_MS = 5000;
/** After this many Jev failures in a row, each of them already a retry, the rest of the call goes without: Jev is down. */
const JEV_FAILURES = 3;
/** References not started this long after the call began are answered `error`; the ones running finish. */
const DEADLINE_MS = 45_000;

const HEALTH_FRESH_MS = 15_000;
/** How long a last-known bad state still counts when search health can't be read. */
const HEALTH_STALE_MS = 5 * 60_000;
/** ORANGE and RED last at least five minutes (openalex-api-proxy src/searchHealth.ts). */
const OVERLOADED_RETRY_SECONDS = 300;
const UNAVAILABLE_RETRY_SECONDS = 30;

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

type Reason = "invalid_request" | "too_large" | "insufficient_credits" | "search_overloaded" | "unavailable";
const refuse = (status: number, reason: Reason, error: string, message: string): Outcome => ({ status, body: { error, message, reason } });
const invalid = (message: string, status = 400) => refuse(status, "invalid_request", "Invalid request", message);

/** Read the request, or say why it won't do. */
async function parseRequest(req: Request): Promise<{ references: string[] } | Outcome> {
  if (!/^\/references\/check\/?$/i.test(new URL(req.url).pathname)) return invalid("Not found. Use POST /references/check.", 404);
  if (req.method !== "POST") return invalid("Use POST /references/check.", 405);
  const raw = await readCapped(new Response(req.body), MAX_BODY_BYTES + 1);
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return refuse(413, "too_large", "Request too large", `The body is too large (${MAX_BODY_BYTES} bytes at most).`);
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return invalid('The body must be JSON: {"references": ["a reference", "a DOI"]}.');
  }
  const refs = body?.references;
  if (!Array.isArray(refs) || !refs.length) return invalid('Send {"references": [...]}, a list of 1 to 100 strings.');
  if (refs.length > MAX_REFERENCES) return invalid(`Too many references (${refs.length}; ${MAX_REFERENCES} at most in one call).`);
  for (const [i, r] of refs.entries()) {
    if (typeof r !== "string") return invalid(`references[${i}] must be a string.`);
    const n = r.trim().length;
    if (n < MIN_REFERENCE_CHARS || r.length > MAX_REFERENCE_CHARS) return invalid(`references[${i}] must be ${MIN_REFERENCE_CHARS} to ${MAX_REFERENCE_CHARS} characters long.`);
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
        error: out?.body.reason ?? null, user_id: userId, org_id: orgId, ...out?.body.meta,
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

/** A judge that gives up for good after JEV_FAILURES failures in a row; one per call, so no caller pauses another. */
function untilJevIsDown(judge: SameWorkJudge): SameWorkJudge {
  let failed = 0;
  return async (...args) => {
    if (failed >= JEV_FAILURES) return null;
    const a = await judge(...args);
    // An answer to a call sent before the others failed doesn't bring Jev back.
    if (failed < JEV_FAILURES) failed = a ? 0 : failed + 1;
    return a;
  };
}

async function answer(req: Request, env: ReferenceCheckerEnv): Promise<Outcome> {
  const deadline = Date.now() + DEADLINE_MS;
  const parsed = await parseRequest(req);
  if ("status" in parsed) return parsed;
  if (!env.OPENALEX_SERVICE_KEY || !env.TYPESAFE_API_KEY || !env.SEARCH_HEALTH_KEY) {
    return { ...refuse(503, "unavailable", "Service unavailable", "The reference checker isn't configured. Nothing was charged."), retryAfter: UNAVAILABLE_RETRY_SECONDS };
  }

  // The most this list can cost: a reference with an ID and text is searched only when the two don't clearly agree.
  const remaining = creditsRemaining(req);
  const most = CREDITS_TEXT_SEARCHED * parsed.references.filter((r) => splitReference(r).text).length;
  if (remaining !== null && most > remaining) {
    return refuse(429, "insufficient_credits", "Insufficient credits", `This list can cost up to ${most} credits and you have ${remaining} left. Nothing was checked or charged. Send fewer references, or see https://openalex.org/pricing.`);
  }

  const health = await searchHealth(env);
  if (health === "ORANGE" || health === "RED") {
    return { ...refuse(503, "search_overloaded", "Service unavailable", "OpenAlex search is under heavy load, so references can't be checked right now. Nothing was charged. Try again in a few minutes."), health, retryAfter: OVERLOADED_RETRY_SECONDS };
  }

  const client = new OpenAlexClient({ apiKey: env.OPENALEX_SERVICE_KEY, baseUrl: env.OPENALEX_API_BASE });
  const judge = untilJevIsDown(jevJudge(env.TYPESAFE_API_KEY, (...args) => fetch(...args), JEV_TIMEOUT_MS, { retries: 1, sharedPause: false }));
  const failures: string[] = [];
  let credits = 0;
  const results = await pool(parsed.references, CONCURRENCY, async (ref): Promise<CheckedReference> => {
    if (Date.now() >= deadline) {
      failures.push("deadline");
      return checkError(ref, `The call ran out of time before it reached this reference. ${COULD_NOT_CHECK}`);
    }
    try {
      const checked = await checkReference(client, ref, judge);
      credits += checked.credits;
      if (checked.result.status === "error") failures.push("incomplete");
      return checked.result;
    } catch (e: any) {
      // The error's own text stays out: it speaks of our service key.
      failures.push(e instanceof OpenAlexError ? `openalex ${e.status}` : String(e?.name ?? "Error"));
      return checkError(ref);
    }
  });
  const count = (s: CheckStatus) => results.filter((r) => r.status === s).length;
  const meta = {
    count: results.length, found: count("found"), uncertain: count("uncertain"), not_found: count("not_found"), error: count("error"),
    identifier_mismatches: results.flatMap((r) => r.identifiers).filter((i) => i.status === "mismatch").length,
    text_searches: results.filter((r) => r.text_searched).length,
    cost_usd: Number((credits * USD_PER_CREDIT).toFixed(4)),
  };
  if (meta.error === meta.count) {
    return { ...refuse(503, "unavailable", "Service unavailable", "None of the references could be checked. Nothing was charged. Try again in a moment."), health, failures, retryAfter: UNAVAILABLE_RETRY_SECONDS };
  }
  return { status: 200, body: { meta, results }, credits, health, failures };
}
