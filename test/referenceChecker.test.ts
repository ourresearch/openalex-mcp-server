/** The reference checker (oxjob #3401): one reference (checkReferences.ts) and POST /references/check (referenceCheckApi.ts). */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import worker from "../src/referenceChecker";
import { splitReference } from "../src/checkReferences";
import { handle, resetSearchHealth, MAX_BODY_BYTES, type ReferenceCheckerEnv } from "../src/referenceCheckApi";
import { ORG_ID_HEADER, USER_ID_HEADER } from "../src/proxyCaller";
import { titleHypotheses } from "../src/text";
import { JEV_URL, resetJevPause } from "../src/sameWork";

const ENV: ReferenceCheckerEnv = { OPENALEX_API_BASE: "https://api.openalex.org", OPENALEX_SERVICE_KEY: "service-secret", TYPESAFE_API_KEY: "jev-secret", SEARCH_HEALTH_KEY: "health-secret" };

const work = (id: string, title: string, year: number, author: string, extra: Record<string, any> = {}) => ({
  id: `https://openalex.org/${id}`, doi: `https://doi.org/10.1000/${id.toLowerCase()}`, display_name: title, publication_year: year, type: "article",
  authorships: [{ author: { display_name: author } }], primary_location: { source: { display_name: "Nature" } }, biblio: {}, cited_by_count: 1,
  is_retracted: false, is_pulled: false, ...extra,
});
const DEEP = work("W1", "Deep learning", 2015, "Yann LeCun");
const BLAST = work("W2", "Basic local alignment search tool", 1990, "Stephen Altschul");
const RETRACTED = work("W3", "Hydroxychloroquine and azithromycin treatment", 2020, "Philippe Gautret", { is_retracted: true, is_pulled: true });
const PULLED = work("W4", "Kelp forests of the withdrawn coast", 2019, "Ada Kelp", { is_pulled: true });
const WORKS = [DEEP, BLAST, RETRACTED, PULLED];

const DEEP_TEXT = "LeCun Y, Bengio Y, Hinton G. Deep learning. Nature. 2015;521(7553):436-444.";
const BLAST_TEXT = "Altschul SF, Gish W. Basic local alignment search tool. J Mol Biol. 1990;215(3):403-10.";
const ABSENT_TEXT = "Smith J. Songbird migration in urban heat islands. Ecology. 2019;570:123-130.";

const json = (body: any, status = 200) => new Response(JSON.stringify(body), { status });

/** Jev, by default: sure of the candidate whose whole title the citation holds, sure of none otherwise. */
const truthfulJev = (state: any): Record<string, number> => {
  const hit = state.candidates.find((c: any) => state.citation.toLowerCase().includes(c.title.toLowerCase()));
  return hit ? { [hit.key]: 0.96, none: 0.04 } : { ...Object.fromEntries(state.candidates.map((c: any) => [c.key, 0.02])), none: 0.9 };
};

interface World { jev?: (state: any) => Record<string, number> | null; health?: () => Response; searchFails?: (title: string) => boolean }
let calls: Array<{ url: string; auth: string | null; headers: Headers; body: any }>;
const searches = () => calls.filter((c) => c.url.includes("title.search"));
const jevCalls = () => calls.filter((c) => c.url === JEV_URL);

function stub(world: World = {}) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (u: any, init: any = {}) => {
    const url = decodeURIComponent(String(u).replace(/\+/g, " "));
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, auth: headers.get("Authorization"), headers, body });
    if (url === JEV_URL) {
      const probabilities = (world.jev ?? truthfulJev)(body.state);
      return probabilities ? json({ answers: { cited_work: { probabilities } } }) : json({}, 503);
    }
    if (url.endsWith("/search-health")) return world.health?.() ?? json({ state: "GREEN" });
    const byId = url.match(/\/works\/(?:https:\/\/doi\.org\/10\.1000\/|pmid:|pmcid:|https:\/\/doi\.org\/10\.48550\/arxiv\.1706\.0000)?W?(\d+)\?/i);
    if (byId) return WORKS[Number(byId[1]) - 1] ? json(WORKS[Number(byId[1]) - 1]) : json({ error: "Not found" }, 404);
    if (url.includes("/works/")) return json({ error: "Not found" }, 404);
    const title = url.match(/title\.search:([^&]*)/)?.[1]?.toLowerCase() ?? "";
    if (world.searchFails?.(title)) return json({ error: "Invalid API key service-secret" }, 403);
    return json({ meta: {}, results: WORKS.filter((w) => title.startsWith(w.display_name.toLowerCase())) });
  }));
}
beforeEach(() => { resetJevPause(); resetSearchHealth(); stub(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const post = (body: any, headers: Record<string, string> = {}) => new Request("https://api.openalex.org/references/check", {
  method: "POST", headers: { Authorization: "Bearer caller-secret", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body),
});
async function check(references: string[], headers: Record<string, string> = {}) {
  const res = await handle(post({ references }, headers), ENV);
  return { res, body: (await res.json()) as any, cost: res.headers.get("X-Credits-Cost") };
}

describe("splitReference", () => {
  it.each([
    ["10.7717/peerj.4375", "doi", "10.7717/peerj.4375"],
    ["https://doi.org/10.7717/peerj.4375.", "doi", "10.7717/peerj.4375"],
    ["[3] doi: 10.7717/peerj.4375", "doi", "10.7717/peerj.4375"],
    ["https://www.tandfonline.com/doi/full/10.1080/123.456", "doi", "10.1080/123.456"],
    ["10.7717/peerj.4375 PMID: 29456894 PMCID: PMC5815332", "doi", "10.7717/peerj.4375"],
    ["W2741809807", "openalex", "W2741809807"],
    ["https://openalex.org/works/W2741809807", "openalex", "W2741809807"],
    ["29456894", "pmid", "29456894"],
    ["PMID: 123", "pmid", "pmid:123"],
    ["https://pubmed.ncbi.nlm.nih.gov/29456894/", "pmid", "pmid:29456894"],
    ["https://www.ncbi.nlm.nih.gov/pmc/articles/PMC5815332/", "pmcid", "pmcid:5815332"],
    ["arXiv:1706.03762v5", "arxiv", "arXiv:1706.03762v5"],
    ["https://arxiv.org/abs/hep-th/9901001", "arxiv", "https://arxiv.org/abs/hep-th/9901001"],
  ])("%s is only an ID", (ref, kind, value) => {
    expect(splitReference(ref)).toEqual({ id: { kind, value }, text: "" });
  });

  it("takes the IDs out of the text around them", () => {
    expect(splitReference(`${BLAST_TEXT} https://doi.org/10.1016/j.x.2020.105949. PMID: 2231712`)).toEqual({ id: { kind: "doi", value: "10.1016/j.x.2020.105949" }, text: `${BLAST_TEXT} .` });
    expect(splitReference("Vaswani A. Attention is all you need. arXiv:1706.03762, 2017.")).toEqual({ id: { kind: "arxiv", value: "arxiv:1706.03762" }, text: "Vaswani A. Attention is all you need. arXiv , 2017." });
    expect(splitReference(DEEP_TEXT)).toEqual({ id: null, text: DEEP_TEXT });
  });

  it("stays quick on hostile text", () => {
    const t = Date.now();
    for (const unit of ["Aa-", "Aa ", "A. ", "https://", "arxiv ", "PMC", "10.1234/", "doi", "W1 "]) {
      const s = unit.repeat(400).slice(0, 999) + "!";
      splitReference(s);
      titleHypotheses(s);
    }
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("one reference", () => {
  it("answers an ID alone with its work, unsearched and free", async () => {
    const { body, cost } = await check(["10.1000/1"]);
    expect(body.results[0]).toEqual({
      raw_reference_string: "10.1000/1", status: "found", match_probability: null, matched_on: "doi", work_id: DEEP.id,
      work: { id: DEEP.id, doi: DEEP.doi, title: "Deep learning", publication_year: 2015, authors: ["Yann LeCun"], source: "Nature" },
      is_retracted: false, is_pulled: false,
    });
    expect(cost).toBe("0");
    expect(jevCalls()).toHaveLength(0);
    expect(searches()).toHaveLength(0);
  });

  it("finds text by search and Jev, for 10 credits", async () => {
    const { body, cost } = await check([DEEP_TEXT]);
    expect(body.results[0]).toMatchObject({ status: "found", match_probability: 0.96, matched_on: "text", work_id: DEEP.id });
    expect(cost).toBe("10");
  });

  it("confirms an ID its text agrees with, with one Jev call and no search", async () => {
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.1000/1`]);
    expect(body.results[0]).toMatchObject({ status: "found", match_probability: 0.96, matched_on: "doi", work_id: DEEP.id });
    expect(jevCalls()).toHaveLength(1);
    expect(jevCalls()[0]!.body.state.candidates).toHaveLength(1);
    expect(searches()).toHaveLength(0);
    expect(cost).toBe("0");
  });

  it("returns both works when the ID belongs to another one", async () => {
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.1000/2`]);
    expect(body.results[0]).toMatchObject({ status: "id_mismatch", matched_on: "text", match_probability: 0.96, work_id: DEEP.id, work: { id: DEEP.id }, id_work: { id: BLAST.id, is_retracted: false } });
    expect(cost).toBe("10");
  });

  it("reports a mismatch whose text is not in OpenAlex, and the ID's work's own flags", async () => {
    const { body } = await check([`${ABSENT_TEXT} doi:10.1000/3`]);
    expect(body.results[0]).toMatchObject({ status: "id_mismatch", work_id: null, work: null, matched_on: null, match_probability: null, is_retracted: false, id_work: { id: RETRACTED.id, is_retracted: true, is_pulled: true } });
    expect(body.results[0].note).toContain("not found in OpenAlex");
  });

  it("says uncertain, not mismatch, when Jev can't tell and the search confirms no other work", async () => {
    for (const probs of <Record<string, number>[]>[{ c1: 0.3, none: 0.7 }, { c1: 0.1, none: 0.2, unknown: 0.7 }, { c1: 0.3, unknown: 0.7 }]) {
      stub({ jev: () => probs });
      const { body, cost } = await check(["LeCun. Nature 2015;521:436. doi:10.1000/1"]);
      expect(body.results[0]).toMatchObject({ status: "uncertain", work_id: DEEP.id, matched_on: "doi", match_probability: probs.c1 });
      expect(body.results[0].note).toContain("too little text");
      expect(body.results[0].id_work).toBeUndefined();
      expect(cost).toBe("10");
    }
  });

  it("needs a clear none, or another work found, for a mismatch", async () => {
    stub({ jev: () => ({ c1: 0.2, none: 0.8 }) });
    expect((await check([`${ABSENT_TEXT} doi:10.1000/1`])).body.results[0]).toMatchObject({ status: "id_mismatch", work: null, id_work: { id: DEEP.id } });
    // a book cited with the DOI of its review: Jev is unsure of the review, and the search finds the book
    stub({ jev: (s) => (s.candidates[0].title === BLAST.display_name ? { c1: 0.27, none: 0.73 } : { c1: 0.99, none: 0.01 }) });
    expect((await check([`${DEEP_TEXT} doi:10.1000/2`])).body.results[0]).toMatchObject({ status: "id_mismatch", work_id: DEEP.id, id_work: { id: BLAST.id } });
    // another work that is only a maybe is no evidence against the ID
    stub({ jev: (s) => (s.candidates[0].title === BLAST.display_name ? { c1: 0.27, none: 0.73 } : { c1: 0.6, none: 0.4 }) });
    expect((await check([`${DEEP_TEXT} doi:10.1000/2`])).body.results[0]).toMatchObject({ status: "uncertain", work_id: BLAST.id });
  });

  it("is no mismatch when the search leads back to the ID's own work", async () => {
    let n = 0;
    stub({ jev: (s) => (n++ ? truthfulJev(s) : { c1: 0.1, unknown: 0.9 }) });
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.1000/1`]);
    expect(body.results[0]).toMatchObject({ status: "found", matched_on: "text", work_id: DEEP.id });
    expect(body.results[0].id_work).toBeUndefined();
    expect(cost).toBe("10");
  });

  it("falls through to the text when the ID isn't in OpenAlex, and says so", async () => {
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.9999/nope`, `${ABSENT_TEXT} doi:10.9999/nope`, "10.9999/nope", "10.1234/../x"]);
    expect(body.results[0]).toMatchObject({ status: "found", matched_on: "text", work_id: DEEP.id, note: "The printed DOI isn't in OpenAlex." });
    for (const r of body.results.slice(1)) {
      expect(r).toMatchObject({ status: "not_found", work: null });
      expect(r.note).toMatch(/^The printed DOI isn't in OpenAlex\. Not found in OpenAlex\./);
    }
    expect(cost).toBe("20");
    expect(calls.every((c) => new URL(c.url).pathname !== "/x")).toBe(true);
  });

  it("never says found when Jev can't answer: not on an ID with text, nor on text alone", async () => {
    stub({ jev: () => null });
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.1000/1`, `${DEEP_TEXT} doi:10.1000/2`, DEEP_TEXT, "10.1000/1"]);
    expect(body.results.map((r: any) => [r.status, r.work_id])).toEqual([["uncertain", DEEP.id], ["uncertain", BLAST.id], ["uncertain", DEEP.id], ["found", DEEP.id]]);
    expect(body.results[0]).toMatchObject({ match_probability: null });
    expect(cost).toBe("10");
  });

  it("puts Jev's bands on found and uncertain, for an ID and for text", async () => {
    for (const [p, status] of [[0.7, "found"], [0.69, "uncertain"], [0.5, "uncertain"]] as const) {
      stub({ jev: () => ({ c1: p, none: 0.2 }) });
      const { body } = await check([DEEP_TEXT, `${DEEP_TEXT} doi:10.1000/1`]);
      expect(body.results.map((r: any) => r.status)).toEqual([status, status]);
    }
  });

  it("flags retracted and pulled works, found by ID or text", async () => {
    const { body } = await check(["10.1000/3", "Gautret P, Lagier JC. Hydroxychloroquine and azithromycin treatment. Nature. 2020;1:2.", "openalex:W4", "Kelp A. Kelp forests of the withdrawn coast. Nature. 2019;3:4."]);
    expect(body.results.map((r: any) => [r.status, r.is_retracted, r.is_pulled])).toEqual([["found", true, true], ["found", true, true], ["found", false, true], ["found", false, true]]);
    for (const c of searches()) expect(c.url).toContain("include_pulled=true");
  });

  it("never calls a miss anything but not found in OpenAlex", async () => {
    const { body } = await check([ABSENT_TEXT]);
    expect(body.results[0]).toMatchObject({ status: "not_found", work_id: null, match_probability: null });
    expect(body.results[0].note).toMatch(/^Not found in OpenAlex/);
    expect(JSON.stringify(body)).not.toMatch(/fake|fabricat|hallucinat/i);
  });
});

describe("POST /references/check", () => {
  it("keeps the order sent, counts each status and charges 10 credits a text searched", async () => {
    const refs = [ABSENT_TEXT, "10.1000/2", DEEP_TEXT, `${DEEP_TEXT} doi:10.1000/2`, BLAST_TEXT, "10.1000/1", `${BLAST_TEXT} doi:10.1000/2`];
    const { body, cost } = await check(refs);
    expect(body.results.map((r: any) => r.raw_reference_string)).toEqual(refs);
    expect(body.results.map((r: any) => r.status)).toEqual(["not_found", "found", "found", "id_mismatch", "found", "found", "found"]);
    expect(body.meta).toEqual({ count: 7, found: 5, uncertain: 0, id_mismatch: 1, not_found: 1, error: 0, text_searches: 4 });
    expect(cost).toBe("40");
  });

  it("lets one reference error, free, while the rest stand", async () => {
    stub({ searchFails: (t) => /alignment/.test(t) });
    const { res, body, cost } = await check([DEEP_TEXT, BLAST_TEXT, "10.1000/1"]);
    expect(res.status).toBe(200);
    expect(body.results.map((r: any) => r.status)).toEqual(["found", "error", "found"]);
    expect(body.meta).toMatchObject({ error: 1, text_searches: 1 });
    expect(cost).toBe("10");
    expect(JSON.stringify(body)).not.toMatch(/secret/);
  });

  it("refuses a bad request before any call, free", async () => {
    const cases: Array<[Request, number]> = [
      [post("{not json"), 400], [post("null"), 400], [post({}), 400], [post({ references: "x" }), 400], [post({ references: [] }), 400],
      [post({ references: Array(101).fill("10.1000/1") }), 400], [post({ references: [DEEP_TEXT, 5] }), 400],
      [post({ references: ["ab"] }), 400], [post({ references: ["     "] }), 400], [post({ references: ["x".repeat(1001)] }), 400],
      [post(" ".repeat(MAX_BODY_BYTES + 1)), 413],
      [new Request("https://api.openalex.org/references/check"), 405], [new Request("https://api.openalex.org/references", { method: "POST", body: "{}" }), 404],
    ];
    for (const [req, status] of cases) {
      const res = await handle(req, ENV);
      expect([res.status, res.headers.get("X-Credits-Cost")]).toEqual([status, "0"]);
      expect(((await res.json()) as any).error).toBeTruthy();
    }
    expect(calls).toHaveLength(0);
  });

  it("takes 100 references of 3 to 1,000 characters", async () => {
    const { res, body } = await check([...Array(98).fill("10.1000/1"), "W44", `${DEEP_TEXT} ${"x".repeat(1000)}`.slice(0, 1000)]);
    expect(res.status).toBe(200);
    expect(body.meta.count).toBe(100);
  });

  it("refuses, before any work, a list that could cost more than the caller has left", async () => {
    const refs = [DEEP_TEXT, BLAST_TEXT, "10.1000/1"];
    const poor = await check(refs, { "X-Credits-Remaining": "19" });
    expect([poor.res.status, poor.cost]).toEqual([429, "0"]);
    expect(calls).toHaveLength(0);
    expect((await check(["10.1000/1"], { "X-Credits-Remaining": "0" })).res.status).toBe(200);
    expect((await check(refs, { "X-Credits-Remaining": "20" })).res.status).toBe(200);
  });

  it("answers 503 with Retry-After on ORANGE or RED search health, and works on GREEN, YELLOW or when it can't tell", async () => {
    for (const state of ["ORANGE", "RED"]) {
      resetSearchHealth();
      stub({ health: () => json({ state }) });
      const { res, cost } = await check([DEEP_TEXT]);
      expect([res.status, res.headers.get("Retry-After"), cost]).toEqual([503, "300", "0"]);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.headers.get("X-Health-Key")).toBe("health-secret");
      expect(calls[0]!.url).not.toContain("secret");
    }
    for (const health of [() => json({ state: "YELLOW" }), () => json({}, 500)]) {
      resetSearchHealth();
      stub({ health });
      expect((await check([DEEP_TEXT])).res.status).toBe(200);
    }
  });

  it("reads search health at most every 15 s, and holds a bad state for 5 minutes when it can't be read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    stub({ health: () => json({ state: "RED" }) });
    await check(["10.1000/1"]);
    await check(["10.1000/1"]);
    expect(calls).toHaveLength(1);
    stub({ health: () => json({}, 500) });
    vi.setSystemTime(Date.now() + 60_000);
    expect((await check(["10.1000/1"])).res.status).toBe(503);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect((await check(["10.1000/1"])).res.status).toBe(200);
  });

  it("runs on the service key, never the caller's, and answers 503 until every secret is set", async () => {
    await check([DEEP_TEXT, "10.1000/1"]);
    for (const c of calls.filter((c) => c.url.includes("/works"))) expect(c.auth).toBe("Bearer service-secret");
    expect(JSON.stringify(calls.map((c) => [c.url, [...c.headers], c.body]))).not.toContain("caller-secret");
    for (const k of ["OPENALEX_SERVICE_KEY", "TYPESAFE_API_KEY", "SEARCH_HEALTH_KEY"]) {
      const res = await handle(post({ references: [DEEP_TEXT] }), { ...ENV, [k]: undefined });
      expect(res.status).toBe(503);
    }
  });

  it("retries Jev once, and one reference's failure pauses Jev for no other", async () => {
    let n = 0;
    stub({ jev: (s) => (n++ ? truthfulJev(s) : null) });
    expect((await check([DEEP_TEXT])).body.results[0].status).toBe("found");
    expect(jevCalls()).toHaveLength(2);
    stub({ jev: (s) => (/LeCun/.test(s.citation) ? null : truthfulJev(s)) });
    const { body } = await check([DEEP_TEXT, BLAST_TEXT]);
    expect(body.results.map((r: any) => r.status)).toEqual(["uncertain", "found"]);
    expect(jevCalls()).toHaveLength(3);
    expect((await check([BLAST_TEXT])).body.results[0].status).toBe("found");
  });

  it("gives Jev 5 s", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await check([`${DEEP_TEXT} doi:10.1000/1`]);
    expect(timeout.mock.calls.map((c) => c[0])).toContain(5000);
    expect(timeout.mock.calls.map((c) => c[0])).not.toContain(1000);
    timeout.mockRestore();
  });

  it("checks four references at a time", async () => {
    let active = 0, most = 0;
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (u: any, init: any) => {
      if (!String(u).includes("/works/")) return answer(u, init);
      most = Math.max(most, ++active);
      await new Promise((r) => setTimeout(r, 1));
      active--;
      return answer(u, init);
    });
    await check(Array(20).fill("10.1000/1"));
    expect(most).toBe(4);
  });

  it("logs one line a request, with counts and account ids, and no key or reference", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    stub({ searchFails: (t) => /alignment/.test(t) });
    await worker.fetch(post({ references: [DEEP_TEXT, BLAST_TEXT] }, { [USER_ID_HEADER]: "user-abc", [ORG_ID_HEADER]: "org-xyz" }), ENV);
    await worker.fetch(post("nope"), ENV);
    const lines = log.mock.calls.map((c) => c[0] as string);
    log.mockRestore();
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).not.toMatch(/secret|Bearer|LeCun|Altschul/);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "reference_check", v: 1, status: 200, user_id: "user-abc", org_id: "org-xyz", count: 2, found: 1, credits: 10, search_health: "GREEN", failures: ["openalex 403"] });
    expect(JSON.parse(lines[1]!)).toMatchObject({ status: 400, credits: 0 });
  });
});
