/**
 * One reference against OpenAlex (oxjob #3401). Two callers share it: the connector's resolve_references
 * (resolveReference) and the reference checker behind POST /references/check (checkReference). Both match free text
 * with references.ts and Jev (sameWork.ts). They differ on a reference that prints an ID: resolveReference trusts the
 * ID, checkReference also asks whether the rest of the reference describes that work, and then compares the title and the
 * authors printed with those of the one work it would answer with: `found` needs neither to be different.
 */
import { OpenAlexError, type OpenAlexClient } from "./openalex";
import { arxivDoi, InvalidIdError, shortId, workPath } from "./ids";
import { matchFreeText, type FreeTextMatch } from "./references";
import type { RecordComparer, RecordComparison, SameWorkAnswer, SameWorkJudge } from "./sameWork";
import { countWords, extractDoi, extractYear, plainMarks, titleWords, venueCoverage } from "./text";

export type IdKind = "doi" | "pmid" | "pmcid" | "arxiv" | "openalex";

/** The kind of ID a string is when it is nothing but an ID (DOIs apart: extractDoi finds those anywhere). */
function bareIdKind(input: string): IdKind | null {
  if (/^W\d+$/.test(shortId(input) ?? "")) return "openalex";
  if (/^(pmid:|pmcid:|pmc)?\d{5,9}$/i.test(input)) return /^pmc/i.test(input) ? "pmcid" : "pmid";
  return arxivDoi(input) ? "arxiv" : null;
}

// ---------------------------------------------------------------------------
// The connector's answer
// ---------------------------------------------------------------------------

/** resolve_references' answer for one reference; `work` is the raw API record. */
export type ResolvedReference = { input: string; work?: any } & Partial<Omit<FreeTextMatch, "matched_on" | "work" | "search_failed" | "jev" | "closest">> & { matched_on?: "doi" | "id" | "title" };

export async function resolveReference(client: OpenAlexClient, ref: string, select: string, judge?: SameWorkJudge): Promise<ResolvedReference> {
  const input = ref.trim();
  const doi = extractDoi(input);
  if (doi || bareIdKind(input)) {
    try {
      const work = await client.get(workPath(doi ?? input), { select });
      return { input, match: "exact", matched_on: doi ? "doi" : "id", work };
    } catch (e: any) {
      if (e instanceof OpenAlexError && e.status === 404) return { input, match: "none", note: "No OpenAlex work has this identifier." };
      if (e instanceof InvalidIdError) return { input, match: "none", note: e.message };
      throw e;
    }
  }
  const { search_failed: _failed, jev: _jev, closest: _closest, ...match } = await matchFreeText(client, input, select, judge);
  return { input, ...match };
}

// ---------------------------------------------------------------------------
// The IDs a reference prints
// ---------------------------------------------------------------------------

export interface PrintedId {
  type: IdKind;
  /** The ID as the answer shows it: 10.7717/peerj.4375, 29456894, PMC5815332, 1706.03762, W2741809807. */
  value: string;
  /** The same ID in a form workPath reads; two spellings of one ID share it. */
  lookup: string;
  /** For a DOI in a link that ends like a page of the publisher's site: the DOI without that ending, tried when `value` misses. */
  orElse?: string;
}

/** IDs looked up per reference; any more are only taken out of the text. */
export const MAX_IDS = 4;

const OLD_ARXIV = String.raw`[a-z][a-z-]*(?:\.[a-z][a-z-]*)?\/\d{7}`;
const ARXIV_NUMBER = String.raw`(?:\d{4}\.\d{4,5}|${OLD_ARXIV})`;
/**
 * A link may write the "/" and what is around the DOI percent-encoded. An arXiv DOI ends after its number, whatever is
 * glued to it ("10.48550/arXiv.1612.08220arXiv:https://..."), and may be broken after the "/"; one that a link's ending or
 * parameters follow is read like any other DOI.
 */
const DOI = new RegExp(
  String.raw`(?:\b|(?<=%2F|%3D))(?:10\.48550\/ ?arxiv\.${ARXIV_NUMBER}(?:v\d+)?(?!\d|v\d|\.pdf|[?#&/%])` +
  String.raw`|10\.\d{4,9}(?:\/|%2F)[^\s"'<>“”’«»。，；、）】》]+)`, "gi");
const ARXIV_DOI = new RegExp(String.raw`^10\.48550\/arxiv\.(${ARXIV_NUMBER})(?:v\d+)?$`, "i");
/** IDs other than DOIs as references print them, URL forms included; the first group that matched is the ID. Spaces are single by then. */
const PRINTED: Array<{ type: IdKind; re: RegExp }> = [
  { type: "arxiv", re: new RegExp(String.raw`\barxiv(?:\.org\/(?:abs|pdf)\/|: ?| )(\d{4}\.\d{4,5}|${OLD_ARXIV})(?:v\d+)?(?:\.pdf)?(?: ?\[[a-z.-]{2,20}\])?`, "gi") },
  { type: "pmid", re: /\b(?:pubmed\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pubmed)\/(\d{1,9})\b\/?|\bPMID:? ?(\d{1,9})\b/gi },
  // A bare "PMC 2024" is as likely a journal and a year.
  { type: "pmcid", re: /\/PMC(\d{1,9})\b\/?|\bPMCID:? ?(?:PMC)?:? ?(\d{1,9})\b|\bPMC:? ?(\d{5,9})\b/gi },
  { type: "openalex", re: /\bopenalex(?:\.org\/(?:works\/)?|: ?)(W\d+)\b/gi },
];

const ID_LABEL: Record<IdKind, string> = { doi: "DOI", pmid: "PMID", pmcid: "PMCID", arxiv: "arXiv ID", openalex: "OpenAlex ID" };

/** A string that is nothing but an ID may leave out what it is. */
const BARE: Array<{ type: IdKind; re: RegExp }> = [
  { type: "openalex", re: /^(W\d+)$/i },
  { type: "pmid", re: /^(\d{5,9})$/ },
  { type: "arxiv", re: new RegExp(String.raw`^(\d{4}\.\d{4,5}|${OLD_ARXIV})(?:v\d+)?$`, "i") },
];

/** arXiv's own DOI, which OpenAlex knows a preprint by; an old ID's subject class ("cond-mat.mes-hall") is not part of it. */
const arxivLookup = (id: string) => `10.48550/arxiv.${id.toLowerCase().replace(/^([a-z-]+)\.[a-z-]+\//, "$1/")}`;

function printedId(type: IdKind, id: string): PrintedId {
  switch (type) {
    case "doi": {
      const arxiv = ARXIV_DOI.exec(id)?.[1];
      return { type, value: id, lookup: arxiv ? arxivLookup(arxiv) : id.toLowerCase() };
    }
    case "arxiv": return { type, value: id, lookup: arxivLookup(id) };
    case "pmid": return { type, value: id, lookup: `pmid:${id}` };
    case "pmcid": return { type, value: `PMC${id}`, lookup: `pmcid:${id}` };
    case "openalex": return { type, value: id.toUpperCase(), lookup: id.toUpperCase() };
  }
}

/** A DOI without the punctuation that follows it; a ")" or "]" that closes one inside the DOI stays. */
function trimDoi(raw: string): string {
  const open = { ")": raw.split("(").length - raw.split(")").length, "]": raw.split("[").length - raw.split("]").length };
  let end = raw.length;
  for (; end > 0; end--) {
    const c = raw[end - 1]!;
    if (c === ")" || c === "]") {
      if (open[c] >= 0) break;
      open[c]++;
    } else if (!".,;:".includes(c)) break;
  }
  return raw.slice(0, end);
}

/** What publishers' links add after a DOI: "/full", "/pdf", ".pdf", ".full.pdf", a closing "/". */
const LINK_ENDING = /(?:\/(?:full(?:\/html|text|-text)?|fulltext\.html|pdf|epdf|abstract|epub|html|meta)|(?:\.(?:full|abstract))?\.pdf(?:\+html)?|\.(?:full|abstract|full-text))?\/?$/i;
/** bioRxiv's and medRxiv's links also add the version. */
const RXIV_VERSION = /^(10\.(?:1101|64898)\/[\d.]+)v\d+$/i;

function withoutLinkEnding(doi: string): string {
  return doi.replace(LINK_ENDING, "").replace(RXIV_VERSION, "$1");
}

/** A DOI from a link, percent-decoded; null when it doesn't decode. */
function decodeDoi(doi: string): string | null {
  try {
    return trimDoi(decodeURIComponent(doi).split(/\s/)[0]!);
  } catch {
    return null;
  }
}

/** Where the URL or the "doi:" that leads up to an ID begins, given the text before the ID; its length when there is none. */
function leadIn(before: string): { at: number; url: string } {
  const from = Math.max(before.lastIndexOf(" "), before.lastIndexOf("<"), before.lastIndexOf('"')) + 1;
  const token = before.slice(from);
  let at = token.search(/https?:\/\/|www\.|\.[a-z]{2,10}\//i);
  if (at >= 0) {
    while (at > 0 && /[a-z\d.-]/i.test(token[at - 1]!)) at--;   // the "dx.doi" of "dx.doi.org/"
    return { at: from + at, url: token.slice(at) };
  }
  const label = /\bdoi ?:? ?$/i.exec(before.slice(-6));
  return { at: before.length - (label?.[0].length ?? 0), url: "" };
}

/** Words that only introduce an ID ("doi:", "Available from:") or name nothing ("et al., vol."). */
const NOT_WORDS = /(?<!\p{L})(?:doi|pmid|pmcid|arxiv|openalex|preprint|available|retrieved|accessed|online|at|from|url|https?|www|org|et|al|vol|no|pp)(?!\p{L})/giu;

/**
 * The IDs a reference prints (DOIs first, each once, at most MAX_IDS) and its text without any ID; text is "" when fewer
 * than two real words are left. The IDs come out because the matcher would read them as words, years and page numbers
 * ("10.1016/j.x.2020.105949"). "arXiv" stays in the text: it tells the matcher that the preprint is the version cited.
 */
export function splitReference(ref: string): { ids: PrintedId[]; text: string } {
  let text = plainMarks(ref).replace(/\s+/g, " ").trim();
  const found: PrintedId[] = [];
  // Each ID leaves with the URL or label around it.
  const take = (re: RegExp, type: IdKind) => {
    let kept = "", at = 0;
    for (const m of text.matchAll(re)) {
      if (m.index < at) continue;
      const before = text.slice(at, m.index + (m[0].startsWith("/") ? 1 : 0));
      const lead = leadIn(before);
      const inUrl = !!lead.url || /^[a-z.]+\//i.test(m[0]);
      let end = m.index + m[0].length;
      let id: string;
      let orElse: string | undefined;
      if (type === "doi") {
        // In a URL, "?utm_source=..." and "#abstract" are the link's, as is "&type=printable" when the DOI is itself a parameter.
        const cut = inUrl ? m[0].search(lead.url.includes("?") ? /[?#&]/ : /[?#]/) : -1;
        id = trimDoi(cut < 0 ? m[0] : m[0].slice(0, cut));
        if (cut < 0) end = m.index + id.length;
        id = id.replace(" ", "");
        if (inUrl) {
          id = decodeDoi(id) ?? id;
          const shorter = withoutLinkEnding(id);
          if (shorter !== id) orElse = shorter;
        }
        // "10.1016%2Fj.x" outside a link, or in one that doesn't decode, is no DOI.
        if (!/^10\.\d+\/./.test(id)) continue;
      } else {
        id = m.slice(1).find((g) => g !== undefined)!;
        if (inUrl) end += /^[^\s<>"]*/.exec(text.slice(end))![0].length;
      }
      found.push({ ...printedId(type, id), ...(orElse ? { orElse } : {}) });
      kept += `${before.slice(0, lead.at)} ${type === "arxiv" || /^10\.48550\/arxiv\./i.test(id) ? "arXiv" : ""} `;
      at = end;
    }
    text = kept + text.slice(at);
  };
  take(DOI, "doi");
  for (const { type, re } of PRINTED) take(re, type);
  if (!found.length) {
    for (const { type, re } of BARE) {
      const m = text.match(re);
      if (m) return { ids: [printedId(type, m[1]!)], text: "" };
    }
  }
  const seen = new Set<string>();
  const ids = found.filter((id) => !seen.has(id.lookup) && seen.add(id.lookup)).slice(0, MAX_IDS);
  text = text.replace(/\s+/g, " ").trim();
  return { ids, text: ids.length && countWords(text.replace(NOT_WORDS, " ")) < 2 ? "" : text };
}

// ---------------------------------------------------------------------------
// The reference checker's answer
// ---------------------------------------------------------------------------

/** What the checker reads of a work: what the matcher scores, Jev's card and the answer show. */
const CHECK_SELECT = "id,doi,display_name,publication_year,type,authorships,primary_location,cited_by_count,is_retracted,is_pulled";

/** Jev's probability from which a work is the one cited, and from which it may be (the bands of references.ts). */
const FOUND_P = 0.7;
const UNCERTAIN_P = 0.5;
/**
 * How sure Jev must be, on its own, that a printed ID's work is not the one described: "none of these" at this
 * probability, or another printed ID's work picked at it. On 661 development references (oxjob #3401) right DOIs scored
 * up to 0.77 on "none"; DOIs swapped on purpose scored 0.84, then 0.91 and up.
 */
const SURE_P = 0.9;

export const CREDITS_TEXT_SEARCHED = 10;
const CREDITS_ID_COMPARED = 1;

export type CheckStatus = "found" | "uncertain" | "not_found" | "error";
export type IdentifierStatus = "match" | "mismatch" | "not_found" | "uncertain" | "not_compared";

export type Difference = "title" | "authors" | "year";

export interface CheckedIdentifier {
  type: IdKind;
  value: string;
  status: IdentifierStatus;
  /** The work this ID belongs to; null only on not_found. */
  work_id: string | null;
  work: WorkCard | null;
}

export interface CheckedReference {
  raw_reference_string: string;
  status: CheckStatus;
  matched_on: "identifier" | "text" | null;
  match_probability: number | null;
  work_id: string | null;
  work: WorkCard | null;
  /** What the reference prints otherwise than `work` has it; [] when there is no work, or nothing was compared with it. */
  differences: Difference[];
  identifiers: CheckedIdentifier[];
  text_searched: boolean;
  note?: string;
}

const MAX_AUTHORS = 10;

type WorkCard = ReturnType<typeof workCard>;
function workCard(w: any) {
  const authorships: any[] = Array.isArray(w.authorships) ? w.authorships : [];
  return {
    id: w.id as string,
    doi: (w.doi ?? null) as string | null,
    title: (w.display_name ?? null) as string | null,
    publication_year: (w.publication_year ?? null) as number | null,
    authors: authorships.slice(0, MAX_AUTHORS).map((a) => a?.author?.display_name ?? a?.raw_author_name).filter(Boolean) as string[],
    source: (w.primary_location?.source?.display_name ?? w.primary_location?.raw_source_name ?? null) as string | null,
    is_retracted: w.is_retracted === true,
    is_pulled: w.is_pulled === true,
  };
}

/** The work an ID belongs to; null when OpenAlex has none, or the ID can't be one. */
async function lookUp(client: OpenAlexClient, id: PrintedId): Promise<any | null> {
  try {
    return await client.get(workPath(id.lookup), { select: CHECK_SELECT });
  } catch (e) {
    if ((e instanceof OpenAlexError && (e.status === 404 || e.status === 400)) || e instanceof InvalidIdError) return null;
    throw e;
  }
}

/** Whether two titles are one, or one is the other's main title ("Deep learning" and "Deep learning: a review"). */
export function sameTitle(a: string | null | undefined, b: string | null | undefined): boolean {
  const key = (s: string) => titleWords(s.replace(/<\/?[a-z]{1,6}>/gi, "")).join("");
  const main = (s: string) => {
    const at = s.search(/[:?：？]|\s[–—-]\s|\.\s/);
    return at < 0 ? "" : key(s.slice(0, at));
  };
  const [ka, kb] = [key(a ?? ""), key(b ?? "")];
  return !!ka && !!kb && (ka === kb || ka === main(b!) || kb === main(a!));
}

const ABOUT_TYPES = new Set(["book-review", "peer-review", "erratum"]);
const REVIEW_TITLE = /^\W*(?:book reviews?\b|reviews? ?(?:of\b|:))/i;
/**
 * "Retracted: ..." is not here: it usually heads the retracted article's own record, which is the work cited. Nor is IEEE's
 * "Notice of Retraction: ...", for the same reason.
 */
const NOTICE_TITLE = /^\W*(?:retraction(?: notice| note)?(?: to\b| for\b| of\b|:| ?[-–—]|$)|withdrawal notice\b|(?:publisher|author)(?:['’]s)? correction\b|corrections?(?: to\b|:|$)|errat(?:um|a)\b|corrigend(?:um|a)\b|addendum\b|(?:editorial )?expression of concern\b)/i;
/** How a citation says it cites a review; not any "review", which journals and publishers have in their names. */
const REVIEW_WORDS = /book reviews?(?!\p{L})|(?:^|[.:;,([“"] ?)rev(?:iews?|\.) of(?!\p{L})|\[[^[\]]{0,40}review|\(review\)|(?<!\p{L})(?:reviews?:|reviewed|review essay|review for|rezension|recensi[oó]n|recensione|rese[nñ]a|compte rendu)(?!\p{L})/giu;
const NOTICE_WORDS = /(?<!\p{L})(?:errat(?:um|a)|corrigend(?:um|a)|corrections?|retraction|withdrawal|addendum|expression of concern)(?!\p{L})/giu;

/** Whether a citation prints a work's whole title. */
function printsTitle(citation: string, w: any): boolean {
  const words = (s: string) => ` ${titleWords(s).join(" ")} `;
  return words(citation).includes(words(String(w.display_name ?? "")));
}

/**
 * Whether a work is only about the one the citation describes: a review of it, or an erratum or a retraction notice, which
 * OpenAlex may hold without the work itself. Not when the citation says that it cites the review or the notice, in words
 * beyond those of the title under review, nor, for a review, when it names the journal the review is in, as no citation
 * of the book does. A notice is in the journal of the article it is about, so there the journal says nothing.
 */
export function isAboutTheWork(citation: string, w: any): boolean {
  const title = String(w.display_name ?? "");
  const notice = NOTICE_TITLE.test(title);
  if (!notice && !ABOUT_TYPES.has(w.type) && !REVIEW_TITLE.test(title)) return false;
  // A title that says what it is, printed in full: "Review of particle physics", "A Review of: ...", "Erratum: ...".
  if ((notice || /^\W*(?:a )?(?:book )?review/i.test(title)) && printsTitle(citation, w)) return false;
  const count = (s: string) => (s.match(notice || w.type === "erratum" ? NOTICE_WORDS : REVIEW_WORDS) ?? []).length;
  if (count(citation) > count(title.replace(NOTICE_TITLE, "").replace(REVIEW_TITLE, ""))) return false;
  const venue = w.primary_location?.source?.display_name ?? w.primary_location?.raw_source_name ?? null;
  return notice || venueCoverage(citation, venue, title) <= 0.5;
}

const round = (p: number) => Number(p.toFixed(2));

const NOT_FOUND = "Not found in OpenAlex. OpenAlex doesn't hold every work, so a real reference can be missing from it.";
const CANT_TELL = "There is too little to go on to say whether this is the work described: compare them yourself.";
const ABOUT_THE_WORK = "This is a review of the work described, or a notice about it, not the work itself, which may be missing from OpenAlex.";
const NO_JEV = "The check that compares a reference with a work didn't answer, so this match is unconfirmed: compare them yourself or try again.";
export const COULD_NOT_CHECK = "This reference couldn't be checked and wasn't charged. Send it again.";

/** An answer for a reference that couldn't be checked. What its IDs are is part of what we don't know, so none is listed. */
export function checkError(ref: string, note = COULD_NOT_CHECK): CheckedReference {
  return { raw_reference_string: ref, status: "error", matched_on: null, match_probability: null, work_id: null, work: null, differences: [], identifiers: [], text_searched: false, note };
}

/** Years this far apart are a difference; a preprint and its article, or online and print, are often one apart. */
const YEARS_APART = 2;
/** A shorter title is printed by chance ("Deep learning" within another title), so it doesn't make a missed work a candidate. */
const TITLE_WORDS = 4;

/**
 * Checks one reference, and says what it costs the caller: CREDITS_TEXT_SEARCHED when its text was searched,
 * CREDITS_ID_COMPARED when Jev compared a printed ID's work with it and no search was needed, otherwise nothing. Throws
 * when a lookup or every search fails; the caller reports that reference as an error.
 *
 * A work is `found` when Jev picks it, neither its title nor its authors are different from those printed, and Jev is sure
 * enough: FOUND_P, or UNCERTAIN_P when title and authors are both the same.
 */
export async function checkReference(client: OpenAlexClient, ref: string, judge: SameWorkJudge, compare: RecordComparer): Promise<{ result: CheckedReference; credits: number }> {
  const { ids, text } = splitReference(ref);
  const printed: Array<{ id: PrintedId; work: any | null }> = [];
  for (const asPrinted of ids) {
    let id = asPrinted;
    let work = await lookUp(client, id);
    if (!work && id.orElse) {
      const shorter = printedId("doi", id.orElse);
      work = await lookUp(client, shorter);
      if (work) id = shorter;
    }
    // A DOI printed bare and again inside a publisher's link is one ID.
    if (!printed.some((x) => x.id.lookup === id.lookup)) printed.push({ id, work });
  }
  const works = [...new Map(printed.filter((x) => x.work).map((x) => [x.work.id, x.work])).values()];

  // Each work's title and authors against those printed, asked once a work; null when Jev didn't answer.
  const asked = new Map<string, Promise<RecordComparison | null>>();
  const compared = new Map<string, RecordComparison | null>();
  const compareWith = (w: any): Promise<RecordComparison | null> => {
    let answer = asked.get(w.id);
    if (!answer) {
      const { title, authors, publication_year: year, source: venue } = workCard(w);
      answer = compare(ref.trim(), { title, authors, year, venue }).then((c) => { compared.set(w.id, c); return c; });
      asked.set(w.id, answer);
    }
    return answer;
  };
  const differs = (c: RecordComparison) => c.title === "different" || c.authors === "different";
  const sureEnough = (p: number, c: RecordComparison) => p >= FOUND_P || (p >= UNCERTAIN_P && c.title === "same" && c.authors === "same");
  const year = extractYear(text);
  const differences = (w: any): Difference[] => {
    const c = compared.get(w.id);
    if (!c) return [];
    const yearsApart = year !== null && w.publication_year != null && Math.abs(w.publication_year - year) >= YEARS_APART;
    return [...(["title", "authors"] as const).filter((k) => c[k] === "different"), ...(yearsApart ? ["year" as const] : [])];
  };

  const answer = (status: Exclude<CheckStatus, "error">, a: {
    work?: any; on?: "identifier" | "text"; p?: number; idStatus: (work: any) => IdentifierStatus; searched?: boolean; credits?: number; note?: string;
  }) => {
    const work = a.work ?? null;
    const identifiers = printed.map(({ id, work: w }): CheckedIdentifier => ({
      type: id.type, value: id.value, status: w ? a.idStatus(w) : "not_found", work_id: w?.id ?? null, work: w ? workCard(w) : null,
    }));
    const different = work ? differences(work) : [];
    const retitled = (i: CheckedIdentifier) => {
      const c = i.status === "uncertain" && compared.get(i.work_id!);
      return !!c && c.title === "different" && c.authors === "same";
    };
    const DIFFERENCE_NOTES: Record<Difference, string> = {
      title: "The title printed isn't this work's title.",
      authors: "None of the authors printed is an author of this work.",
      year: `The year printed is ${year}, this work's is ${work?.publication_year}.`,
    };
    const explained = a.note === CANT_TELL && different.some((d) => d !== "year");
    const notes = [
      ...identifiers.filter((i) => i.status === "not_found").map((i) => `The printed ${ID_LABEL[i.type]} ${i.value} isn't in OpenAlex.`),
      ...identifiers.filter((i) => i.status === "mismatch").map((i) => `The printed ${ID_LABEL[i.type]} ${i.value} belongs to a different work.`),
      ...different.map((d) => DIFFERENCE_NOTES[d]),
      ...identifiers.filter(retitled).map((i) => `The printed ${ID_LABEL[i.type]} belongs to a work by the same authors under another title: a retitled version of this one, or not the work described.`),
      explained ? "" : a.note ?? "",
    ];
    const note = notes.filter(Boolean).join(" ");
    const result: CheckedReference = {
      raw_reference_string: ref, status, matched_on: work ? a.on! : null, match_probability: work ? a.p ?? null : null,
      work_id: work?.id ?? null, work: work ? workCard(work) : null, differences: different, identifiers, text_searched: !!a.searched, ...(note ? { note } : {}),
    };
    return { result, credits: a.credits ?? 0 };
  };

  if (!text || !/[\p{L}\p{N}]/u.test(text)) {
    const several = works.length > 1 ? "The printed IDs belong to different works; this is the first." : "";
    return works.length
      ? answer("found", { work: works[0], on: "identifier", idStatus: () => "not_compared", note: several })
      : answer("not_found", { idStatus: () => "not_compared", note: NOT_FOUND });
  }

  // Probabilities are rounded where they come in, so the number a caller sees is the one every threshold was held to.
  const ask: SameWorkJudge = async (...args) => {
    const a = await judge(...args);
    return a && { ...a, p: round(a.p), ...(a.none === undefined ? {} : { none: round(a.none) }) };
  };
  /** A printed ID's work that isn't the answer's: the wrong ID only when the comparison says so too, never on a title that is the same. */
  const wrongId = (w: any, anotherFound: boolean): boolean => {
    const c = compared.get(w.id);
    return !!c && c.title !== "same" && (c.authors === "different" || anotherFound);
  };

  let none = 0;
  let same: SameWorkAnswer | null = null;
  /** The printed ID's work that Jev picked although its title or authors are different. */
  let doubtful: any = null;
  if (works.length) {
    // Most references print one ID, the right one: its work is compared while Jev is still picking.
    [same] = await Promise.all([ask(text, year, works), compareWith(works[0])]);
    if (!same) return answer("uncertain", { work: works[0], on: "identifier", idStatus: () => "not_compared", note: NO_JEV });
    if (same.picked && same.p >= UNCERTAIN_P) {
      const { p } = same;
      const work = works[same.best]!;
      const c = await compareWith(work);
      if (!c) return answer("uncertain", { work, on: "identifier", p, idStatus: () => "not_compared", note: NO_JEV });
      if (differs(c)) doubtful = work;
      else {
        const about = isAboutTheWork(text, work);
        const found = sureEnough(p, c) && !about;
        const suspect = (w: any) => found && p >= SURE_P && w.id !== work.id && !sameTitle(w.display_name, work.display_name);
        await Promise.all(works.filter(suspect).map(compareWith));
        return answer(found ? "found" : "uncertain", {
          work, on: "identifier", p, credits: CREDITS_ID_COMPARED, note: about ? ABOUT_THE_WORK : found ? "" : CANT_TELL,
          idStatus: (w) => (w.id === work.id ? (found ? "match" : "uncertain") : suspect(w) && wrongId(w, true) ? "mismatch" : "uncertain"),
        });
      }
    }
    none = same.none ?? 0;
  }

  const m = await matchFreeText(client, text, CHECK_SELECT, ask);
  // A miss counts as one only when every search ran and Jev answered.
  if (!m.work && m.jev !== "unknown" && (m.search_failed || m.jev === "unavailable")) return { result: checkError(ref), credits: 0 };

  // Only Jev can say "found": the matcher's fallback, a title score, is a "maybe".
  const byJev = m.matcher === "jev";
  const [c] = await Promise.all([m.work && byJev ? compareWith(m.work) : null, ...works.map(compareWith)]);
  const about = !!m.work && isAboutTheWork(text, m.work);
  const found = !!c && !differs(c) && sureEnough(m.match_p!, c) && !about;
  const idStatus = (w: any): IdentifierStatus => {
    if (w.id === m.work?.id) return found ? "match" : "uncertain";
    if (m.work && sameTitle(w.display_name, m.work.display_name)) return "uncertain";   // two records of one work
    // Jev may lean to the same group's other paper, whose ID was pasted: then its title is what gives it away.
    const against = none >= SURE_P || (found && (none >= UNCERTAIN_P || compared.get(w.id)?.title === "different"));
    return against && wrongId(w, found) ? "mismatch" : "uncertain";
  };
  const searched = { searched: true, credits: CREDITS_TEXT_SEARCHED, idStatus };
  if (m.work && (found || !doubtful || !c)) {
    const p = byJev ? m.match_p : undefined;
    return answer(found ? "found" : "uncertain", {
      ...searched, work: m.work, on: "text", p, credits: c ? CREDITS_TEXT_SEARCHED : 0,
      note: found ? "" : about ? ABOUT_THE_WORK : c ? CANT_TELL : NO_JEV,
    });
  }
  if (doubtful) return answer("uncertain", { ...searched, work: doubtful, on: "identifier", p: same!.p, note: isAboutTheWork(text, doubtful) ? ABOUT_THE_WORK : CANT_TELL });
  // A real work cited with the wrong authors, or under a name the record lacks: Jev picks none, but its title is printed.
  if (m.closest && countWords(String(m.closest.display_name ?? "")) >= TITLE_WORDS && printsTitle(text, m.closest)) {
    const closest = await compareWith(m.closest);
    if (!closest || closest.title === "same") {
      return answer("uncertain", {
        ...searched, work: m.closest, on: "text", p: m.match_p, credits: closest ? CREDITS_TEXT_SEARCHED : 0,
        note: !closest ? NO_JEV : isAboutTheWork(text, m.closest) ? ABOUT_THE_WORK : CANT_TELL,
      });
    }
  }
  // Nothing found, but a printed ID's work was not ruled out: it is the best candidate there is.
  const candidate = same && [works[same.best], ...works].find((w) => idStatus(w) === "uncertain");
  if (candidate) {
    const known = !!compared.get(candidate.id);
    return answer("uncertain", {
      ...searched, work: candidate, on: "identifier", p: candidate === works[same!.best] ? same!.p : undefined,
      credits: known ? CREDITS_TEXT_SEARCHED : 0, note: known ? CANT_TELL : NO_JEV,
    });
  }
  if (m.jev === "unknown") return answer("uncertain", { ...searched, note: "OpenAlex has works like this one, but there is too little to go on to say whether one of them is it." });
  return answer("not_found", { ...searched, note: NOT_FOUND });
}
