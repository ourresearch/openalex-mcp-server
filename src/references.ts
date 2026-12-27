/**
 * Free-text reference matching for resolve_references (oxjob #1328).
 *
 * Retrieval: the citation yields up to three title guesses (text.titleHypotheses). The best guess is searched with
 * all its words (title.search), and so is its main title when it reads "Main title: subtitle" (book records often
 * hold only the main title). Only when that finds no convincing match do the fallbacks run, in parallel: some of the
 * guess's six most distinctive words (someWords, which survives a typo, a glued surname or a symbol the record stores
 * differently, like Livak's 2^-ΔΔCT), the guess within the cited year +-1 (a short title shared by many papers),
 * the next guess that isn't a venue, and the volume, first page and year the citation states: chemistry and physics lists
 * print no title ("J. Smith, Phys. Rev. D 74, 085006 (2006)"), so numbers are all they can be found by (oxjob #3401).
 * Scoring: each candidate is scored on how much of the best-fitting guess its title holds, how much of its title the
 * citation holds, year, authors, venue, volume/first page (which pick the right copy of a co-published article), and
 * its type (a review, a peer review or a journal's front matter is not the cited work).
 */
import { OpenAlexError, pulledParams, type OpenAlexClient, type ListResponse } from "./openalex";
import { titleCoverage, queryCoverage, extractYear, guessSurnames, titleHypotheses, titleWords, tokens, contentTokens, inOtherScript, searchTokens, venueness, venueCoverage, tokenKey, mainTitle, plainWords, volumePages, unexplainedWords, type VolumePage } from "./text";
import { MAX_CANDIDATES, type SameWorkJudge, type SameWorkAnswer } from "./sameWork";

export type MatchLabel = "exact" | "likely" | "uncertain" | "none";

/** Fields in the order resolve_references prints them; matched_on is set only when there was a candidate. */
export interface FreeTextMatch {
  match: MatchLabel;
  /** Jev's probability that the closest candidate is the cited work (oxjob #1330); absent when the score decided. */
  match_p?: number;
  /** Who decided the match: Jev, or the title/year/author score when Jev was unavailable. */
  matcher?: "jev" | "heuristic";
  matched_on?: "title";
  title_overlap?: number;
  year_consistent?: boolean | null;
  author_consistent?: boolean | null;
  work: any | null;
  note?: string;
  /**
   * For the reference checker, which must tell "not in OpenAlex" from "we couldn't look" (oxjob #3401); the connector
   * drops this and the two below. True when a search failed in a way that sending it again could cure.
   */
  search_failed?: boolean;
  /** Jev's top answer, or that it gave none; absent when it had nothing to be asked about. */
  jev?: "picked" | "none" | "unknown" | "unavailable";
  /** On a miss, the record that came closest. */
  closest?: any;
}

/** primary = the citation's most title-like chunk or its main title; a later guess needs an author to agree, unless it is
 * in another script (own): surnames are read in Latin letters only, and records often transliterate the author. */
interface Guess { text: string; weight: number; primary: boolean; venue: boolean; own: boolean }
type Query = { filter: string; per_page: number };

/** Title words too common to pick a paper out of 250M; the OR fallback skips them when it can. */
const GENERIC = new Set(("analysis study studies using use based new effect effects role data method methods approach case review " +
  "results model models system systems research high low among between evaluation development application applications impact " +
  "influence towards toward assessment patients treatment two three different during").split(" "));

/** The proxy throttles title searches with more than 5 OR/AND/NOT, so the fallback holds at most six words. */
const OR_WORDS = 6;
const PER_PAGE = 10;
/** Common numbers (volume 99, page 47) belong to about 15 works in three years. */
const NUMBERS_PER_PAGE = 25;

export function orFallbackWords(guess: string): string[] {
  const words = searchTokens(guess);
  const specific = words.filter((w) => !GENERIC.has(w));
  const pool = specific.length >= Math.min(3, words.length) ? specific : words;
  return [...pool].sort((a, b) => b.length - a.length).slice(0, OR_WORDS);
}

/**
 * The search for a title that may be garbled: at least one word from each half of its distinctive words, null when there
 * is only one. An OR of all six matches three million works, each of which Elasticsearch scores: over three times the
 * work, for the same answers (oxjob #4125). The halves take turns through the title: what isn't title (a name in front,
 * a journal behind) comes in runs, and mustn't fill a half of its own.
 */
export function someWords(guess: string): string | null {
  const words = orFallbackWords(guess);
  if (words.length < 4) return words.length < 2 ? null : words.join(" OR ");
  const inOrder = searchTokens(guess).filter((w) => words.includes(w));
  const half = (r: number) => `(${inOrder.filter((_, i) => i % 2 === r).join(" OR ")})`;
  return `${half(0)} AND ${half(1)}`;
}

/**
 * Words that must all be in the title. The API adds a second search to plain words, for the exact phrase, to rank it
 * first; we rank for ourselves, and that phrase is half of what the search costs Elasticsearch (oxjob #4125). An
 * explicit AND asks for the same works without it.
 */
export function allWords(text: string): string {
  return plainWords(text).replace(/(?<=[\p{L}\p{N}]) (?=[\p{L}\p{N}])/u, " AND ");
}

/** Records that carry a work's title without being it: a review of it, a peer review, a journal's front matter. */
const TYPE_PENALTY: Record<string, number> = { paratext: 0.6, "book-review": 0.3, "peer-review": 0.3, erratum: 0.3 };

/** A citation that names a book publisher or edition. */
const BOOKISH = /\b(press|publishers?|publishing|verlag|routledge|springer|wiley|elsevier|kluwer|sage|macmillan|blackwell|plenum|academic press|claypool|books|edn|edition|ed\.|eds\.)(?![\p{L}])/iu;
const PREPRINT = /\b(arxiv|preprint|biorxiv|medrxiv|ssrn|research square)\b/i;

interface Scored {
  w: any;
  precision: number;
  recall: number;
  yearOk: boolean | null;
  authorOk: boolean | null;
  score: number;
  /** Never an answer: a one-word title met through a venue fragment, front matter, or a later guess no author backs. */
  vetoed: boolean;
  /** The citation states volume or pages and this record's first page and volume both differ. */
  pagesDisagree: boolean;
}

function scoreCandidates(input: string, guesses: Guess[], works: any[]): Scored[] {
  const year = extractYear(input);
  const first = guesses[0]!;
  const surnames = guessSurnames(input, first.text);
  // Volume, issue, page and article numbers the citation states ("6(7):e1000097", "54(3) 1901647"), not its year.
  const citeNumbers = new Set((input.match(/\b[a-z]?\d+[a-z]?\b/gi) ?? []).map((n) => n.toLowerCase()).filter((n) => n !== String(year)));
  return works.map((w) => {
    const title = w.display_name ?? "";
    // How much of each guess the candidate's title holds; the best fit, weighted by the guess's rank, counts.
    // A later guess that reads as a venue ("Ceram. Int.", "PLoS Med") is never the cited work's title.
    let precision = 0;
    let weighted = 0;
    let fit = first;
    for (const [i, g] of guesses.entries()) {
      if (i > 0 && g.venue) continue;
      const p = queryCoverage(g.text, title);
      if (p * g.weight > weighted) { weighted = p * g.weight; precision = p; fit = g; }
    }
    const recall = titleCoverage(input, title); // candidate title found in the citation
    const yearOk = year === null ? null : w.publication_year != null && Math.abs(w.publication_year - year) <= 1;
    // Whole name words: "cell" must not match Marcello.
    const names = (w.authorships ?? []).map((a: any) => String(a?.author?.display_name ?? a?.raw_author_name ?? "").toLowerCase().split(/[^\p{L}'’-]+/u));
    const authorOk = !surnames.length || !names.length ? null : surnames.some((sn) => names.some((n: string[]) => n.includes(sn)));
    const src = w.primary_location?.source?.display_name ?? w.primary_location?.raw_source_name ?? null;
    const venue = venueCoverage(input, src, title);
    const b = w.biblio ?? {};
    const page = String(b.first_page ?? "").toLowerCase();
    const vol = String(b.volume ?? "").toLowerCase();
    const pageOk = page.length >= 2 && citeNumbers.has(page);
    const volumeOk = vol.length >= 1 && citeNumbers.has(vol) && (pageOk || vol.length >= 2);
    // A record named like a venue ("Advances in Neural Information Processing Systems 29", "IEEE Signal Processing
    // Magazine") is the container, not the cited work, unless the citation's own best title guess is a venue too.
    const container = !first.venue && venueness(title) >= 0.8 && queryCoverage(first.text, title) < 0.5;
    // A one-word title ("SuRF", "Oper") matches only when the citation's best guess (or its main title) is that word,
    // never through a venue fragment like "Surf. Coat. Technol." or "Comput. & Oper. Res.".
    const tooShort = contentTokens(title).length < 2 && !guesses.some((g) => g.primary && tokenKey(g.text) === tokenKey(title));
    const vetoed = tooShort || w.type === "paratext" || (!fit.primary && !fit.own && authorOk !== true);
    const score = weighted * (container ? 0.5 : 1) + 0.5 * recall + (yearOk ? 0.3 : 0) + (w.publication_year === year ? 0.05 : 0)
      + (authorOk ? 0.3 : 0) + 0.25 * venue + (pageOk ? 0.3 : 0) + (volumeOk ? 0.1 : 0) - (TYPE_PENALTY[w.type] ?? 0)
      + 0.01 * Math.log10(1 + (w.cited_by_count ?? 0));
    return { w, precision: container ? precision * 0.5 : precision, recall, yearOk, authorOk, score, vetoed, pagesDisagree: citeNumbers.size >= 2 && !!page && !pageOk && !volumeOk };
  }).sort((a, b) => b.score - a.score);
}

const authorNames = (w: any): string[] => (w.authorships ?? []).map((a: any) => String(a?.author?.display_name ?? a?.raw_author_name ?? ""));
const venueName = (w: any): string | null => w.primary_location?.source?.display_name ?? w.primary_location?.raw_source_name ?? null;

/** Whether a record has a volume and first page the citation states, in the cited year or one beside it. */
function hasNumbers(w: any, places: VolumePage[], year: number | null): boolean {
  const same = (a: unknown, b: string) => String(a ?? "").toLowerCase().replace(/^0+(?=.)/, "") === b.toLowerCase().replace(/^0+(?=.)/, "");
  return year !== null && w.publication_year != null && Math.abs(w.publication_year - year) <= 1
    && places.some((p) => same(w.biblio?.volume, p.volume) && same(w.biblio?.first_page, p.page));
}

/**
 * Whether the citation prints a title that isn't this work's: a made-up reference may carry a real paper's numbers,
 * authors and journal under another title, and Jev must not be led to that paper by its numbers. One word is a title:
 * with "Kelp" or "Drift" in place of the real one, Jev picked the paper that has the numbers 6 times in 30.
 */
function printsAnotherTitle(input: string, w: any): boolean {
  const words = unexplainedWords(input, authorNames(w), venueName(w));
  const own = tokens(w.display_name);
  const others = words.filter((x) => !own.has(x)).length;
  return others * 2 > words.length;
}

/** A cited author, or the venue's whole name. */
const NUMBERS_FIT = 0.5;

/** How well a work found by its numbers fits the rest of the citation (0..1): does it name an author, and the venue? */
function numbersFit(input: string, w: any): number {
  const cited = new Set(titleWords(input));
  const surnames = authorNames(w).map((n) => titleWords(n).at(-1) ?? "").filter((n) => n.length > 1);
  return (surnames.some((n) => cited.has(n)) ? 0.5 : 0) + 0.5 * venueCoverage(input, venueName(w), w.display_name);
}

function label(best: Scored): MatchLabel {
  if (best.vetoed) return "none";
  const corroborated = best.yearOk === true || best.authorOk === true;
  const contradicted = best.yearOk === false || best.authorOk === false;
  if (best.precision >= 0.9 && best.recall >= 0.9 && !contradicted) return "exact";
  if (best.precision >= 0.85 && corroborated && !contradicted) return "likely";
  // The citation holds the candidate's whole title, and the year and an author agree: the guess carried extra words.
  if (best.recall >= 0.95 && contentTokens(best.w.display_name ?? "").length >= 3 && best.yearOk === true && best.authorOk === true) return "likely";
  if (best.precision >= 0.6 && best.recall >= 0.5 && !(best.yearOk === false && best.authorOk === false)) return "uncertain";
  return "none";
}

/** Jev's probability as a label: the bands #1318 measured (in-band precision 0.98 / 0.93 / 0.64; oxjob #1330). */
function labelFromP(p: number): MatchLabel {
  return p >= 0.9 ? "exact" : p >= 0.7 ? "likely" : p >= 0.5 ? "uncertain" : "none";
}

/**
 * Two records of one work (years within one, no author disagreeing, one title the other's main title or the same
 * title): when the best match is the weaker record, answer with the stronger one. Weaker: a review or front matter,
 * no DOI, a year the citation contradicts, a preprint the citation doesn't cite as one, or an article when the
 * citation names a book publisher. OpenAlex sometimes holds a book twice, e.g. the publisher's "Evolutionary Ecology
 * of Birds" (DOI) and a repository copy with the subtitle (no DOI). Never on citation counts alone: two DOI'd
 * articles sharing a main title are usually two papers.
 */
function canonical(input: string, best: Scored, scored: Scored[]): any {
  const citesBook = BOOKISH.test(input);
  const citesPreprint = PREPRINT.test(input);
  // How well a record's type fits the citation: 0 a review or front matter, 0.5 a preprint the citation doesn't cite
  // as one, 1 other/report/dataset, 2 a work, 3 a book or chapter when the citation names a publisher.
  const fitRank = (w: any) => {
    if (TYPE_PENALTY[w.type]) return 0;
    if (w.type === "preprint") return citesPreprint ? 2 : 0.5;
    if (["other", "report", "dataset"].includes(w.type)) return 1;
    return citesBook && ["book", "book-chapter"].includes(w.type) ? 3 : 2;
  };
  const sameWork = (a: Scored, b: Scored) => {
    const at = tokenKey(a.w.display_name ?? "");
    const bt = tokenKey(b.w.display_name ?? "");
    if (!at || !bt || !(at === bt || at.startsWith(bt + " ") || bt.startsWith(at + " "))) return false;
    if (a.w.publication_year == null || b.w.publication_year == null || Math.abs(a.w.publication_year - b.w.publication_year) > 1) return false;
    return a.authorOk !== false && b.authorOk !== false && (a.authorOk === true || b.authorOk === true);
  };
  const key = (s: Scored) => [fitRank(s.w), s.yearOk === true ? 1 : 0, s.w.doi ? 1 : 0, s.w.cited_by_count ?? 0];
  const upgrade = (c: Scored) => fitRank(c.w) > fitRank(best.w) || (best.yearOk === false && c.yearOk === true) || (!best.w.doi && !!c.w.doi);
  let pick = best;
  for (const c of scored) {
    if (c === best || !upgrade(c) || !sameWork(best, c) || contentTokens(c.w.display_name ?? "").length < 2) continue;
    const [k1, k2] = [key(c), key(pick)];
    const i = k1.findIndex((v, j) => v !== k2[j]);
    if (i >= 0 && k1[i]! > k2[i]!) pick = c;
  }
  return pick.w;
}

/**
 * Run searches in parallel: each query's results (null if it failed); throws only if every one failed. Pulled works
 * (retracted, withdrawn, removed) stay findable: a bibliography check must match them to flag them (oxjob #2264).
 */
async function search(client: OpenAlexClient, queries: Query[], select: string, onFailure: () => void): Promise<Array<any[] | null>> {
  const settled = await Promise.allSettled(queries.map((q) => client.get<ListResponse>("/works", { ...q, select, ...pulledParams(true) })));
  // A 400 is the API refusing this wording ("A* search" is a wildcard to it); it would refuse it again.
  if (settled.some((s) => s.status === "rejected" && !(s.reason instanceof OpenAlexError && s.reason.status === 400))) onFailure();
  if (settled.length && settled.every((s) => s.status === "rejected")) throw (settled[0] as PromiseRejectedResult).reason;
  return settled.map((s) => (s.status === "fulfilled" ? s.value.results ?? [] : null));
}

/** Reference text reaches the API only through here or someWords, whose words hold letters and digits alone. */
const q = (text: string, extra = "", per_page = PER_PAGE): Query => ({ filter: `title.search:${allWords(text)}${extra}`, per_page });

export async function matchFreeText(client: OpenAlexClient, input: string, select: string, judge?: SameWorkJudge): Promise<FreeTextMatch> {
  const hyps = titleHypotheses(input, 3);
  const first = hyps[0]!;
  if (!plainWords(first)) return { match: "none", work: null, note: "The reference holds no words to search for.", search_failed: false };
  const main = mainTitle(first);
  const guesses: Guess[] = hyps.map((text, i) => ({ text, weight: [1, 0.85, 0.7][i]!, primary: i === 0, venue: venueness(text) >= 0.8, own: inOtherScript(text) }));
  if (main) guesses.splice(1, 0, { text: main, weight: 0.9, primary: true, venue: false, own: false });
  const fields = `${select},biblio`;
  const year = extractYear(input);
  const years = year === null ? "" : `,publication_year:${year - 1}-${year + 1}`;
  const seen = new Map<string, any>();
  const places = year === null ? [] : volumePages(input);
  const add = (lists: Array<any[] | null>) => { for (const ws of lists) for (const w of ws ?? []) if (w?.id && !seen.has(w.id)) seen.set(w.id, w); };

  // A failed search (say a guess the API can't parse) still lets the other searches answer; the tool errors only
  // when no search succeeded at all.
  let failure: unknown = null;
  let anyOk = false;
  let searchFailed = false;
  const onFailure = () => { searchFailed = true; };
  let firstResults: any[] | null = null;
  // The main-title record is the same work, so it shares the cited year; the filter keeps a short main title precise.
  try { const r = await search(client, [q(first), ...(main ? [q(main, years)] : [])], fields, onFailure); anyOk = true; firstResults = r[0]!; add(r); } catch (e) { failure = e; }
  let scored = scoreCandidates(input, guesses, [...seen.values()]);
  // Done after one round trip only on an exact, corroborated title whose pages don't contradict the citation (a
  // co-published article's other copies may sit beyond the first ten results).
  const top = scored[0];
  // "Sykes et al., Angew. Chem. Int. Ed. 51 (2012) 4277" is not settled by a book called "Sykes".
  const onlyAName = !!top && places.length > 0 && contentTokens(top.w.display_name ?? "").length < 2 && !hasNumbers(top.w, places, year);
  const settled = top && label(top) === "exact" && (top.yearOk === true || top.authorOk === true) && !top.pagesDisagree && !onlyAName;
  if (!settled) {
    const fallbacks: Query[] = [];
    const some = someWords(first);
    if (some) fallbacks.push({ filter: `title.search:${some}`, per_page: PER_PAGE });
    // The year filter only narrows the first search, so it adds nothing when that search returned every match.
    if (year !== null && !(firstResults && firstResults.length < PER_PAGE)) fallbacks.push(q(first, years));
    const next = guesses.find((g) => !g.primary && !g.venue);
    if (next) fallbacks.push(q(next.text, "", 5));
    // Nothing to gain when a work with these numbers is already here.
    const numbered = places.length && !scored.some((s) => hasNumbers(s.w, places, year))
      ? places.map((p) => ({ filter: `biblio.volume:${p.volume},biblio.first_page:${p.page}${years}`, per_page: NUMBERS_PER_PAGE })) : [];
    const [titled, byNumbers] = await Promise.allSettled([search(client, fallbacks, fields, onFailure), search(client, numbered, fields, onFailure)]);
    if (titled.status === "rejected") failure ??= titled.reason;
    else if (fallbacks.length) { add(titled.value); anyOk = true; }
    // A miss by numbers says nothing about the title, so when every title search failed it doesn't make up for them.
    const hits = byNumbers.status === "fulfilled" ? byNumbers.value.flatMap((ws) => ws ?? []).filter((w) => !printsAnotherTitle(input, w)) : [];
    if (hits.length) { add([hits]); anyOk = true; }
    scored = scoreCandidates(input, guesses, [...seen.values()]);
  }
  if (!anyOk && failure) throw failure;
  if (!scored[0]) return { match: "none", work: null, note: "No work in OpenAlex has a similar title.", search_failed: searchFailed };
  // Jev picks among the five best-scored candidates that aren't vetoed (oxjob #1330); the score above only
  // decides when Jev can't answer. Either way canonical() then prefers the cited work's own record.
  let best = scored[0];
  let match = label(best);
  let jev: SameWorkAnswer | null = null;
  let verdict: FreeTextMatch["jev"];
  if (judge) {
    // A work with the citation's volume, page and year is worth asking about although no title guess fits it, as long as
    // the citation prints no other title. Its rank is raised here only: without Jev, numbers alone decide nothing.
    const ranked = scored.map((s) => {
      const numbers = hasNumbers(s.w, places, year) && s.w.type !== "paratext" && !printsAnotherTitle(input, s.w);
      const fit = numbers ? numbersFit(input, s.w) : 0;
      return { s, numbers, fit, rank: s.score + fit };
    }).filter((r) => r.numbers || !r.s.vetoed).sort((a, b) => b.rank - a.rank);
    // The citation prints no title, and a work has its numbers and an author or the venue: what the title searches found
    // only shares words with the venue's name. When its title fits too, the others stay: shown one work alone, Jev is
    // less sure of it (0.31 against 0.78 beside four others).
    const worth = ranked.some((r) => r.fit >= NUMBERS_FIT && label(r.s) === "none") ? ranked.filter((r) => r.numbers) : ranked;
    const shown = worth.slice(0, MAX_CANDIDATES).map((r) => r.s);
    jev = shown.length ? await judge(input, year, shown.map((s) => s.w)) : null;
    if (shown.length) verdict = !jev ? "unavailable" : jev.picked ? "picked" : (jev.none ?? 0) > (jev.unknown ?? 0) ? "none" : "unknown";
    if (jev) {
      best = shown[jev.best]!;
      match = jev.picked ? labelFromP(jev.p) : "none";
    }
  }
  return {
    match,
    match_p: jev ? Number(jev.p.toFixed(2)) : undefined,
    matcher: jev ? "jev" : "heuristic",
    matched_on: "title",
    title_overlap: Number(best.precision.toFixed(2)),
    year_consistent: best.yearOk,
    author_consistent: best.authorOk,
    work: match === "none" ? null : canonical(input, best, scored),
    note: match === "none"
      ? "Not found in OpenAlex: the closest title is not a convincing match. A real work can be missing from OpenAlex (a famous book is sometimes held only as reviews of it), and a reference can be garbled."
      : match === "uncertain" ? "Partial title match; check the author list and year before trusting it." : undefined,
    search_failed: searchFailed,
    jev: verdict,
    ...(match === "none" ? { closest: best.w } : {}),
  };
}
