import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server";
import { OpenAlexClient } from "../src/openalex";
import { joinWordings } from "../src/wordings";

// oxjob #2866: several keyword wordings of one need, joined by OR into one search.

/** The one wording left, cleaned. */
const clean = (w: string) => joinWordings([w]).query;
/** Why a wording is dropped, beside a good one. */
const why = (w: string) => joinWordings(["kelp", w]).dropped[0]?.why;

describe("joinWordings", () => {
  it("joins with OR, each wording in parentheses", () => {
    expect(joinWordings(["(a1 OR b1) AND c1", "d1 e1"])).toEqual({ query: "((a1 OR b1) AND c1) OR (d1 e1)", used: 2, dropped: [] });
  });
  it("tidies whitespace and commas, and keeps repeats once whatever their case", () => {
    expect(joinWordings(["  kelp,  forests ", "Kelp Forests", "urchin"])).toEqual({ query: "(kelp forests) OR (urchin)", used: 2, dropped: [] });
  });
  it("leaves one wording bare", () => {
    expect(joinWordings(["kelp", "KELP", ""])).toEqual({ query: "kelp", used: 1, dropped: [{ wording: "", why: "empty" }] });
  });
  it("raises lower-case operators only in a wording that is already Boolean", () => {
    expect(clean("(kelp or seaweed) and urchin")).toBe("(kelp OR seaweed) AND urchin");
    expect(clean("kelp AND urchin and not otter")).toBe("kelp AND urchin AND NOT otter");
    expect(clean("salt and pepper or not")).toBe("salt and pepper or not");
    expect(clean('"salt and pepper" AND kelp')).toBe('"salt and pepper" AND kelp');
    expect(clean("not kelp AND urchin")).toBe("not kelp AND urchin");
  });
  it("removes trailing wildcards, in phrases too", () => {
    expect(clean("crowdsourc* AND (vap* OR \"e-cig*\")")).toBe('crowdsourc AND (vap OR "e-cig")');
    expect(clean("what causes leprosy?")).toBe("what causes leprosy");
  });
  it("keeps proximity, curly quotes as straight, and parentheses inside quotes", () => {
    expect(clean('"kelp forest"~5 AND urchin')).toBe('"kelp forest"~5 AND urchin');
    expect(clean("“kelp forest” urchin")).toBe('"kelp forest" urchin');
    expect(clean('":(" AND kelp')).toBe('":(" AND kelp');
  });
  it("drops and reports what would sink the whole search", () => {
    expect(why("  ")).toBe("empty");
    expect(why("*")).toBe("empty");
    expect(why('"kelp forest')).toBe("unbalanced quotes");
    expect(why("(kelp OR urchin")).toBe("unbalanced parentheses");
    expect(why("kelp) OR (urchin")).toBe("unbalanced parentheses");
    expect(why("OR kelp")).toBe("starts with an operator");
    expect(why("(NOT kelp)")).toBe("starts with an operator");
    expect(why("kelp AND")).toBe("ends with an operator");
    expect(why("urchin AND (kelp OR)")).toBe("an operator without a term beside it");
    expect(why("urchin AND OR kelp")).toBe("an operator without a term beside it");
    expect(why("kelp AND ()")).toBe("empty parentheses");
    expect(why("wom?n health")).toBe("a wildcard inside a word");
  });
  it("throws, naming the problem, when none is left", () => {
    expect(() => joinWordings(['"kelp', "AND"])).toThrow("None of the wordings in queries can be searched: unbalanced quotes; starts with an operator.");
  });
});

async function connect(oql = "get works about kelp", results: any[] = []) {
  const get = vi.fn(async (_path: string, params: any = {}) => ({ meta: { count: 1, page: 1, per_page: 25, reranked: params.rerank === "true", x_query: { oql } }, results }));
  const client: any = { creditsUsed: 0, budgetNote: () => null, get };
  const server = createServer({ client, users: null, account: null } as any);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const call = async (args: Record<string, any>) => {
    const r = (await mcp.callTool({ name: "search_works", arguments: args })) as any;
    const text: string = r.content[0].text;
    return { isError: !!r.isError, text, body: r.isError ? null : JSON.parse(text) };
  };
  return { call, get };
}

describe("search_works queries", () => {
  it("with a limit, sends one reranked search and answers with counts, not the joined text", async () => {
    const { call, get } = await connect();
    const { body, text } = await call({ queries: ["kelp AND urchin", "seaweed grazing", "kelp AND"], from_year: 2020, limit: 25 });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]![1]).toMatchObject({
      filter: "title_abstract_keywords.search:(kelp AND urchin) OR (seaweed grazing),publication_year:>2019",
      sort: "relevance_score:desc", rerank: "true", per_page: 25,
    });
    expect(body).toMatchObject({ queries_used: 2, queries_dropped: [{ wording: "kelp AND", why: "ends with an operator" }], filter: "publication_year:>2019", reranked: true, oql: "get works about kelp" });
    expect("query" in body).toBe(false);
    expect(text).not.toContain("seaweed grazing");
  });
  it("alone, returns up to 200 titles in the API's order, not reranked, and all of them fit", async () => {
    const works = Array.from({ length: 200 }, (_, i) => ({ id: `https://openalex.org/W${1000 + i}`, display_name: i === 1 ? "Short" : "kelp ".repeat(100), publication_year: i === 2 ? null : 2020, is_retracted: i === 3 }));
    const { call, get } = await connect("get works about kelp", works);
    const { body } = await call({ queries: ["kelp AND urchin", "seaweed grazing", "kelp AND"], from_year: 2020 });
    expect(get).toHaveBeenCalledTimes(1);
    const sent = get.mock.calls[0]![1];
    expect(sent).toMatchObject({ sort: "relevance_score:desc", per_page: 200, page: 1 });
    expect("rerank" in sent).toBe(false);
    expect(sent.select).not.toMatch(/abstract|authorships/);
    expect(body).toMatchObject({ queries_used: 2, returned: 200, filter: "publication_year:>2019", list_note: expect.stringContaining("not ranked by a model") });
    expect(body.queries_dropped).toHaveLength(1);
    expect(body.reproduce_url).toBeTruthy();
    for (const k of ["next_page", "truncation_note", "reranked", "rerank_note"]) expect(k in body).toBe(false);
    expect(body.results).toHaveLength(200);
    expect(body.results[1]).toBe("W1001 | Short (2020)");
    expect(body.results[2]).toMatch(/^W1002 \| kelp .*…$/);
    expect(body.results[2].length).toBeLessThanOrEqual(210);
    expect(body.results[3]).toMatch(/\(2020\) \[RETRACTED\]$/);
  });
  it("keeps full records when the caller asks for a count, a page, the reranker, abstracts, a preview or another sort", async () => {
    const queries = ["kelp", "seaweed"];
    for (const [args, sent] of [
      [{ limit: 10 }, { per_page: 10, rerank: "true" }],
      [{ page: 2 }, { per_page: 25, page: 2, rerank: "true" }],
      [{ rerank: true }, { per_page: 25, rerank: "true" }],
      [{ rerank: false }, { per_page: 25 }],
      [{ include_abstracts: true }, { per_page: 25, rerank: "true" }],
      [{ preview: true }, { per_page: 10, rerank: "true" }],
      [{ sort: "cited_by_count" }, { per_page: 25, sort: "cited_by_count:desc" }],
    ] as Array<[any, any]>) {
      const { call, get } = await connect("get works about kelp", [{ id: "https://openalex.org/W1", display_name: "Kelp" }]);
      const { body } = await call({ queries, ...args });
      expect(get.mock.calls[0]![1]).toMatchObject(sent);
      expect(body.results[0]).toMatchObject({ title: "Kelp" });
      expect("list_note" in body).toBe(false);
    }
  });
  it("keeps query's own default limit and echo", async () => {
    const { call, get } = await connect("x".repeat(2000));
    const { body } = await call({ query: "kelp" });
    expect(get.mock.calls[0]![1].per_page).toBe(15);
    expect(body).toMatchObject({ query: "kelp", filter: "title_abstract_keywords.search:kelp", oql: "x".repeat(2000) });
    expect("queries_used" in body).toBe(false);
  });
  it("leaves out OQL over 1,500 characters and keeps the reproduce_url", async () => {
    const { call } = await connect("x".repeat(1501));
    const { body } = await call({ queries: ["kelp", "seaweed"] });
    expect(body.oql).toBeUndefined();
    expect(body.queries_dropped).toBeUndefined();
    expect(body.reproduce_url).toContain("x".repeat(1501));
  });
  it("refuses query, oql, other modes and a wrong number of wordings, without calling the API", async () => {
    const { call, get } = await connect();
    const queries = ["kelp", "seaweed"];
    for (const [args, message] of [
      [{ queries, query: "kelp" }, /queries can't be combined with query/],
      [{ queries, oql: "works where year is 2020" }, /queries can't be combined with oql/],
      [{ queries, mode: "semantic" }, /keyword mode only/],
      [{ queries, mode: "exact" }, /keyword mode only/],
      [{ queries: ["kelp"] }, /queries/],
      [{ queries: ["kelp AND", "(kelp"] }, /None of the wordings/],
    ] as Array<[any, RegExp]>) {
      const r = await call(args);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(message);
    }
    expect(get).not.toHaveBeenCalled();
  });
  it("the client sends a 4,000-character search whole", () => {
    const filter = "title_abstract_keywords.search:" + "(kelp AND urchin) OR ".repeat(200) + "(seaweed)";
    expect(new URL(new OpenAlexClient({ apiKey: "k" }).buildUrl("/works", { filter })).searchParams.get("filter")).toBe(filter);
  });
});
