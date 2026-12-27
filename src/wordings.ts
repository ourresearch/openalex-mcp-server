/**
 * Several keyword wordings of one need, joined by OR into one search (search_works `queries`, oxjob #2866). In a blind
 * test on 180 real searches, ten varied wordings in one request beat semantic search, for the price of one search.
 *
 * The API refuses the whole request when any part of it can't be read, so each wording is cleaned on its own and one
 * that would sink the others is dropped and reported. Pure, unit-tested.
 */

/** Longest joined search's canonical OQL that is echoed back; past it only the reproduce_url is (it reruns the search). */
export const MAX_JOINED_OQL_ECHO = 1500;

export interface JoinedWordings {
  query: string;
  /** How many wordings `query` holds (repeats count once). */
  used: number;
  dropped: Array<{ wording: string; why: string }>;
}

const TOKEN = /"[^"]*"(?:~\d+)?|[()]|[^\s()"]+/g;
const isBinary = (t: string | undefined) => t === "AND" || t === "OR";
const isOperator = (t: string | undefined) => isBinary(t) || t === "NOT";
/** Can this token end a term (a word, a phrase, a closed group)? */
const endsTerm = (t: string | undefined) => t !== undefined && t !== "(" && !isOperator(t);
/** Can this token start a term? */
const startsTerm = (t: string | undefined) => t !== undefined && t !== ")" && !isOperator(t);

/** Lower-case and/or/not between two terms become operators; the rest stay words. */
function raiseOperators(tokens: string[]): string[] {
  const out: string[] = [];
  tokens.forEach((t, i) => {
    const prev = out[i - 1];
    const next = tokens[i + 1];
    const between = /^(?:and|or)$/.test(t) ? endsTerm(prev) && (startsTerm(next) || next === "NOT")
      : t === "not" ? (endsTerm(prev) || isBinary(prev)) && startsTerm(next)
      : false;
    out.push(between ? t.toUpperCase() : t);
  });
  return out;
}

/** Why the API couldn't read these tokens (or would match nearly everything), or null when they are fine. */
function problem(tokens: string[]): string | null {
  if (!tokens.length) return "empty";
  let depth = 0;
  for (const t of tokens) {
    if (t === "(") depth++;
    else if (t === ")" && --depth < 0) break;
  }
  if (depth !== 0) return "unbalanced parentheses";
  // a wording that only excludes matches nearly every work, and would swamp the others
  if (isOperator(tokens.find((t) => t !== "("))) return "starts with an operator";
  if (isOperator(tokens[tokens.length - 1])) return "ends with an operator";
  for (let i = 0; i < tokens.length; i++) {
    const [t, next] = [tokens[i], tokens[i + 1]];
    if (t === "(" && next === ")") return "empty parentheses";
    if ((t === "(" && isBinary(next)) || (isOperator(t) && (next === ")" || isBinary(next))) || (t === "NOT" && next === "NOT")) {
      return "an operator without a term beside it";
    }
  }
  if (tokens.some((t) => /[\p{L}\p{N}][*?]+[\p{L}\p{N}]/u.test(t))) return "a wildcard inside a word";
  return null;
}

/** One wording, cleaned, or why it can't be used. */
function cleanWording(raw: string): { wording: string } | { why: string } {
  // commas separate filters in the API's filter syntax
  const s = raw.replace(/[“”]/g, '"').replace(/,/g, " ").replace(/\s+/g, " ").trim();
  if ((s.match(/"/g)?.length ?? 0) % 2) return { why: "unbalanced quotes" };
  let tokens = (s.match(TOKEN) ?? [])
    // the stemmed search fields refuse wildcards, in phrases too, and match word endings anyway
    .map((t) => t.replace(/[*?]+(?![\p{L}\p{N}*?])/gu, ""))
    .filter((t) => t !== "" && !/^"\s*"/.test(t));
  if (tokens.some((t) => t === "(" || t === ")" || isOperator(t))) tokens = raiseOperators(tokens);
  const why = problem(tokens);
  return why ? { why } : { wording: tokens.join(" ").replace(/\( /g, "(").replace(/ \)/g, ")") };
}

/** Join wordings of one need as `(w1) OR (w2) OR ...`. Throws when none is usable. */
export function joinWordings(queries: string[]): JoinedWordings {
  const kept = new Map<string, string>();
  const dropped: JoinedWordings["dropped"] = [];
  for (const raw of queries) {
    const c = cleanWording(raw);
    if ("why" in c) dropped.push({ wording: raw.trim(), why: c.why });
    else if (!kept.has(c.wording.toLowerCase())) kept.set(c.wording.toLowerCase(), c.wording);
  }
  const used = [...kept.values()];
  if (!used.length) {
    const why = [...new Set(dropped.map((d) => d.why))].join("; ") || "empty";
    throw new Error(`None of the wordings in queries can be searched: ${why}.`);
  }
  return { query: used.length === 1 ? used[0]! : used.map((w) => `(${w})`).join(" OR "), used: used.length, dropped };
}
