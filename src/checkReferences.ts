/**
 * One reference against OpenAlex (oxjob #3401). Two callers share it: the connector's resolve_references
 * (resolveReference) and the reference checker behind POST /references/check (checkReference). Both match free text
 * with references.ts and Jev (sameWork.ts). They differ on a reference that prints an ID: resolveReference trusts the
 * ID, checkReference also asks whether the rest of the reference describes that work.
 */
import { OpenAlexError, type OpenAlexClient } from "./openalex";
import { arxivDoi, InvalidIdError, shortId, workPath } from "./ids";
import { matchFreeText, type FreeTextMatch } from "./references";
import type { SameWorkAnswer, SameWorkJudge } from "./sameWork";
import { extractDoi, extractYear } from "./text";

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
export type ResolvedReference = { input: string; work?: any } & Partial<Omit<FreeTextMatch, "matched_on" | "work">> & { matched_on?: "doi" | "id" | "title" };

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
  return { input, ...(await matchFreeText(client, input, select, judge)) };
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
 * Jev's probability of "none" from which a printed ID's work is not the one described, whatever the search finds. On 661
 * development references (oxjob #3401) the 240 given another reference's DOI scored 0.84 or more; the right DOIs Jev
 * didn't confirm, mostly on references that print no title, scored 0.60 to 0.77.
 */
const NONE_P = 0.8;

export interface PrintedId { kind: IdKind; value: string }

const ID_LABEL: Record<IdKind, string> = { doi: "DOI", pmid: "PMID", pmcid: "PMCID", arxiv: "arXiv ID", openalex: "OpenAlex ID" };

/** IDs other than DOIs as references print them, URL forms included; group 1 or 2 is the ID. */
const PRINTED: Array<{ kind: IdKind; re: RegExp; lookup: (id: string) => string }> = [
  { kind: "arxiv", re: /(?:https?:\/\/)?(?:www\.|export\.)?\barxiv(?:\.org\/(?:abs|pdf)\/|:\s*|\s+)(\d{4}\.\d{4,5}|[a-z][a-z-]*(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?(?:\.pdf)?/gi, lookup: (id) => `arxiv:${id}` },
  { kind: "pmid", re: /(?:https?:\/\/)?(?:www\.)?(?:pubmed\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pubmed)\/(\d{1,9})\b\/?|\bPMID:?\s*(\d{1,9})\b/gi, lookup: (id) => `pmid:${id}` },
  { kind: "pmcid", re: /(?:https?:\/\/\S*\/)?\b(?:PMCID:?\s*)?PMC:?\s?(\d{3,9})\b\/?/gi, lookup: (id) => `pmcid:${id}` },
  { kind: "openalex", re: /(?:https?:\/\/openalex\.org\/(?:works\/)?|\bopenalex:\s*)(W\d+)\b/gi, lookup: (id) => id },
];

/** Words that only introduce an ID ("doi:", "Available from:"); what is left without them is the reference's text. */
const ID_WORDS = /\b(?:doi|pmid|pmcid|arxiv|openalex|available|at|from|url)\b/gi;

/**
 * The ID a reference prints (a DOI before any other) and its text without any ID; text is "" when there is only an ID.
 * The IDs come out because the matcher would read them as words, years and page numbers ("10.1016/j.x.2020.105949").
 * "arXiv" stays in the text: it tells the matcher that the preprint is the version cited.
 */
export function splitReference(ref: string): { id: PrintedId | null; text: string } {
  const input = ref.trim();
  let id: PrintedId | null = null;
  let text = input;
  for (let doi = extractDoi(text); doi; doi = extractDoi(text)) {
    id ??= { kind: "doi", value: doi };
    const at = text.indexOf(doi);
    // The resolver or publisher URL, or the "doi:", that the DOI ends.
    const before = text.slice(0, at).replace(/(?:https?:\/\/|www\.|doi)\S*$|\bdoi:?\s*$/i, "");
    text = `${before} ${/^10\.48550\/arxiv\./i.test(doi) ? "arXiv" : ""} ${text.slice(at + doi.length)}`;
  }
  const bare = id ? null : bareIdKind(input);
  if (bare) return { id: { kind: bare, value: input }, text: "" };
  for (const { kind, re, lookup } of PRINTED) {
    text = text.replace(re, (_m, a?: string, b?: string) => {
      id ??= { kind, value: lookup((a ?? b)!) };
      return kind === "arxiv" ? " arXiv " : " ";
    });
  }
  text = text.replace(/\s+/g, " ").trim();
  const words = text.replace(/^(\[\d+\]|\d{1,3}[.)])(\s+|$)/, "").replace(ID_WORDS, " ");
  return { id, text: !id || /[\p{L}\p{N}]/u.test(words) ? text : "" };
}

export type CheckStatus = "found" | "uncertain" | "id_mismatch" | "not_found" | "error";

export interface CheckedReference {
  raw_reference_string: string;
  status: CheckStatus;
  match_probability: number | null;
  matched_on: IdKind | "text" | null;
  work_id: string | null;
  work: ReturnType<typeof workCard> | null;
  is_retracted: boolean;
  is_pulled: boolean;
  /** On id_mismatch only: the different work the printed ID belongs to. */
  id_work?: ReturnType<typeof workCard> & { is_retracted: boolean; is_pulled: boolean };
  note?: string;
}

const MAX_AUTHORS = 10;

function workCard(w: any) {
  const authorships: any[] = Array.isArray(w.authorships) ? w.authorships : [];
  return {
    id: w.id as string,
    doi: (w.doi ?? null) as string | null,
    title: (w.display_name ?? null) as string | null,
    publication_year: (w.publication_year ?? null) as number | null,
    authors: authorships.slice(0, MAX_AUTHORS).map((a) => a?.author?.display_name ?? a?.raw_author_name).filter(Boolean) as string[],
    source: (w.primary_location?.source?.display_name ?? w.primary_location?.raw_source_name ?? null) as string | null,
  };
}

const flags = (w: any) => ({ is_retracted: w?.is_retracted === true, is_pulled: w?.is_pulled === true });

function result(ref: string, status: CheckStatus, work: any | null, matchedOn: IdKind | "text", p?: number, note?: string): CheckedReference {
  return {
    raw_reference_string: ref,
    status,
    match_probability: work && p !== undefined ? Number(p.toFixed(2)) : null,
    matched_on: work ? matchedOn : null,
    work_id: work?.id ?? null,
    work: work ? workCard(work) : null,
    ...flags(work),
    ...(note ? { note } : {}),
  };
}

/** The work an ID belongs to; null when OpenAlex has none, or the ID can't be one. */
async function lookUp(client: OpenAlexClient, id: PrintedId): Promise<any | null> {
  try {
    return await client.get(workPath(id.value), { select: CHECK_SELECT });
  } catch (e) {
    if ((e instanceof OpenAlexError && e.status === 404) || e instanceof InvalidIdError) return null;
    throw e;
  }
}

/** The matcher's verdict as a status. Only Jev can say `found`: its fallback, a title score, is a "maybe". */
function textStatus(m: FreeTextMatch): "found" | "uncertain" | "not_found" {
  if (!m.work) return "not_found";
  return m.matcher === "jev" && m.match !== "uncertain" ? "found" : "uncertain";
}

const NOT_FOUND = "Not found in OpenAlex. OpenAlex doesn't hold every work, so a real reference can be missing from it.";
const TOO_LITTLE = "The reference has too little text to confirm that its printed ID is right: compare them yourself.";
const NO_JEV = "The check that compares a reference with a work didn't answer, so this match is unconfirmed: compare them yourself or try again.";

/**
 * Checks one reference. `searched` says whether its text was searched, which is what the caller pays for. Throws when
 * OpenAlex fails; the caller reports that reference as an error.
 */
export async function checkReference(client: OpenAlexClient, ref: string, judge: SameWorkJudge): Promise<{ result: CheckedReference; searched: boolean }> {
  const { id, text } = splitReference(ref);
  let idWork: any | null = null;
  let same: SameWorkAnswer | null = null;
  let idMissing = "";
  if (id) {
    idWork = await lookUp(client, id);
    if (!idWork) {
      idMissing = `The printed ${ID_LABEL[id.kind]} isn't in OpenAlex.`;
      if (!text) return { result: result(ref, "not_found", null, id.kind, undefined, `${idMissing} ${NOT_FOUND}`), searched: false };
    } else {
      if (!text) return { result: result(ref, "found", idWork, id.kind), searched: false };
      same = await judge(text, extractYear(text), [idWork]);
      if (!same) return { result: result(ref, "uncertain", idWork, id.kind, undefined, NO_JEV), searched: false };
      if (same.picked && same.p >= UNCERTAIN_P) {
        return { result: result(ref, same.p >= FOUND_P ? "found" : "uncertain", idWork, id.kind, same.p), searched: false };
      }
    }
  }
  const m = await matchFreeText(client, text, CHECK_SELECT, judge);
  const status = textStatus(m);
  if (idWork && m.work?.id !== idWork.id) {
    // Jev not picking the ID's work can also mean it can't tell, so a mismatch needs a confirmed other work or a clear "none".
    if (status !== "found" && (same?.none ?? 0) < NONE_P) {
      return { result: result(ref, "uncertain", idWork, id!.kind, same?.p, TOO_LITTLE), searched: true };
    }
    const note = `The printed ${ID_LABEL[id!.kind]} belongs to a different work (id_work). `
      + (status === "found" ? "work is the one the text describes."
        : m.work ? "work may be the one the text describes; compare them yourself."
        : "The work the text describes was not found in OpenAlex.");
    return { result: { ...result(ref, "id_mismatch", m.work, "text", m.match_p, note), id_work: { ...workCard(idWork), ...flags(idWork) } }, searched: true };
  }
  const note = [idMissing, status === "not_found" ? NOT_FOUND : m.matcher === "heuristic" ? NO_JEV : ""].filter(Boolean).join(" ");
  return { result: result(ref, status, m.work, "text", m.match_p, note), searched: true };
}
