/** The reference checker (oxjob #3401): one reference (checkReferences.ts) and POST /references/check (referenceCheckApi.ts). */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import worker from "../src/referenceChecker";
import { isAboutTheWork, resolveReference, sameTitle, splitReference } from "../src/checkReferences";
import { handle, MAX_BODY_BYTES, type ReferenceCheckerEnv } from "../src/referenceCheckApi";
import { ORG_ID_HEADER, USER_ID_HEADER } from "../src/proxyCaller";
import { titleHypotheses } from "../src/text";
import { JEV_URL, resetJevPause } from "../src/sameWork";

const API = "https://api.openalex.org";
const ENV: ReferenceCheckerEnv = { OPENALEX_API_BASE: API, OPENALEX_SERVICE_KEY: "service-secret", TYPESAFE_API_KEY: "jev-secret" };

const work = (id: string, title: string, year: number, author: string, extra: Record<string, any> = {}) => ({
  id: `https://openalex.org/${id}`, doi: `https://doi.org/10.1000/${id.toLowerCase()}`, display_name: title, publication_year: year, type: "article",
  authorships: [{ author: { display_name: author } }], primary_location: { source: { display_name: "Nature" } }, biblio: {}, cited_by_count: 1,
  is_retracted: false, is_pulled: false, ...extra,
});
const DEEP = work("W1", "Deep learning", 2015, "Yann LeCun");
const BLAST = work("W2", "Basic local alignment search tool", 1990, "Stephen Altschul");
const RETRACTED = work("W3", "Hydroxychloroquine and azithromycin treatment", 2020, "Philippe Gautret", { is_retracted: true, is_pulled: true });
const PULLED = work("W4", "Kelp forests of the withdrawn coast", 2019, "Ada Kelp", { is_pulled: true });
const DEEP_TOO = work("W5", "Deep learning: a second record", 1999, "Yann LeCun");
const WORKS = [DEEP, BLAST, RETRACTED, PULLED, DEEP_TOO];

const DEEP_CARD = { id: DEEP.id, doi: DEEP.doi, title: "Deep learning", publication_year: 2015, authors: ["Yann LeCun"], source: "Nature", is_retracted: false, is_pulled: false };
const DEEP_TEXT = "LeCun Y, Bengio Y, Hinton G. Deep learning. Nature. 2015;521(7553):436-444.";
const BLAST_TEXT = "Altschul SF, Gish W. Basic local alignment search tool. J Mol Biol. 1990;215(3):403-10.";
const ABSENT_TEXT = "Smith J. Songbird migration in urban heat islands. Ecology. 2019;570:123-130.";

const json = (body: any, status = 200) => new Response(JSON.stringify(body), { status });

/** Jev, by default: sure of the candidate whose whole title the citation holds, sure of none otherwise. */
const truthfulJev = (state: any): Record<string, number> => {
  const hit = state.candidates.find((c: any) => state.citation.toLowerCase().includes(c.title.toLowerCase()));
  return hit ? { [hit.key]: 0.96, none: 0.04 } : { ...Object.fromEntries(state.candidates.map((c: any) => [c.key, 0.02])), none: 0.9 };
};

/** The second question, by default: a title or an author is the same when the citation holds it, else different. */
type Likelihoods = Record<string, number>;
const like = (is: "same" | "different" | "not_printed" | "unknown"): Likelihoods => ({ [is]: 0.95 });
const truthfulCompare = ({ citation, record }: any): { title: Likelihoods; authors: Likelihoods } => {
  const has = (s: string) => citation.toLowerCase().includes(s.toLowerCase());
  return { title: like(has(record.title) ? "same" : "different"), authors: like(record.authors.some((a: string) => has(a.split(" ").at(-1)!)) ? "same" : "different") };
};

interface World { compare?: (state: any) => ReturnType<typeof truthfulCompare> | null; jev?: (state: any) => Record<string, number> | null; searchFails?: (title: string) => boolean; failure?: () => Response; finds?: (title: string) => any[]; onLookup?: () => void; really?: (url: string) => boolean; record?: any }
/** The URL a call asks for: a private request's is in its body (oxjob #3401). */
const urlOf = (u: any, init: any = {}) => (String(u) === `${API}/private-request` ? API + JSON.parse(init.body).path : String(u));
let calls: Array<{ sentTo: string; url: string; auth: string | null; headers: Headers; body: any }>;
const searches = () => calls.filter((c) => c.url.includes("title.search"));
const jevCalls = () => calls.filter((c) => c.url === JEV_URL && c.body.questions.cited_work);
const compareCalls = () => calls.filter((c) => c.url === JEV_URL && c.body.questions.title);

function stub(world: World = {}) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (u: any, init: any = {}) => {
    const url = decodeURIComponent(urlOf(u, init).replace(/\+/g, " "));
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ sentTo: String(u), url, auth: headers.get("Authorization"), headers, body });
    if (url === JEV_URL && body.questions.title) {
      const a = (world.compare ?? truthfulCompare)(body.state);
      return a ? json({ answers: { title: { probabilities: a.title }, authors: { probabilities: a.authors } } }) : json({}, 503);
    }
    if (url === JEV_URL) {
      const probabilities = (world.jev ?? truthfulJev)(body.state);
      return probabilities ? json({ answers: { cited_work: { probabilities } } }) : json({}, 503);
    }
    if (world.really?.(url)) return json(world.record ?? DEEP);
    const byId = url.match(/\/works\/(?:https:\/\/doi\.org\/10\.1000\/|pmid:|pmcid:|https:\/\/doi\.org\/10\.48550\/arxiv\.1706\.0000)?W?(\d+)\?/i);
    if (byId) world.onLookup?.();
    if (byId) return WORKS[Number(byId[1]) - 1] ? json(WORKS[Number(byId[1]) - 1]) : json({ error: "Not found" }, 404);
    if (url.includes("/works/")) return json({ error: "Not found" }, 404);
    // The all-words search puts one AND between two of the title's words.
    const title = (url.match(/title\.search:([^&]*)/)?.[1] ?? "").replace(/^([^(]*?) AND /, "$1 ").toLowerCase();
    if (world.searchFails?.(title)) return world.failure?.() ?? json({ error: "Invalid API key service-secret" }, 403);
    if (world.finds) return json({ meta: {}, results: world.finds(title) });
    return json({ meta: {}, results: WORKS.filter((w) => title.startsWith(w.display_name.toLowerCase())) });
  }));
}
beforeEach(() => { resetJevPause(); stub(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const post = (body: any, headers: Record<string, string> = {}) => new Request("https://api.openalex.org/references/check", {
  method: "POST", headers: { Authorization: "Bearer caller-secret", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body),
});
async function check(references: string[], headers: Record<string, string> = {}) {
  const res = await handle(post({ references }, headers), ENV);
  return { res, body: (await res.json()) as any, cost: res.headers.get("X-Credits-Cost") };
}

const idsOf = (ref: string) => splitReference(ref).ids.map((x) => `${x.type}:${x.value}`);

describe("splitReference", () => {
  it.each([
    ["10.7717/peerj.4375", "doi:10.7717/peerj.4375"],
    ["https://doi.org/10.7717/peerj.4375.", "doi:10.7717/peerj.4375"],
    ["dx.doi.org/10.7717/peerj.4375", "doi:10.7717/peerj.4375"],
    ["doi.org/10.7717/peerj.4375", "doi:10.7717/peerj.4375"],
    ["https://doi.org/10.7717/peerj.4375?utm_source=newsletter&x=1", "doi:10.7717/peerj.4375"],
    ["https://doi.org/10.7717/peerj.4375#abstract", "doi:10.7717/peerj.4375"],
    ["https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0012345&type=printable", "doi:10.1371/journal.pone.0012345"],
    ["[3] doi: 10.7717/peerj.4375", "doi:10.7717/peerj.4375"],
    ["https://doi.org/10.1016/S0140-6736(20)30183-5", "doi:10.1016/S0140-6736(20)30183-5"],
    ["(doi:10.1016/S0140-6736(20)30183-5).", "doi:10.1016/S0140-6736(20)30183-5"],
    ["10.1016/0022-2836(90)", "doi:10.1016/0022-2836(90)"],
    ["(10.7717/peerj.4375)", "doi:10.7717/peerj.4375"],
    ["https://www.tandfonline.com/doi/full/10.1080/123.456", "doi:10.1080/123.456"],
    ["W2741809807", "openalex:W2741809807"],
    ["https://openalex.org/works/W2741809807", "openalex:W2741809807"],
    ["29456894", "pmid:29456894"],
    ["PMID: 123", "pmid:123"],
    ["https://pubmed.ncbi.nlm.nih.gov/29456894/?dopt=Abstract", "pmid:29456894"],
    ["https://www.ncbi.nlm.nih.gov/pmc/articles/PMC5815332/", "pmcid:PMC5815332"],
    ["https://www.ncbi.nlm.nih.gov/pmc/articles/PMC123/", "pmcid:PMC123"],
    ["PMCID: PMC123", "pmcid:PMC123"],
    ["PMC5815332", "pmcid:PMC5815332"],
    ["arXiv:1706.03762v5", "arxiv:1706.03762"],
    ["1706.03762", "arxiv:1706.03762"],
    ["arXiv preprint arXiv:2301.12345", "arxiv:2301.12345"],
    ["arXiv:2301.12345v2 [cs.CL]", "arxiv:2301.12345"],
    ["https://arxiv.org/abs/hep-th/9901001", "arxiv:hep-th/9901001"],
    ["https://arxiv.org/pdf/2301.12345v2.pdf", "arxiv:2301.12345"],
    ["cond-mat.mes-hall/0501001", "arxiv:cond-mat.mes-hall/0501001"],
    ["arXiv:physics.soc-ph/0502005", "arxiv:physics.soc-ph/0502005"],
    ["Smith 2020 doi:10.7717/peerj.4375", "doi:10.7717/peerj.4375"],
    ["Smith et al., 2020. https://doi.org/10.7717/peerj.4375", "doi:10.7717/peerj.4375"],
    ["王伟 2020 doi:10.7717/peerj.4375", "doi:10.7717/peerj.4375"],
  ])("%s is only an ID", (ref, id) => {
    expect(idsOf(ref)).toEqual([id]);
    expect(splitReference(ref).text).toBe("");
  });

  it.each<[string, string, string | undefined]>([
    ["https://www.frontiersin.org/articles/10.3389/fpsyg.2020.00001/full", "10.3389/fpsyg.2020.00001/full", "10.3389/fpsyg.2020.00001"],
    ...["pdf", "abstract", "epub", "html", "meta", "fulltext", "full/html"].map((e): [string, string, string] => [`https://x.org/10.1234/ab.1/${e}`, `10.1234/ab.1/${e}`, "10.1234/ab.1"]),
    ["link.springer.com/content/pdf/10.1007/s11205-012-0199-1.pdf", "10.1007/s11205-012-0199-1.pdf", "10.1007/s11205-012-0199-1"],
    ["https://x.org/10.1234/ab.1.full.pdf", "10.1234/ab.1.full.pdf", "10.1234/ab.1"],
    ...["v1", "v2.full", "v1.full.pdf", "v1.full.pdf+html"].map((e): [string, string, string] => [`https://www.biorxiv.org/content/10.1101/2020.01.01.123456${e}`, `10.1101/2020.01.01.123456${e}`, "10.1101/2020.01.01.123456"]),
    ["https://www.researchsquare.com/article/10.21203/rs.3.rs-1/v1", "10.21203/rs.3.rs-1/v1", undefined],
    ["https://doi.org/10.1016%2FS0140-6736%2820%2930183-5", "10.1016/S0140-6736(20)30183-5", undefined],
    ["https://x.org/go?url=https%3A%2F%2Fdoi.org%2F10.1016%2Fj.x.2020.1&k=1", "10.1016/j.x.2020.1", undefined],
    ["https://doi.org/10.1002/1097-0258(19980815)17:15%3C1661::AID-SIM968%3E3.0.CO;2-2", "10.1002/1097-0258(19980815)17:15<1661::AID-SIM968>3.0.CO;2-2", undefined],
    ["https://doi.org/10.1234/a%ZZb", "10.1234/a%ZZb", undefined],
    ["doi:10.1234/ab.1/full", "10.1234/ab.1/full", undefined],
  ])("reads the DOI in %s", (ref, value, orElse) => {
    const { ids, text } = splitReference(ref);
    expect([ids.length, ids[0]!.value, ids[0]!.orElse, text]).toEqual([1, value, orElse, ""]);
    expect(splitReference(`${DEEP_TEXT} ${ref}`).text).toBe(DEEP_TEXT);
  });

  it("leaves an encoded DOI that is in no link, or doesn't decode, in the text", () => {
    for (const ref of [`${DEEP_TEXT} 10.1016%2Fj.x`, `${DEEP_TEXT} https://doi.org/10.1016%2Fj%ZZ`]) expect(splitReference(ref)).toEqual({ ids: [], text: ref });
  });

  it("looks an old arXiv ID up without its subject class", () => {
    expect(splitReference("arXiv:cond-mat.mes-hall/0501001").ids[0]!.lookup).toBe("10.48550/arxiv.cond-mat/0501001");
  });

  it("lists every ID once, DOIs first, four at most", () => {
    expect(idsOf("PMID: 29456894 PMCID: PMC5815332 10.7717/peerj.4375")).toEqual(["doi:10.7717/peerj.4375", "pmid:29456894", "pmcid:PMC5815332"]);
    expect(idsOf("doi:10.7717/PeerJ.4375 https://doi.org/10.7717/peerj.4375")).toEqual(["doi:10.7717/PeerJ.4375"]);
    expect(idsOf("arXiv:1706.03762 https://doi.org/10.48550/arXiv.1706.03762")).toEqual(["doi:10.48550/arXiv.1706.03762"]);
    expect(splitReference(`${DEEP_TEXT} ${[1, 2, 3, 4, 5, 6].map((n) => `doi:10.1000/${n}`).join(" ")}`)).toMatchObject({ ids: { length: 4 }, text: DEEP_TEXT });
  });

  it("ends an arXiv DOI after its number, and lists the same number once", () => {
    const acm = splitReference("Li J. 2017. Representation Erasure. arXiv:1612.08220 (Jan. 2017). 10.48550/arXiv.1612.08220arXiv:https://arXiv.org/abs/1612.08220 [cs.CL].");
    expect(acm.ids.map((x) => `${x.type}:${x.value}`)).toEqual(["doi:10.48550/arXiv.1612.08220"]);
    expect(acm.text).not.toMatch(/08220|https/);
    expect(idsOf("10.48550/arXiv.hep-th/9901001arXiv:hep-th/9901001")).toEqual(["doi:10.48550/arXiv.hep-th/9901001"]);
    expect(idsOf("10.48550/arXiv.2409.12345v2arXiv:2409.12345")).toEqual(["doi:10.48550/arXiv.2409.12345v2"]);
    expect(splitReference("10.48550/arXiv.2409.12345v2").ids[0]!.lookup).toBe("10.48550/arxiv.2409.12345");
    expect(idsOf("10.48550/arXiv.2409.12345 arXiv:2409.54321")).toEqual(["doi:10.48550/arXiv.2409.12345", "arxiv:2409.54321"]);
    expect(idsOf("DOI: 10.48550/ arXiv.2103.00020")).toEqual(["doi:10.48550/arXiv.2103.00020"]);
    expect(splitReference(`${DEEP_TEXT} https://doi.org/10.48550/arXiv.2409.12345v2?utm_source=x`)).toMatchObject({ ids: [{ value: "10.48550/arXiv.2409.12345v2" }], text: `${DEEP_TEXT} arXiv` });
    expect(splitReference("https://doi.org/10.48550/arXiv.2409.12345.pdf").ids[0]!.orElse).toBe("10.48550/arXiv.2409.12345");
  });

  it("reads full-width marks as plain ones, and none of them into a DOI", () => {
    const { ids, text } = splitReference("Hu E J， Shen Y， et al. 2021. LoRA： low-rank adaptation//Proceedings of ICLR： 1-15 ［DOI： 10.48550/arXiv.2106.09685］");
    expect(ids.map((x) => x.value)).toEqual(["10.48550/arXiv.2106.09685"]);
    expect(text).toMatch(/^Hu E J, Shen Y, et al\. 2021\. LoRA: low-rank adaptation\/\/Proceedings of ICLR: 1-15 \[/);
    expect(idsOf("（10.1000/1）")).toEqual(["doi:10.1000/1"]);
    expect(idsOf("doi：10.1000/1，PMID：123；https：//doi.org/10.1000/2［J］")).toEqual(["doi:10.1000/1", "doi:10.1000/2", "pmid:123"]);
  });

  it("takes the IDs out of the text around them", () => {
    expect(splitReference(`${BLAST_TEXT} https://doi.org/10.1016/j.x.2020.105949. PMID: 2231712`).text).toBe(`${BLAST_TEXT} .`);
    expect(splitReference(`${BLAST_TEXT} dx.doi.org/10.1016/j.x.2020.105949?casa_token=a1:b2`).text).toBe(BLAST_TEXT);
    expect(splitReference("Vaswani A. Attention is all you need. arXiv:1706.03762, 2017.").text).toBe("Vaswani A. Attention is all you need. arXiv , 2017.");
    expect(splitReference(DEEP_TEXT)).toEqual({ ids: [], text: DEEP_TEXT });
  });

  it("takes neither a journal and its year nor a word for an ID", () => {
    expect(splitReference("Smith J. Kelp and coral. PMC 2024;3:1.")).toEqual({ ids: [], text: "Smith J. Kelp and coral. PMC 2024;3:1." });
    expect(splitReference("深度学习综述 doi:10.1000/1").text).toBe("深度学习综述");
  });

  it("stays quick on hostile text", () => {
    const t = Date.now();
    for (const unit of ["PMCID ", "PMC: ", "/PMC1", "doi.org/", "dx.", "www.", "a.", "arxiv:", "arxiv a-", "a-", "10.1234/(", "10.1234/)", "10.1234/a?", "/full", "10.1234/a%2F", "%2F10.1234%2F", ".org/", "v1", "openalex:", "[a", "ncbi.nlm.nih.gov/", "Α", "학", "に", "中。", " //", "Aa-", "Aa ", "A. ", "https://", "arxiv ", "PMC", "10.1234/", "doi", "W1 ", "[", "[review ", "review of ", "- ", "erratum "]) {
      const s = unit.repeat(400).slice(0, 999) + "!";
      splitReference(s);
      splitReference(`10.1234/${s.replace(/ /g, "")}`);
      splitReference(`arxiv:${s}`);
      splitReference(`${s} 10.1234/x`);
      sameTitle(s, `${s}: x`);
      titleHypotheses(s);
      isAboutTheWork(s, { type: "book-review", display_name: s });
    }
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("sameTitle", () => {
  it.each([
    ["Deep learning", "Deep Learning.", true], ["Deep learning", "Deep learning: a review", true], ["Meta-analysis of kelp", "Metaanalysis of kelp", true],
    ["Проблема Борсука", "ПРОБЛЕМА БОРСУКА", true], ["深度学习", "深度学习：推进人工智能的梦想", true], ["<i>E. coli</i> growth", "E. coli growth", true],
    ["Deep learning", "Deep learning for kelp", false], ["Cancer statistics: 2018", "Cancer statistics: 2020", false], ["Проблема Борсука", "Метод Борсука", false], ["", "", false], [null, "x", false],
  ])("%s / %s: %s", (a, b, same) => {
    expect(sameTitle(a, b)).toBe(same);
    expect(sameTitle(b, a)).toBe(same);
  });
});

const ids = (r: any) => r.identifiers.map((i: any) => [i.value, i.status, i.work_id]);

describe("one reference", () => {
  it("answers an ID alone with its work, unsearched", async () => {
    const { body, cost } = await check(["10.1000/1"]);
    expect(body.results[0]).toEqual({
      raw_reference_string: "10.1000/1", status: "found", matched_on: "identifier", match_probability: null, work_id: DEEP.id, work: DEEP_CARD, differences: [],
      identifiers: [{ type: "doi", value: "10.1000/1", status: "not_compared", work_id: DEEP.id, work: DEEP_CARD }], text_searched: false,
    });
    expect(cost).toBe("10");
    expect(jevCalls()).toHaveLength(0);
    expect(searches()).toHaveLength(0);
  });

  it("finds text by search and Jev", async () => {
    const { body, cost } = await check([DEEP_TEXT]);
    expect(body.results[0]).toMatchObject({ status: "found", match_probability: 0.96, matched_on: "text", work_id: DEEP.id, identifiers: [], text_searched: true });
    expect(cost).toBe("10");
  });

  it("confirms an ID its text agrees with, with one Jev call and no search", async () => {
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.1000/1`]);
    expect(body.results[0]).toMatchObject({ status: "found", match_probability: 0.96, matched_on: "identifier", work_id: DEEP.id, text_searched: false });
    expect(ids(body.results[0])).toEqual([["10.1000/1", "match", DEEP.id]]);
    expect(jevCalls()).toHaveLength(1);
    expect(jevCalls()[0]!.body.state.candidates).toHaveLength(1);
    expect(searches()).toHaveLength(0);
    expect(cost).toBe("10");
    expect(body.meta).toMatchObject({ text_searches: 0, cost_usd: 0.001 });
  });

  it("returns both works when the ID belongs to another one", async () => {
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.1000/2`]);
    expect(body.results[0]).toMatchObject({ status: "found", matched_on: "text", match_probability: 0.96, work_id: DEEP.id, work: { id: DEEP.id }, text_searched: true });
    expect(body.results[0].identifiers).toEqual([{ type: "doi", value: "10.1000/2", status: "mismatch", work_id: BLAST.id, work: expect.objectContaining({ id: BLAST.id, is_retracted: false }) }]);
    expect(body.meta.identifier_mismatches).toBe(1);
    expect(cost).toBe("10");
  });

  it("reports a mismatch whose text is not in OpenAlex, and the ID's work's own flags", async () => {
    const { body } = await check([`${ABSENT_TEXT} doi:10.1000/3`]);
    expect(body.results[0]).toMatchObject({ status: "not_found", work_id: null, work: null, matched_on: null, match_probability: null });
    expect(body.results[0].identifiers[0]).toMatchObject({ status: "mismatch", work_id: RETRACTED.id, work: { is_retracted: true, is_pulled: true } });
    expect(body.results[0].note).toContain("Not found in OpenAlex");
    expect(body.results[0].is_retracted).toBeUndefined();
  });

  it("tries a link's DOI as printed, then without the publisher's ending", async () => {
    const { body } = await check(["https://x.org/10.1000/1/full", "https://x.org/10.9999/nope/full", `${DEEP_TEXT} doi:10.1000/1 https://x.org/10.1000/1/full`]);
    expect(ids(body.results[0])).toEqual([["10.1000/1", "not_compared", DEEP.id]]);
    expect(ids(body.results[1])).toEqual([["10.9999/nope/full", "not_found", null]]);
    expect(ids(body.results[2])).toEqual([["10.1000/1", "match", DEEP.id]]);
    // a DOI that really ends in "/full" is found as printed, with no second lookup
    stub({ really: (url) => url.includes("10.1000/1/full") });
    expect(ids((await check(["https://x.org/10.1000/1/full"])).body.results[0])).toEqual([["10.1000/1/full", "not_compared", DEEP.id]]);
    expect(calls.filter((c) => c.url.includes("/works/"))).toHaveLength(1);
  });

  it("calls an ID a match only when the reference is found", async () => {
    const compare = () => ({ title: like("not_printed"), authors: like("same") });
    stub({ compare, jev: () => ({ c1: 0.6, none: 0.3 }) });
    expect((await check([`${DEEP_TEXT} doi:10.1000/1`])).body.results[0]).toMatchObject({ status: "uncertain", matched_on: "identifier", identifiers: [{ status: "uncertain" }] });
    let n = 0;
    stub({ compare, jev: () => (n++ ? { c1: 0.6, none: 0.3 } : { c1: 0.2, none: 0.6 }) });
    expect((await check([`${DEEP_TEXT} doi:10.1000/1`])).body.results[0]).toMatchObject({ status: "uncertain", matched_on: "text", work_id: DEEP.id, identifiers: [{ status: "uncertain" }] });
  });

  it("asks Jev once about all the works the printed IDs belong to", async () => {
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.1000/2 PMID: 1 doi:10.1000/1 openalex:W99`]);
    expect(jevCalls()).toHaveLength(1);
    expect(jevCalls()[0]!.body.state.candidates.map((c: any) => c.title)).toEqual([BLAST.display_name, DEEP.display_name]);
    expect(searches()).toHaveLength(0);
    expect(body.results[0]).toMatchObject({ status: "found", matched_on: "identifier", work_id: DEEP.id });
    expect(ids(body.results[0])).toEqual([["10.1000/2", "mismatch", BLAST.id], ["10.1000/1", "match", DEEP.id], ["1", "match", DEEP.id], ["W99", "not_found", null]]);
    expect(cost).toBe("10");
  });

  it("calls another printed ID a mismatch only when the picked one is sure and the titles differ", async () => {
    stub({ jev: () => ({ c1: 0.89, none: 0.1 }) });
    expect(ids((await check([`${DEEP_TEXT} doi:10.1000/1 doi:10.1000/2`])).body.results[0]).map((x: any) => x[1])).toEqual(["match", "uncertain"]);
    stub({ jev: () => ({ c1: 0.99, none: 0.01 }) });
    expect(ids((await check([`${DEEP_TEXT} doi:10.1000/1 doi:10.1000/2 doi:10.1000/5`])).body.results[0]).map((x: any) => x[1])).toEqual(["match", "mismatch", "uncertain"]);
  });

  it("says uncertain, not mismatch, when Jev can't tell and the search confirms no other work", async () => {
    for (const probs of <Record<string, number>[]>[{ c1: 0.3, none: 0.7 }, { c1: 0.1, none: 0.2, unknown: 0.7 }, { c1: 0.3, unknown: 0.7 }]) {
      stub({ jev: () => probs, compare: () => ({ title: like("not_printed"), authors: like("same") }) });
      const { body, cost } = await check(["LeCun, Bengio. Nature 2015;521:436. doi:10.1000/1"]);
      expect(body.results[0]).toMatchObject({ status: "uncertain", work_id: DEEP.id, matched_on: "identifier", match_probability: probs.c1, identifiers: [{ status: "uncertain" }] });
      expect(body.results[0].note).toContain("too little");
      expect(cost).toBe("10");
    }
  });

  it("needs a none of 0.90, or another work found and a none of 0.50, for a mismatch", async () => {
    const one = async (jev: World["jev"], ref: string, compare?: World["compare"]) => { stub({ jev, compare }); const r = (await check([ref])).body.results[0]; return [r.status, r.work_id, r.identifiers[0].status]; };
    // held to the rounded number: 0.895 is 0.90 (as 0.8951), 0.894 is not
    expect(await one(() => ({ c1: 0.1, none: 0.8951 }), `${ABSENT_TEXT} doi:10.1000/1`)).toEqual(["not_found", null, "mismatch"]);
    expect(await one(() => ({ c1: 0.1, none: 0.894 }), `${ABSENT_TEXT} doi:10.1000/1`)).toEqual(["uncertain", DEEP.id, "uncertain"]);
    const onId = (first: Record<string, number>, then: Record<string, number>): World["jev"] => (st) => (st.candidates[0].title === BLAST.display_name ? first : then);
    // a book cited with the DOI of its review: Jev is unsure of the review, and the search finds the book
    expect(await one(onId({ c1: 0.27, none: 0.73 }, { c1: 0.99, none: 0.01 }), `${DEEP_TEXT} doi:10.1000/2`)).toEqual(["found", DEEP.id, "mismatch"]);
    expect(await one(onId({ c1: 0.4, none: 0.45 }, { c1: 0.99, none: 0.01 }), `${DEEP_TEXT} doi:10.1000/2`, (st) => (st.record.title === BLAST.display_name ? { title: like("unknown"), authors: like("different") } : truthfulCompare(st)))).toEqual(["found", DEEP.id, "uncertain"]);
    // another work that is only a maybe is no evidence against the ID
    expect(await one(onId({ c1: 0.27, none: 0.73 }, { c1: 0.6, none: 0.4 }), `${DEEP_TEXT} doi:10.1000/2`, () => ({ title: like("unknown"), authors: like("unknown") }))).toEqual(["uncertain", DEEP.id, "uncertain"]);
  });

  it("never calls two records of one work a mismatch", async () => {
    // W5 is another "Deep learning" with a subtitle; Jev is sure the reference is not that record
    stub({ jev: (st) => (st.candidates[0].year === 1999 ? { c1: 0.02, none: 0.98 } : { c1: 0.97, none: 0.03 }) });
    const { body } = await check([`${DEEP_TEXT} doi:10.1000/5`]);
    expect(body.results[0]).toMatchObject({ status: "found", work_id: DEEP.id, identifiers: [{ status: "uncertain", work_id: DEEP_TOO.id }] });
    expect(body.meta.identifier_mismatches).toBe(0);
  });

  it("is no mismatch when the search leads back to the ID's own work", async () => {
    let n = 0;
    stub({ jev: (s) => (n++ ? truthfulJev(s) : { c1: 0.1, unknown: 0.9 }) });
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.1000/1`]);
    expect(body.results[0]).toMatchObject({ status: "found", matched_on: "text", work_id: DEEP.id, identifiers: [{ status: "match" }] });
    expect(cost).toBe("10");
  });

  it("falls through to the text when the ID isn't in OpenAlex, and says so", async () => {
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.9999/nope`, `${ABSENT_TEXT} doi:10.9999/nope`, "10.9999/nope", "10.1234/../x"]);
    expect(body.results[0]).toMatchObject({ status: "found", matched_on: "text", work_id: DEEP.id, note: "The printed DOI 10.9999/nope isn't in OpenAlex.", identifiers: [{ type: "doi", value: "10.9999/nope", status: "not_found", work_id: null, work: null }] });
    for (const r of body.results.slice(1)) {
      expect(r).toMatchObject({ status: "not_found", work: null });
      expect(r.note).toMatch(/^The printed DOI \S+ isn't in OpenAlex\. Not found in OpenAlex\./);
    }
    expect(cost).toBe("40");
    expect(calls.every((c) => new URL(c.url).pathname !== "/x")).toBe(true);
  });

  it("answers error, free, when Jev can't answer; an ID alone doesn't need it", async () => {
    stub({ jev: () => null });
    const { body, cost } = await check([`${DEEP_TEXT} doi:10.1000/1`, DEEP_TEXT, "10.1000/1"]);
    expect(body.results.map((r: any) => [r.status, r.work_id, r.match_probability, r.matched_on])).toEqual([
      ["error", null, null, null], ["error", null, null, null], ["found", DEEP.id, null, "identifier"]]);
    expect(cost).toBe("10");
    expect(body.meta.cost_usd).toBe(0.001);
  });

  it("answers error, free, when a miss rests on a search that failed or a Jev that didn't answer", async () => {
    // every "title.search" with an OR fails; the others find nothing
    stub({ searchFails: (t) => / or /.test(t) });
    const failed = await check([ABSENT_TEXT, `${ABSENT_TEXT} doi:10.1000/1`, "10.1000/1"]);
    expect(failed.body.results.map((r: any) => r.status)).toEqual(["error", "error", "found"]);
    expect(failed.body.results[0]).toMatchObject({ work: null, identifiers: [], text_searched: false });
    expect(failed.cost).toBe("10");
    // the search finds a work that the title score alone rejects
    const near = "Kim A. Deep learning of kelp forest canopies under warming seas. Ecology. 2019;1:2.";
    stub({ jev: () => null, finds: () => [DEEP] });
    expect((await check([near, "10.1000/1"])).body.results[0].status).toBe("error");
    stub({ finds: () => [DEEP], jev: () => ({ c1: 0.01, none: 0.99 }) });
    expect((await check([near])).body.results[0].status).toBe("not_found");
  });

  it("takes a search the API refuses for its wording as a miss, not an outage", async () => {
    stub({ searchFails: (t) => / or /.test(t), failure: () => json({ message: "A * wildcard needs 3 characters" }, 400) });
    expect((await check([ABSENT_TEXT])).body.results[0].status).toBe("not_found");
  });

  it("says uncertain, with no work, when Jev can't tell which of the works found it is", async () => {
    stub({ jev: () => ({ c1: 0.2, none: 0.2, unknown: 0.6 }) });
    const { body, cost } = await check([DEEP_TEXT]);
    expect(body.results[0]).toMatchObject({ status: "uncertain", work_id: null, work: null, matched_on: null, match_probability: null });
    expect(cost).toBe("10");
  });

  it("puts Jev's bands on found and uncertain, for an ID and for text, on the rounded number", async () => {
    for (const [p, status, shown] of [[0.7, "found", 0.7], [0.696, "found", 0.7], [0.694, "uncertain", 0.69], [0.496, "uncertain", 0.5], [0.494, "not_found", null]] as const) {
      stub({ jev: () => ({ c1: p, none: 0.2 }), compare: () => ({ title: like("not_printed"), authors: like("same") }) });
      const { body } = await check([DEEP_TEXT, `${DEEP_TEXT} doi:10.1000/1`]);
      expect([body.results[0].status, body.results[0].match_probability]).toEqual([status, shown]);
      if (shown) expect([body.results[1].status, body.results[1].match_probability]).toEqual([status, shown]);
    }
  });

  it("finds an English title printed with full-width marks and // before the proceedings, and returns it as sent", async () => {
    const ref = "LeCun Y， Bengio Y， et al. 2015. Deep learning//Proceedings of the Kelp Conference. Virtual： ACM： 1-15";
    stub({ finds: (t) => (t.trim() === "deep learning" ? [DEEP] : []) });
    expect((await check([ref])).body.results[0]).toMatchObject({ raw_reference_string: ref, status: "found", work_id: DEEP.id });
  });

  it("finds a title in another script", async () => {
    const ru = work("W9", "Проблема Борсука и хроматические числа", 2001, "Andrei Raigorodskii");
    stub({ finds: (t) => (/проблема/.test(t) ? [ru] : []), compare: () => ({ title: like("same"), authors: like("same") }) });
    const { body } = await check(["Райгородский А. М. Проблема Борсука и хроматические числа // Успехи математических наук. 2001. Т. 56."]);
    expect(body.results[0]).toMatchObject({ status: "found", work_id: ru.id });
  });

  it("flags retracted and pulled works, found by ID or text", async () => {
    const { body } = await check(["10.1000/3", "Gautret P, Lagier JC. Hydroxychloroquine and azithromycin treatment. Nature. 2020;1:2.", "openalex:W4", "Kelp A. Kelp forests of the withdrawn coast. Nature. 2019;3:4."]);
    expect(body.results.map((r: any) => [r.status, r.work.is_retracted, r.work.is_pulled])).toEqual([["found", true, true], ["found", true, true], ["found", false, true], ["found", false, true]]);
    for (const c of searches()) expect(c.url).toContain("include_pulled=true");
  });

  it("never calls a miss anything but not found in OpenAlex", async () => {
    const { body } = await check([ABSENT_TEXT]);
    expect(body.results[0]).toMatchObject({ status: "not_found", work_id: null, match_probability: null });
    expect(body.results[0].note).toMatch(/^Not found in OpenAlex/);
    expect(JSON.stringify(body)).not.toMatch(/fake|fabricat|hallucinat/i);
  });
});

describe("the title, authors and year printed against the work's", () => {
  const compare = (title: Parameters<typeof like>[0], authors: Parameters<typeof like>[0]): World["compare"] => () => ({ title: like(title), authors: like(authors) });
  /** Jev's pick when it is shown a printed ID's work, then when it is shown what the search found. */
  const inTurn = (...answers: Record<string, number>[]): World["jev"] => { let n = 0; return () => answers[Math.min(n++, answers.length - 1)]!; };
  /** The same call with an ID alone beside the reference, so that an error is not the whole call's 503. */
  const besideAnId = async (ref: string, world: World) => { stub(world); const { body, cost } = await check([ref, "10.1000/1"]); return [body.results[0].status, cost]; };
  const one = async (ref: string, world: World = {}) => { stub(world); const { body, cost } = await check([ref]); return { ...body.results[0], cost }; };
  const [SURE, MAYBE, NONE] = [{ c1: 0.96, none: 0.04 }, { c1: 0.6, none: 0.3 }, { c1: 0.1, none: 0.9 }];

  it("asks about the reference as sent and the work's card, in the words measured", async () => {
    const r = await one(`${DEEP_TEXT} doi:10.1000/1`);
    expect(r).toMatchObject({ status: "found", differences: [], cost: "10" });
    expect(compareCalls()).toHaveLength(1);
    const { state, questions } = compareCalls()[0]!.body;
    expect(state).toEqual({ citation: `${DEEP_TEXT} doi:10.1000/1`, record: { title: "Deep learning", authors: ["Yann LeCun"], year: 2015, venue: "Nature" } });
    expect(Object.fromEntries(Object.entries(questions).map(([k, q]: any) => [k, Object.keys(q.criteria)]))).toEqual({ title: ["same", "different", "not_printed", "unknown"], authors: ["same", "different", "not_printed", "unknown"] });
  });

  it.each<["ID" | "text", string]>([["ID", `${DEEP_TEXT} doi:10.1000/1`], ["text", DEEP_TEXT]])("finds a work picked by %s at 0.50 when title and authors are both the same, else at 0.70", async (_by, ref) => {
    expect((await one(ref, { jev: () => MAYBE, compare: compare("same", "same") })).status).toBe("found");
    expect((await one(ref, { jev: () => MAYBE, compare: compare("same", "unknown") })).status).toBe("uncertain");
    expect((await one(ref, { jev: () => MAYBE, compare: compare("not_printed", "same") })).status).toBe("uncertain");
    expect((await one(ref, { jev: () => SURE, compare: compare("not_printed", "unknown") })).status).toBe("found");
    expect((await one(ref, { jev: () => ({ c1: 0.45, none: 0.4 }), compare: compare("same", "same") })).status).not.toBe("found");
  });

  it("never finds a work whose title or authors are different, by text", async () => {
    expect(await one(DEEP_TEXT, { compare: compare("different", "same") })).toMatchObject({ status: "uncertain", work_id: DEEP.id, matched_on: "text", differences: ["title"], note: "The title printed isn't this work's title.", cost: "10" });
    expect(await one(DEEP_TEXT, { compare: compare("same", "different") })).toMatchObject({ status: "uncertain", differences: ["authors"], note: "None of the authors printed is an author of this work." });
  });

  it("searches the text when a printed ID's work has another title, and goes back to that work when nothing is found", async () => {
    const r = await one(`LeCun Y. Songbird migration in heat islands. Nature. 2015;521:436. doi:10.1000/1`, { jev: inTurn(SURE) });
    expect(r).toMatchObject({ status: "uncertain", work_id: DEEP.id, matched_on: "identifier", match_probability: 0.96, differences: ["title"], identifiers: [{ status: "uncertain" }], text_searched: true, cost: "10" });
    expect(r.note).toBe("The title printed isn't this work's title. The printed DOI belongs to a work by the same authors under another title: a retitled version of this one, or not the work described.");
    // so it does when the search came close to a work with the title printed, which Jev says is not the one cited
    const close = await one(`${BLAST_TEXT} doi:10.1000/1`, { jev: inTurn(SURE, NONE), compare: (st) => ({ title: like(st.record.title === DEEP.display_name ? "different" : "same"), authors: like("same") }) });
    expect(close).toMatchObject({ status: "uncertain", work_id: DEEP.id, matched_on: "identifier" });
    // the search's own work is only a maybe: the ID's work stays the candidate
    const maybe = await one(`${DEEP_TEXT} doi:10.1000/2`, { jev: inTurn(SURE, MAYBE), compare: (st) => ({ title: like(st.record.title === BLAST.display_name ? "different" : "unknown"), authors: like("same") }) });
    expect(maybe).toMatchObject({ status: "uncertain", work_id: BLAST.id, matched_on: "identifier", differences: ["title", "year"] });
  });

  it("calls the ID of the same authors' other paper a mismatch once the text finds the right one", async () => {
    const other: World["compare"] = (st) => ({ title: like(st.record.title === BLAST.display_name ? "different" : "same"), authors: like("same") });
    // however Jev leaned when it saw the ID's work alone
    for (const first of [SURE, { c1: 0.45, none: 0.3 }, NONE]) {
      expect(await one(`${DEEP_TEXT} doi:10.1000/2`, { jev: inTurn(first, SURE), compare: other })).toMatchObject({ status: "found", work_id: DEEP.id, differences: [], identifiers: [{ status: "mismatch" }] });
    }
  });

  it("takes a preprint renamed in a later version for a candidate, not a mismatch", async () => {
    const r = await one(`${ABSENT_TEXT} doi:10.1000/1`, { jev: () => NONE, compare: compare("different", "same") });
    expect(r).toMatchObject({ status: "uncertain", work_id: DEEP.id, differences: ["title", "year"], identifiers: [{ status: "uncertain" }] });
    expect(r.note).toContain("The printed DOI belongs to a work by the same authors under another title: a retitled version of this one, or not the work described.");
    expect(await one(`${ABSENT_TEXT} doi:10.1000/1`, { jev: () => NONE, compare: compare("different", "different") })).toMatchObject({ status: "not_found", differences: [], identifiers: [{ status: "mismatch" }] });
    // nor is an ID whose work has the title printed; one that couldn't be compared leaves the reference unchecked
    expect(await one(`${ABSENT_TEXT} doi:10.1000/1`, { jev: () => NONE, compare: compare("same", "different") })).toMatchObject({ identifiers: [{ status: "uncertain" }] });
    expect(await besideAnId(`${ABSENT_TEXT} doi:10.1000/1`, { jev: () => NONE, compare: () => null })).toEqual(["error", "10"]);
  });

  it("gives a missed work whose whole title is printed as a candidate", async () => {
    const wrong = "Kelp A, Coral B. Basic local alignment search tool. J Mol Biol. 1990;215(3):403-10.";
    const world: World = { jev: () => ({ c1: 0.2, none: 0.8 }) };
    expect(await one(wrong, world)).toMatchObject({ status: "uncertain", work_id: BLAST.id, matched_on: "text", match_probability: 0.2, differences: ["authors"], cost: "10" });
    expect(await one(wrong, { ...world, compare: compare("different", "different") })).toMatchObject({ status: "not_found", work: null, differences: [] });
    // too short a title, or one not printed in full
    expect((await one("Kelp A. Deep learning. Nature. 2015;521:436.", world)).status).toBe("not_found");
    expect((await one("Kelp A. Basic local alignment tool. J Mol Biol. 1990;215:403.", { ...world, finds: () => [BLAST], compare: compare("same", "different") })).status).toBe("not_found");
    expect(await besideAnId(wrong, { ...world, compare: () => null })).toEqual(["error", "10"]);
  });

  it("gives the connector neither the closest work nor any of the checker's own fields", async () => {
    const client = { get: async () => ({ results: [BLAST] }) } as any;
    const r = await resolveReference(client, BLAST_TEXT, "id", async () => ({ picked: false, best: 0, p: 0.2, none: 0.8 }));
    expect(r).toMatchObject({ match: "none", work: null });
    for (const k of ["closest", "jev", "search_failed"]) expect(r).not.toHaveProperty(k);
  });

  it("reports a year two or more apart, and lets it change no status", async () => {
    const dated = (y: number) => one(`LeCun Y, Bengio Y. Deep learning. Nature. ${y};521:436-444.`);
    expect(await dated(2012)).toMatchObject({ status: "found", differences: ["year"], note: "The year printed is 2012, this work's is 2015." });
    expect(await dated(2016)).toMatchObject({ status: "found", differences: [] });
    // it doesn't explain an uncertain answer by itself
    expect((await one("LeCun Y. Deep learning. Nature. 2012;521:436.", { jev: () => MAYBE, compare: compare("same", "unknown") })).note).toMatch(/^The year printed is 2012.*too little to go on/);
  });

  it("is an error, free, when Jev picks a work but the comparison fails", async () => {
    for (const ref of [`${DEEP_TEXT} doi:10.1000/1`, DEEP_TEXT]) {
      expect(await besideAnId(ref, { compare: () => null })).toEqual(["error", "10"]);
    }
  });

  it("is an error, free, when the comparison that fails is another printed ID's, not the picked work's", async () => {
    const notBlast = (st: any) => (/alignment/i.test(st.record.title) ? null : truthfulCompare(st));
    // found by its text, beside the DOI of another paper; then found by one printed ID, beside another
    for (const ref of [`${DEEP_TEXT} doi:10.1000/2`, `${DEEP_TEXT} doi:10.1000/1 doi:10.1000/2`]) {
      expect(await besideAnId(ref, { compare: notBlast })).toEqual(["error", "10"]);
      expect(await besideAnId(ref, {})).toEqual(["found", "20"]);
    }
  });

  it("counts a failed comparison toward the three failures that end the asking", async () => {
    stub({ compare: () => null });
    await check(Array(20).fill(DEEP_TEXT));
    expect(compareCalls().length).toBeLessThanOrEqual(12);
    expect(jevCalls().length).toBeLessThan(20);
  });
});

describe("a review of the work, or a notice about it", () => {
  const BOOK = "Kelp A. The Forests of the Sea. Oxford: Oxford University Press; 2001.";
  const about = (title: string, type: string, source: string | null = "Journal of Marine History") => ({ ...work("W30", title, 2001, "Ada Kelp"), type, primary_location: { source: source && { display_name: source } } });
  it.each<[string, string, string, boolean]>([
    ["The Forests of the Sea", "book-review", BOOK, true], ["The Forests of the Sea", "peer-review", BOOK, true], ["The Forests of the Sea", "erratum", BOOK, true],
    ["The Forests of the Sea", "book", BOOK, false], ["The Forests of the Sea", "article", BOOK, false],
    ["Review of The Forests of the Sea", "article", BOOK, true],
    ["The Forests of the Sea", "book-review", "Kelp A. The Forests of the Sea. Monthly Review Press; 2001.", true],
    // the citation names the journal the review is in, or says that it is one
    ["The Forests of the Sea", "book-review", "Kelp A. The Forests of the Sea. J Mar Hist 2001;4:12.", false],
    ["The Forests of the Sea", "book-review", "Kelp A. Book review: The Forests of the Sea. 2001.", false],
    ["Book review: The Forests of the Sea", "book-review", "Kelp A. (2001) [Review of the book The Forests of the Sea].", false],
    ["A Review of: “The Forests of the Sea”", "book-review", "Kelp A. (2001) A Review of: “The Forests of the Sea”.", false],
    ["Review of particle physics", "article", "Kelp A 2001 Review of particle physics. Oxford.", false],
    ["Review of particle physics", "article", "Kelp A. Review of particle physics. Oxford; 2001.", false],
    // a notice is in the article's own journal
    ...["Retraction notice to", "Correction to:", "Erratum:", "Corrigendum to", "Publisher Correction:", "Expression of concern:", "Retraction:"]
      .map((n): [string, string, string, boolean] => [`${n} Forests of the sea`, "article", "Kelp A. Forests of the sea. J Mar Hist 2001;4:12.", true]),
    ["Erratum: Forests of the sea", "erratum", "Kelp A. Erratum: Forests of the sea. J Mar Hist 2001;4:12.", false],
    ["Correction to scaling in kelp", "article", "Kelp A. Correction to scaling in kelp. J Mar Hist 2001;4:12.", false],
    // the retracted article's own record
    ["RETRACTED: Forests of the sea", "article", "Kelp A. Forests of the sea. J Mar Hist 2001;4:12.", false],
    ["RETRACTED ARTICLE: Forests of the sea", "article", "Kelp A. Forests of the sea. J Mar Hist 2001;4:12.", false],
    ["Retraction of the glacier front", "article", "Kelp A. Retraction of the glacier front. J Mar Hist 2001;4:12.", false],
  ])("%s (%s) for %s: %s", (title, type, citation, is) => { expect(isAboutTheWork(citation, about(title, type))).toBe(is); });
  it("counts as a review when the record names no journal", () => {
    expect(isAboutTheWork(BOOK, about("The Forests of the Sea", "book-review", null))).toBe(true);
  });

  it("is uncertain however sure Jev is, found by text or by ID", async () => {
    const review = about("The Forests of the Sea", "book-review");
    stub({ finds: () => [review] });
    const { body } = await check([BOOK]);
    expect(body.results[0]).toMatchObject({ status: "uncertain", matched_on: "text", match_probability: 0.96, work_id: review.id, note: expect.stringMatching(/review of the work described.*may be missing from OpenAlex/) });
    const byId = { ...review, id: "https://openalex.org/W1" };
    stub({ really: (url) => url.includes("/works/"), record: byId });
    expect((await check([`${BOOK} doi:10.1000/1`, "10.1000/1"])).body.results).toMatchObject([
      { status: "uncertain", matched_on: "identifier", identifiers: [{ status: "uncertain" }], note: expect.stringContaining("review of the work described") },
      { status: "found", identifiers: [{ status: "not_compared" }] }]);
  });
});

describe("POST /references/check", () => {
  it("keeps the order sent, counts each status and charges 10 credits a reference", async () => {
    const refs = [ABSENT_TEXT, "10.1000/2", DEEP_TEXT, `${DEEP_TEXT} doi:10.1000/2`, BLAST_TEXT, "10.1000/1", `${BLAST_TEXT} doi:10.1000/2`];
    const { body, cost } = await check(refs);
    expect(body.results.map((r: any) => r.raw_reference_string)).toEqual(refs);
    expect(body.results.map((r: any) => r.status)).toEqual(["not_found", "found", "found", "found", "found", "found", "found"]);
    expect(body.meta).toEqual({ count: 7, found: 6, uncertain: 0, not_found: 1, error: 0, identifier_mismatches: 1, text_searches: 4, cost_usd: 0.007 });
    expect(cost).toBe("70");
  });

  it("costs 10 credits a reference whatever it prints and whatever the answer, and nothing for an error", async () => {
    stub({ searchFails: (t) => /alignment/.test(t) });
    const { res, body, cost } = await check(["10.1000/1", "10.9999/nope", `${DEEP_TEXT} doi:10.1000/1`, DEEP_TEXT, ABSENT_TEXT, BLAST_TEXT]);
    expect(body.results.map((r: any) => r.status)).toEqual(["found", "not_found", "found", "found", "not_found", "error"]);
    expect([res.status, cost]).toEqual([200, "50"]);
    expect(Number(cost)).toBe(10 * (body.meta.count - body.meta.error));
    expect(body.meta.cost_usd).toBe(0.005);
  });

  it("lets one reference error, free, while the rest stand", async () => {
    stub({ searchFails: (t) => /alignment/.test(t) });
    const { res, body, cost } = await check([DEEP_TEXT, BLAST_TEXT, "10.1000/1"]);
    expect(res.status).toBe(200);
    expect(body.results.map((r: any) => r.status)).toEqual(["found", "error", "found"]);
    expect(body.meta).toMatchObject({ error: 1, text_searches: 1 });
    expect(cost).toBe("20");
    expect(JSON.stringify(body)).not.toMatch(/secret/);
  });

  it("refuses a bad request before any call, free", async () => {
    const reasons: Record<number, string> = { 413: "too_large" };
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
      expect(await res.json()).toEqual({ error: expect.any(String), message: expect.any(String), reason: reasons[status] ?? "invalid_request" });
    }
    expect(calls).toHaveLength(0);
  });

  it("takes 100 references of 3 to 1,000 characters", async () => {
    const { res, body } = await check([...Array(98).fill("10.1000/1"), "W44", `${DEEP_TEXT} ${"x".repeat(1000)}`.slice(0, 1000)]);
    expect(res.status).toBe(200);
    expect(body.meta.count).toBe(100);
  });

  it("refuses, before any work, a list that costs more than the caller has left", async () => {
    const refs = [DEEP_TEXT, BLAST_TEXT, "10.1000/1"];
    const poor = await check(refs, { "X-Credits-Remaining": "29" });
    expect([poor.res.status, poor.cost, poor.res.headers.get("Retry-After"), poor.body.reason]).toEqual([429, "0", null, "insufficient_credits"]);
    expect(poor.body.message).toContain("This list costs 30 credits and you have 29 left.");
    expect((await check(["10.1000/1"], { "X-Credits-Remaining": "9" })).res.status).toBe(429);
    expect(calls).toHaveLength(0);
    expect((await check(refs, { "X-Credits-Remaining": "30" })).res.status).toBe(200);
  });

  it("runs on the service key, never the caller's, and answers 503 until both secrets are set", async () => {
    await check([DEEP_TEXT, "10.1000/1"]);
    for (const c of calls.filter((c) => c.url.includes("/works"))) expect(c.auth).toBe("Bearer service-secret");
    expect(JSON.stringify(calls.map((c) => [c.url, [...c.headers], c.body]))).not.toContain("caller-secret");
    for (const k of ["OPENALEX_SERVICE_KEY", "TYPESAFE_API_KEY"]) {
      const res = await handle(post({ references: [DEEP_TEXT] }), { ...ENV, [k]: undefined });
      expect([res.status, res.headers.get("Retry-After"), ((await res.json()) as any).reason]).toEqual([503, "30", "unavailable"]);
    }
  });

  it("retries Jev once, and one reference's failure pauses Jev for no other", async () => {
    let n = 0;
    stub({ jev: (s) => (n++ ? truthfulJev(s) : null) });
    expect((await check([DEEP_TEXT])).body.results[0].status).toBe("found");
    expect(jevCalls()).toHaveLength(2);
    stub({ jev: (s) => (/LeCun/.test(s.citation) ? null : truthfulJev(s)) });
    const { body } = await check([DEEP_TEXT, BLAST_TEXT]);
    expect(body.results.map((r: any) => r.status)).toEqual(["error", "found"]);
    expect(jevCalls()).toHaveLength(3);
    expect((await check([BLAST_TEXT])).body.results[0].status).toBe("found");
  });

  it("stops asking Jev after three failures in a row, for that call only", async () => {
    stub({ jev: () => null });
    await check([...Array(20).fill(`${DEEP_TEXT} doi:10.1000/1`)]);
    // each failure is two tries, and up to three more references were already waiting on Jev
    expect(jevCalls().length).toBeGreaterThanOrEqual(6);
    expect(jevCalls().length).toBeLessThanOrEqual(12);
    // nor does it search for the rest, which would end in an error whatever turned up; an ID alone needs no Jev
    const down = await check([...Array(20).fill(DEEP_TEXT), "10.1000/1"]);
    expect(searches().length).toBeLessThan(20);
    expect(down.body.meta).toMatchObject({ error: 20, found: 1 });
    let n = 0;
    stub({ jev: (st) => (n++ % 4 < 2 ? null : truthfulJev(st)) });   // one failure, then answers: never three in a row
    const { body } = await check(Array(12).fill(DEEP_TEXT));
    expect(body.results.at(-1).status).toBe("found");
  });

  it("starts no reference after 45 s, and answers what it has", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let n = 0;
    stub({ onLookup: () => { if (++n === 4) vi.setSystemTime(Date.now() + 45_000); } });
    const { res, body, cost } = await check(Array(10).fill("10.1000/1"));
    expect([res.status, cost]).toEqual([200, String(10 * body.meta.found)]);
    expect(body.meta.error).toBeGreaterThanOrEqual(3);
    expect(body.meta.found + body.meta.error).toBe(10);
    expect(body.meta.found).toBeGreaterThanOrEqual(4);
    expect(body.results.at(-1)).toMatchObject({ status: "error", note: expect.stringMatching(/ran out of time.*Send it again/) });
  });

  it("answers 503 when no reference could be checked", async () => {
    stub({ searchFails: () => true });
    const { res, body, cost } = await check([DEEP_TEXT, BLAST_TEXT]);
    expect([res.status, res.headers.get("Retry-After"), cost]).toEqual([503, "30", "0"]);
    expect(body).toEqual({ error: expect.any(String), message: expect.any(String), reason: "unavailable" });
  });

  it("gives Jev 5 s", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await check([`${DEEP_TEXT} doi:10.1000/1`]);
    expect(timeout.mock.calls.map((c) => c[0])).toContain(5000);
    expect(timeout.mock.calls.map((c) => c[0])).not.toContain(1000);
    timeout.mockRestore();
  });

  it("puts nothing from a reference in a URL", async () => {
    await check([`${DEEP_TEXT} doi:10.1000/1`, BLAST_TEXT]);
    expect(searches().length).toBeGreaterThan(0);
    expect(calls.some((c) => c.url.includes("/works/"))).toBe(true);
    expect(new Set(calls.map((c) => c.sentTo))).toEqual(new Set([`${API}/private-request`, JEV_URL]));
  });

  it("checks four references at a time", async () => {
    let active = 0, most = 0;
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (u: any, init: any) => {
      if (!urlOf(u, init).includes("/works/")) return answer(u, init);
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
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "reference_check", v: 1, status: 200, user_id: "user-abc", org_id: "org-xyz", count: 2, found: 1, credits: 10, failures: ["openalex 403"] });
    expect(JSON.parse(lines[1]!)).toMatchObject({ status: 400, credits: 0, error: "invalid_request" });
  });
});
