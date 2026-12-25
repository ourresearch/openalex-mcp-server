/**
 * Which candidate, if any, is the cited work? One Jev Choice (TypeSafe's decision model) over up to five candidates
 * plus "none" and "unknown" (oxjob #1330). The request is the one oxjob #1318 measured (97.6% precise, 93.9% recall at
 * p >= 0.7 on 473 Opus-judged references) and the one the CV parser sends (openalex-api-proxy
 * workers/cv-parser/src/sameWork.ts); change neither without re-measuring.
 */
// The query writer's confidence check (queryText.ts) uses the same endpoint and pinned model; this light module owns
// them so the MCP Worker doesn't bundle the query writer to get two strings.
export const JEV_URL = "https://api.typesafe.ai/v1/systemone";
export const JEV_MODEL = "jev-1.13.0";

export const MAX_CANDIDATES = 5;
const MAX_AUTHORS = 6;
const TIMEOUT_MS = 1000;
/** Unless a judge opts out (sharedPause: false): after a failed call, skip Jev for this long, across the isolate's requests: an outage costs one timeout, not one per reference. */
const PAUSE_MS = 60_000;
let pausedUntil = 0;
export function resetJevPause() { pausedUntil = 0; }

const INSTRUCTIONS =
  "`citation` is a reference-list entry or CV line written by a person. `candidates` are bibliographic records from a " +
  "scholarly index. Which candidate is the work the citation refers to? A preprint, accepted manuscript or reprint of the " +
  "same work counts as the same work. A different work with a similar title, or the same title by different authors or in a " +
  "different venue/year, does not. Author names may be formatted differently (order, initials, diacritics), venues abbreviated, years off by one.";

/** The fields Jev sees for one OpenAlex work. */
export function card(w: any, key: string) {
  const authorships: any[] = Array.isArray(w?.authorships) ? w.authorships : [];
  return {
    key,
    title: w?.display_name ?? w?.title ?? "",
    authors: authorships.slice(0, MAX_AUTHORS).map((a) => a?.author?.display_name ?? a?.raw_author_name ?? "").filter(Boolean),
    n_authors: authorships.length,
    year: w?.publication_year ?? null,
    venue: w?.primary_location?.source?.display_name ?? null,
    type: w?.type ?? null,
  };
}

export function buildRequest(citation: string, citationYear: number | null, works: any[]) {
  const candidates = works.map((w, i) => card(w, `c${i + 1}`));
  const criteria: Record<string, string> = {};
  for (const c of candidates) criteria[c.key] = `candidate ${c.key}`;
  criteria.none = "none of the candidates is the cited work";
  criteria.unknown = "cannot tell from the information given";
  return {
    model: JEV_MODEL,
    state: { citation, citation_year: citationYear, candidates },
    questions: { cited_work: { type: "choice", instructions: INSTRUCTIONS, criteria } },
  };
}

export interface SameWorkAnswer {
  /** True when a candidate (not "none" or "unknown") is Jev's top answer. */
  picked: boolean;
  /** Index into the works shown of the most probable candidate, and its probability (even when "none" won). */
  best: number;
  p: number;
  /** The probabilities of "none of the candidates" and "cannot tell"; absent when Jev didn't give them. */
  none?: number;
  unknown?: number;
}

/** Asks which of `works` (in the order given, at most MAX_CANDIDATES) the citation names; null when Jev can't answer. */
export type SameWorkJudge = (citation: string, citationYear: number | null, works: any[]) => Promise<SameWorkAnswer | null>;

export interface JevOptions {
  /** More tries after a failed call. Default 0. */
  retries?: number;
  /** Whether a failure pauses Jev for the whole isolate, and an earlier one's pause applies here. Default true. */
  sharedPause?: boolean;
}

/**
 * One Jev request with the retries and the pause of its options: what `read` makes of the answers, or null when Jev can't
 * answer. `read` returns null for answers it can't use, which counts as a failure.
 */
function jevCaller(apiKey: string, fetchImpl: typeof fetch, timeoutMs: number, { retries = 0, sharedPause = true }: JevOptions) {
  const ask = async <T>(body: string, read: (answers: any) => T | null): Promise<T | null> => {
    try {
      const res = await fetchImpl(JEV_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok ? read(((await res.json()) as any)?.answers) : null;
    } catch {
      return null;
    }
  };
  return async <T>(request: object, read: (answers: any) => T | null): Promise<T | null> => {
    if (sharedPause && Date.now() < pausedUntil) return null;
    const body = JSON.stringify(request);
    let answer: T | null = null;
    for (let i = 0; i <= retries && !answer; i++) answer = await ask(body, read);
    if (!answer && sharedPause) pausedUntil = Date.now() + PAUSE_MS;
    return answer;
  };
}

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object";

export function jevJudge(apiKey: string, fetchImpl: typeof fetch = fetch, timeoutMs = TIMEOUT_MS, options: JevOptions = {}): SameWorkJudge {
  const call = jevCaller(apiKey, fetchImpl, timeoutMs, options);
  return async (citation, citationYear, works) => {
    if (!works.length) return null;
    const shown = works.slice(0, MAX_CANDIDATES);
    return call(buildRequest(citation, citationYear, shown), (answers): SameWorkAnswer | null => {
      const probs = answers?.cited_work?.probabilities;
      if (!isObject(probs)) return null;
      let top = -1, best = 0, p = -1, picked = false;
      for (const [k, v] of Object.entries(probs)) {
        if (typeof v !== "number") continue;
        const i = /^c(\d+)$/.exec(k) ? Number(k.slice(1)) - 1 : -1;
        const isCandidate = i >= 0 && i < shown.length;
        if (v > top) { top = v; picked = isCandidate; }
        if (isCandidate && v > p) { best = i; p = v; }
      }
      const { none, unknown } = probs;
      return { picked, best, p: Math.max(p, 0), ...(typeof none === "number" ? { none } : {}), ...(typeof unknown === "number" ? { unknown } : {}) };
    });
  };
}

// ---------------------------------------------------------------------------
// Title and authors, each on its own (the reference checker's second question)
// ---------------------------------------------------------------------------

/**
 * cited_work weighs everything at once, so a made-up title with a real paper's authors, journal and DOI can pass for that
 * paper. These two questions about the one work an answer names ask of the title and the authors apart. The wording and
 * the state are the ones measured (oxjob #3401): "different" at 0.6 or more flagged 44 of 45 invented titles and 24 of 26
 * replaced author lists, and on 669 genuine references 3 titles and 3 author lists, rightly. Change neither without
 * re-measuring.
 */
const COMPARISON = {
  title: {
    type: "choice",
    instructions: "`citation` is a reference-list entry written by a person. `record` is a bibliographic record. Compare titles only; ignore authors, journal, year, volume, pages and DOI, even when they agree. Is the title printed in the citation the title of this record? Spelling, punctuation, abbreviation, truncation, a missing or added subtitle, and a translation of the same title count as the same title. A title about something else, or a differently worded one that states another topic, finding or scope, is a different title.",
    criteria: { same: "the citation prints this record's title, whole or shortened", different: "the citation prints a different title", not_printed: "the citation prints no title", unknown: "cannot tell" },
  },
  authors: {
    type: "choice",
    instructions: "`citation` is a reference-list entry written by a person. `record` is a bibliographic record. Compare people only; ignore the title, journal, year and DOI, even when they agree. Are the authors printed in the citation the authors of this record? Initials, name order, transliteration, spelling, \"et al.\", a shortened list and an editor or organization given instead of a person count as the same authors. ",
    criteria: { same: "at least one person or organization the citation names as author is an author of this record", different: "the citation names authors and none of them is an author of this record", not_printed: "the citation names no author, or the record has none", unknown: "cannot tell" },
  },
};
const DIFFERENT_P = 0.6;
const SAME_P = 0.7;

/** What Jev sees of the record; `authors` holds at most the first ten names. */
export interface ComparedRecord { title: string | null; authors: string[]; year: number | null; venue: string | null }
export type Likeness = "same" | "different" | "unclear";
export interface RecordComparison { title: Likeness; authors: Likeness }
/** Asks whether a citation's title and authors are a record's; null when Jev can't answer. */
export type RecordComparer = (citation: string, record: ComparedRecord) => Promise<RecordComparison | null>;

export function jevComparer(apiKey: string, fetchImpl: typeof fetch = fetch, timeoutMs = TIMEOUT_MS, options: JevOptions = {}): RecordComparer {
  const call = jevCaller(apiKey, fetchImpl, timeoutMs, options);
  const likeness = (probs: Record<string, unknown>): Likeness =>
    Number(probs.different) >= DIFFERENT_P ? "different" : Number(probs.same) >= SAME_P ? "same" : "unclear";
  return (citation, { title, authors, year, venue }) =>
    call({ model: JEV_MODEL, state: { citation, record: { title, authors, year, venue } }, questions: COMPARISON }, (answers) => {
      const [t, a] = [answers?.title?.probabilities, answers?.authors?.probabilities];
      return isObject(t) && isObject(a) ? { title: likeness(t), authors: likeness(a) } : null;
    });
}
