import { describe, it, expect } from "vitest";
import { abbreviates, abbreviationSearch, citationOql, citationShorthand, doisOql, keywordsOk, listedDois, looksLikeName, parseId, readName, sameJournal, sameName, type Candidate } from "../src/plainInput";
import { MIN_FREE_WORKS, frontDoor, hasSearchSyntax, nearTitle, type Lookup } from "../src/frontDoor";

describe("parseId", () => {
  it("reads one identifier, in its common forms", () => {
    expect(parseId("10.1038/nature12373")).toMatchObject({ kind: "work", scheme: "DOI", oql: "get works where DOI is 10.1038/nature12373" });
    expect(parseId("https://doi.org/10.1038/nature12373.")?.oql).toBe("get works where DOI is 10.1038/nature12373");
    expect(parseId("doi: 10.1038/nature12373")?.oql).toBe("get works where DOI is 10.1038/nature12373");
    expect(parseId("https://orcid.org/0000-0001-6187-6610")).toMatchObject({ kind: "author", resolve: "/authors/orcid:0000-0001-6187-6610" });
    expect(parseId("W2741809807")?.oql).toBe("get works where openalex id is W2741809807");
    expect(parseId("https://openalex.org/authors/A5023888391")?.oql).toBe("get (A5023888391)'s works");
    expect(parseId("s137773608")?.oql).toBe("get works in (S137773608)");
    expect(parseId("T10878")?.oql).toBe("get works in the topic (T10878)");
    expect(parseId("PMID: 29456894")?.oql).toBe("get works where PMID is 29456894");
    expect(parseId("PMC5815332")?.oql).toBe("get works where PMCID is 5815332");
    expect(parseId("arXiv:2305.18290v2")?.oql).toBe("get works where DOI is 10.48550/arxiv.2305.18290");
    expect(parseId("https://ror.org/00ghzk478")).toMatchObject({ kind: "institution", resolve: "/institutions/ror:00ghzk478" });
    expect(parseId("0028-0836")).toMatchObject({ kind: "source", resolve: "/sources/issn:0028-0836" });
  });
  it("reads the paper a link names: a DOI in a publisher's address, a nature.com article, a PubMed or PMC page", () => {
    const doi = (s: string) => parseId(s)?.oql?.replace("get works where DOI is ", "");
    expect(parseId("https://link.springer.com/article/10.1007/s44491-026-00043-4")).toMatchObject({ kind: "work", scheme: "DOI", fromLink: true });
    expect(doi("https://link.springer.com/article/10.1007/s44491-026-00043-4")).toBe("10.1007/s44491-026-00043-4");
    expect(doi("https://link.springer.com/content/pdf/10.1007/s44491-026-00043-4.pdf")).toBe("10.1007/s44491-026-00043-4");
    expect(doi("https://onlinelibrary.wiley.com/doi/full/10.1002/anie.202012345")).toBe("10.1002/anie.202012345");
    expect(doi("https://www.tandfonline.com/doi/abs/10.1080/09540121.2020.1234567?scroll=top&needAccess=true")).toBe("10.1080/09540121.2020.1234567");
    expect(doi("https://www.frontiersin.org/articles/10.3389/fpsyg.2020.01234/full")).toBe("10.3389/fpsyg.2020.01234");
    expect(doi("https://journals.sagepub.com/doi/epdf/10.1177/0956797620912345")).toBe("10.1177/0956797620912345");
    expect(doi("https://onlinelibrary.wiley.com/doi/10.1002%2Fanie.202012345")).toBe("10.1002/anie.202012345");
    expect(doi("https://example.org/resolve?doi=10.5555/abc.123&lang=en")).toBe("10.5555/abc.123");
    expect(doi("https://www.nature.com/articles/s41586-020-2649-2")).toBe("10.1038/s41586-020-2649-2");
    expect(doi("https://www.nature.com/articles/s41586-020-2649-2.pdf")).toBe("10.1038/s41586-020-2649-2");
    expect(parseId("https://pubmed.ncbi.nlm.nih.gov/29456894/")).toMatchObject({ scheme: "PMID", oql: "get works where PMID is 29456894" });
    expect(parseId("https://pmc.ncbi.nlm.nih.gov/articles/PMC5815332/")).toMatchObject({ scheme: "PMCID", oql: "get works where PMCID is 5815332" });
    expect(parseId("https://www.ncbi.nlm.nih.gov/pmc/articles/PMC5815332")?.oql).toBe("get works where PMCID is 5815332");
    // no id in the address: the model reads it
    for (const s of ["https://rdcu.be/Y4beXV4uCH4a", "www.asco.org/molecular-testing-and-biomarkers-guidelines",
      "https://www.thelancet.com/pdfs/journals/lancet/PIIS0140-6736(03)15268-3.pdf", "https://arxiv.org/abs/1001.2345x", "https://www.nature.com/nature/volumes/1"]) {
      expect(parseId(s), s).toBeNull();
    }
  });
  it("leaves alone anything that isn't only an id", () => {
    for (const s of ["kelp", "P2020", "T123", "2020", "iec 62321", "papers citing 10.1038/nature12373", "12345678", "A1"]) expect(parseId(s)).toBeNull();
  });
});

describe("keywordsOk", () => {
  it("takes plain words, in any language", () => {
    for (const s of ["kelp", "disinformation llm", "recruitment, halo effect", "Diabetes type 2 treatment", "工业设计", "part time student college", "danger \"artificial intelligence\" creation"]) {
      expect(keywordsOk(s), s).toBe(true);
    }
  });
  it("leaves questions, requests, years, citations, organizations and broken Boolean strings to the model", () => {
    for (const s of ["how has kelp research grown?", "Facts about polar bears", "Artículo de medicina", "Tolong carikan paper mengenai matahari",
      "de witte job insecurity 1990", "jolliff et al", "Selçuk Üniversitesi uluslararası ilişkiler", "Stanford University kelp",
      'physical education" OR "educación física', "kelp OR seaweed"]) {
      expect(keywordsOk(s), s).toBe(false);
    }
  });
  it("leaves wildcards, a citation's author list and a named university to the model", () => {
    for (const s of ["disrup* care mental health", "Alarcón Díaz, N., Alarcón Díaz, O.", "aspen plus from curtin university", "https://doi.org/10.1061",
      "“Lean Leadership", "(logica) or  (razonamiento) or  (\"sentido comun\")", "mentoring and industry 5.0) and type is (book"]) {
      expect(keywordsOk(s), s).toBe(false);
    }
  });
});

const org = (kind: Candidate["kind"], name: string, works: number, exact = true): Candidate => ({ kind, id: `${kind[0].toUpperCase()}1${works}`, name, works, exact });

describe("readName", () => {
  it("is an organization when its full name outweighs the keyword search", () => {
    expect(readName("Journal of Healthcare Engineering", [org("source", "Journal of Healthcare Engineering", 4094)], [], 1427)).toMatchObject({ route: "org" });
    // the institution and the funder of one name: the much bigger one
    const uct = readName("University of Cape Town", [org("institution", "University of Cape Town", 227718), org("funder", "University of Cape Town", 17026)],
      [org("author", "University of Cape Town", 4)], 8825);
    expect(uct).toMatchObject({ route: "org", pick: { kind: "institution" } });
  });
  it("is keywords when the name is a minor reading of a topic phrase", () => {
    expect(readName("Machine Learning", [org("source", "Machine Learning", 3148)], [org("author", "Machine Learning", 3)], 2929369)).toEqual({ route: "keywords" });
    expect(readName("kelp", [], [org("author", "Kelp", 4)], 16050)).toEqual({ route: "keywords" });
  });
  it("is unsure when both readings are likely, or a one-word name is a real thing", () => {
    expect(readName("Remote Sensing of Environment", [org("source", "Remote Sensing of Environment", 12018)], [], 57966)).toMatchObject({ route: "unsure" });
    expect(readName("National Institutes of Health", [org("funder", "NIH", 1972676), org("institution", "NIH", 401926)], [], 223914)).toMatchObject({ route: "unsure" });
    expect(readName("Cell", [org("source", "Cell", 27158)], [], 13673331)).toMatchObject({ route: "unsure" });
    expect(readName("Michigan", [org("institution", "University of Michigan", 967611, false)], [], 169691)).toMatchObject({ route: "unsure" });
    expect(readName("Nanomedicine", [org("source", "Nanomedicine", 3766)], [], 61012)).toEqual({ route: "keywords" });
  });
  it("is a person, a few people to pick from, or the list of them", () => {
    expect(readName("silvia martelo landroguez", [], [org("author", "Silvia Martelo-Landroguez", 50)], 0)).toMatchObject({ route: "person", others: [] });
    const few = readName("Jane Roe", [], [org("author", "Jane Roe", 40), org("author", "Jane Roe", 30), org("author", "Jane Roe", 1)], 3);
    expect(few).toMatchObject({ route: "person", others: [{ works: 30 }] });
    const many = readName("Yujie Liu", [], [385, 265, 195, 150, 120, 100].map((n) => org("author", "Yujie Liu", n)), 111);
    expect(many).toEqual({ route: "people" });
  });
  it("matches names whatever their case, accents, punctuation or (for people) family name first or last", () => {
    expect(sameName("silvia martelo landroguez", ["Silvia Martelo-Landroguez"])).toBe(true);
    expect(sameName("PARTHIBAN S", ["S. Parthiban"], true)).toBe(true);
    expect(sameName("Liu Yujie", ["Yujie Liu"], true)).toBe(true);
    expect(sameName("aric hagberg", ["Aric A. Hagberg"], true)).toBe(true);
    expect(sameName("PARTHIBAN S", ["S. Parthiban"])).toBe(false);
    expect(sameName("Gamal Ahmed Mohammed", ["Ahmed Gamal Mohammed"], true)).toBe(false);
  });
  it("is a one-name person for one word when that person outweighs the word as keywords (oxjob #3093)", () => {
    expect(readName("Elmustian", [], [org("author", "Elmustian Elmustian", 163), org("author", "Elmustian Elmustian", 2)], 2))
      .toMatchObject({ route: "person", pick: { works: 163 }, others: [] });
    expect(readName("elmustian", [], [org("author", "Elmustian", 40)], 2)).toMatchObject({ route: "person" });
    // the word as keywords outweighs the person, a two-word profile isn't a one-name person, and a tiny profile never decides
    expect(readName("kelp", [], [org("author", "Kelp Kelp", 4)], 16050)).toEqual({ route: "keywords" });
    expect(readName("Elmustian", [], [org("author", "Rahman Elmustian", 163)], 2)).toEqual({ route: "keywords" });
    expect(readName("Zyx", [], [org("author", "Zyx Zyx", 6)], 0)).toEqual({ route: "keywords" });
  });
  it("is unsure, not keywords, when people have the typed name's words in another order", () => {
    const reordered = { ...org("author", "Ahmed Gamal Mohammed", 40, false), sameWords: true };
    expect(readName("Gamal Ahmed Mohammed", [], [reordered], 30)).toMatchObject({ route: "unsure" });
  });
});

describe("nearTitle", () => {
  it("takes a pasted title with a word missing, not a short topic phrase", () => {
    expect(nearTitle("Embedding a restricted class of partial designs", "Embedding a restricted class of partial K-4-designs")).toBe(true);
    expect(nearTitle("Crossings in the total time on test plot", "Crossings in the total time on test plots")).toBe(true);
    expect(nearTitle("Macroeconomic effects of AI", "Macroeconomic effects of AI")).toBe(false);   // too short to tell from a topic
    expect(nearTitle("neural operators for turbulent channel flows", "A systematic survey of neural operators for turbulent channel and pipe flows at industrial scale")).toBe(false);
  });
});

/** A fake API: searches answer from `entities`, the keyword search with `kw`, a POSTed query with its own OQL. */
function fakeApi(entities: Record<string, any[]>, kw: number, posts: string[] = []): Lookup {
  return {
    async get(path: string, params: any = {}) {
      if (path === "/works") return { meta: { count: kw, x_query: { x_new_oql: `get works about (${params["search.title_abstract_keywords"]})` } }, results: [] };
      if (path.startsWith("/authors/orcid:")) return { id: "https://openalex.org/A5023888391" };
      return { results: entities[path] ?? [] };
    },
    async post(body: any) {
      posts.push(body.oql);
      return { meta: { count: 7, x_query: { x_new_oql: body.oql } }, results: [{ id: "https://openalex.org/W1", display_name: "A work" }] };
    },
  };
}
const noRun = async () => ({ ok: false });

describe("frontDoor's plain-input routes", () => {
  it("answers an id, a full name and keywords with no model", async () => {
    const posts: string[] = [];
    expect(await frontDoor("10.1038/nature12373", noRun, { oa: fakeApi({}, 0, posts) })).toMatchObject({ path: "id", note: "The work with this DOI." });
    expect(await frontDoor("0000-0001-6187-6610", noRun, { oa: fakeApi({}, 0, posts) })).toMatchObject({ path: "id", oql: "get (A5023888391)'s works" });
    expect(await frontDoor("https://link.springer.com/article/10.1007/s44491-026-00043-4", noRun, { oa: fakeApi({}, 0, posts) }))
      .toMatchObject({ path: "id", note: "The work with this DOI.", oql: "get works where DOI is 10.1007/s44491-026-00043-4" });
    // a DOI read from a link that finds nothing: straight to the model, no name or keyword searches on a URL
    const calls: string[] = [];
    const empty: Lookup = {
      async get(path: string) { calls.push(path); return { meta: { count: 0 }, results: [] }; },
      async post(body: any) { calls.push(body.oql); return { meta: { count: 0, x_query: { x_new_oql: body.oql } }, results: [] }; },
    };
    expect(await frontDoor("https://example.org/article/10.5555/abc.full2", noRun, { oa: empty })).toEqual({ path: "model", tried: ["id"] });
    expect(calls).toEqual(["get works where DOI is 10.5555/abc.full2"]);
    const jhe = { id: "https://openalex.org/S36625193", display_name: "Journal of Healthcare Engineering", works_count: 4094, type: "journal" };
    expect(await frontDoor("Journal of Healthcare Engineering", noRun, { oa: fakeApi({ "/sources": [jhe] }, 1427) }))
      .toMatchObject({ path: "name", oql: "get works in (S36625193)", note: "Works in Journal of Healthcare Engineering, the journal with this name." });
    expect(await frontDoor("kelp", noRun, { oa: fakeApi({}, 16050) })).toMatchObject({ path: "keywords", oql: "get works about (kelp)" });
  });
  it("checks a keyword search whose OQL quotes words, and leaves it to the model when the counts differ", async () => {
    const quoting = (oqlCount: number): Lookup => ({
      async get() { return { meta: { count: 78, x_query: { x_new_oql: 'get works about ("Group" analysis of fMRI data)' } }, results: [] }; },
      async post() { return { meta: { count: oqlCount, x_query: { x_new_oql: 'get works about ("Group" analysis of fMRI data)' } }, results: [] }; },
    });
    expect(await frontDoor("group analysis of fmri data", noRun, { oa: quoting(78) })).toMatchObject({ path: "keywords", preview: { count: 78 } });
    expect(await frontDoor("group analysis of fmri data", noRun, { oa: quoting(67) })).toEqual({ path: "model", tried: ["keywords"] });
  });
  it("leaves a one-word name to the model unless the switch is on", async () => {
    const cell = { id: "https://openalex.org/S110447773", display_name: "Cell", works_count: 27158, type: "journal" };
    const oa = fakeApi({ "/sources": [cell] }, 13673331);
    expect(await frontDoor("Cell", noRun, { oa })).toEqual({ path: "model", tried: ["name"] });
    expect(await frontDoor("Cell", noRun, { oa, oneWordNames: true }))
      .toMatchObject({ path: "keywords", note: "Works with these words in the title, abstract or keywords. Did you mean the journal Cell (S110447773)?" });
  });
  it("sends a follow-up, a question, a zero-result search and a failed lookup to the model", async () => {
    expect(await frontDoor("only open access", noRun, { oa: fakeApi({}, 100), followUp: true })).toEqual({ path: "model", tried: [] });
    expect(await frontDoor("how has kelp research grown?", noRun, { oa: fakeApi({}, 100) })).toEqual({ path: "model", tried: ["keywords"] });
    expect(await frontDoor("bauhinia CuO nanoparticles", noRun, { oa: fakeApi({}, 0) })).toEqual({ path: "model", tried: ["keywords"] });
    const broken: Lookup = { get: async () => { throw new Error("down"); }, post: async () => { throw new Error("down"); } };
    expect(await frontDoor("kelp", noRun, { oa: broken })).toEqual({ path: "model", tried: ["name"] });
  });
});

describe("looksLikeName (oxjob #1660)", () => {
  const person = (name: string, works: number) => org("author", name, works, false);
  it("is a name when authors carry every typed word whole, whatever the case, accents and order", () => {
    expect(looksLikeName("maria ostrova", [person("María J. Ostrova", 40)], [], [], 30)).toBe(true);
    expect(looksLikeName("Ostrova Maria", [person("Maria Ostrova-Lind", 40)], [], [], 30)).toBe(true);
    expect(looksLikeName("maria ostro", [person("Maria Ostrova", 40)], [], [], 30)).toBe(false);
    expect(looksLikeName("maria ostrova kelp", [person("Maria Ostrova", 40)], [], [], 30)).toBe(false);
    expect(looksLikeName("kelp forest", [person("Kelp Forest Working Group", 2)], [], [], 5000)).toBe(false);
    expect(looksLikeName("a b c d e", [person("A B C D E", 900)], [], [], 1)).toBe(false);
  });
  it("takes one word only when its people together outnumber it as keywords", () => {
    const people = [person("Maria Ostrova", 40), person("Petr Ostrova", 30)];
    expect(looksLikeName("ostrova", people, [], [], 60)).toBe(true);
    expect(looksLikeName("ostrova", people, [], [], 70)).toBe(false);
    for (const [w, kw] of [["kelp", 16172], ["rice", 647671], ["banks", 1249731]] as const) {
      expect(looksLikeName(w, [person(`Ann ${w}`, 900), person(`Bo ${w}`, 700)], [], [], kw), w).toBe(false);
    }
  });
  it("never takes a possessive: an eponym, whose s is anyone's initial", () => {
    expect(looksLikeName("Ostrova's", [person("S. Ostrova", 900)], [], [], 100)).toBe(false);
    expect(looksLikeName("ostrova’s disease", [person("S. Ostrova Disease", 900)], [], [], 100)).toBe(false);
    expect(looksLikeName("O'Strova", [person("Ann O'Strova", 900)], [], [], 100)).toBe(true);
  });
  it("takes a publisher's exact name, or one word of an institution's, when it outweighs the keywords", () => {
    const press = [org("publisher", "Northern Fjord Press", 90000)];
    expect(looksLikeName("northern fjord press", [], [], press, 5000)).toBe(true);
    expect(looksLikeName("northern press", [], [], [{ ...press[0], exact: false }], 5000)).toBe(false);
    expect(looksLikeName("heat", [], [], [org("publisher", "Heat", 300)], 900000)).toBe(false);
    const inst = [org("institution", "Universitas Fjordia", 5000, false)];
    expect(looksLikeName("fjordia", [], inst, [], 1200)).toBe(true);
    expect(looksLikeName("fjordia", [], inst, [], 9000)).toBe(false);
    expect(looksLikeName("fjordia sediment", [], inst, [], 10)).toBe(false);
  });
});

describe("weak free answers go to the model (oxjob #1660)", () => {
  it("sends keywords that find almost nothing on, keeping them as the weak answer", async () => {
    const few = MIN_FREE_WORKS - 1;
    expect(await frontDoor("bauhinia nanoparticles", noRun, { oa: fakeApi({}, few) }))
      .toMatchObject({ path: "model", tried: ["keywords"], weak: { path: "keywords", oql: "get works about (bauhinia nanoparticles)", preview: { count: few } } });
    expect(await frontDoor("bauhinia nanoparticles", noRun, { oa: fakeApi({}, MIN_FREE_WORKS) })).toMatchObject({ path: "keywords" });
  });
  it("leaves a search string as written, however few works it finds, on a follow-up too", async () => {
    const run = (count: number) => async (q: string) => ({ ok: true, count, canonical: q, top_rows: [] });
    for (const text of ['"kelp" AND "basalt"', "TITLE-ABS-KEY(kelp AND basalt)", "kelp[tiab] NOT basalt[tiab]", '"kelp on basalt"']) {
      for (const followUp of [false, true]) for (const count of [0, 1, 4]) {
        expect(await frontDoor(text, run(count), { oa: fakeApi({}, 9), followUp }), text).toMatchObject({ path: "search_string", preview: { count } });
      }
    }
  });
  // one of each form tokenize() reads, then forms it doesn't know
  const SYNTAX = ["TITLE-ABS-KEY(kelp basalt)", "TS=(kelp basalt)", "TI=BRCA1", "TS=KELP", 'AB="kelp basalt"', "PY=2020", "AUTH(ostrova)", "PUBYEAR > 2015 kelp",
    "(kelp basalt)", "kelp | basalt", "kelp & basalt", "KELP AND BASALT", "kelp OR basalt", "kelp NOT basalt", '"kelp basalt"', "'kelp basalt'", "“kelp basalt”",
    '"kelp basalt"~3', "“kelp basalt”~3", 'stemmed "kelp basalt"', 'kelp ""', '"kelp basalt', "BRCA1[TI]", "KELP[TIAB] BASALT[TIAB]", '"kelp"[mesh]', "kelp (all fields)",
    "BRCA1 NEAR/3 BASALT", "BRCA1 W/3 BASALT", "BRCA1 PRE/3 BASALT", "BRCA1 N/3 BASALT", "BRCA1 NEAR BASALT", "BRCA1 ADJ3 BASALT", "BRCA1 ADJ BASALT",
    "KELP N3 BASALT", "KELP W3 BASALT", "KELP PRE3 BASALT", "KELP ADJ/3 BASALT", "KELP NEAR3 BASALT", "KELP NEAR. BASALT", "KELP {BASALT}",
    "kelp basal*", "k?lp basalt", "kelp$ basalt", "kelp~ basalt", "+kelp +basalt", "BRCA1[gene]", "ti:kelp", "KELP SAME BASALT", "KELP WITH BASALT"];
  it("knows search syntax from plain words", () => {
    for (const text of SYNTAX) expect(hasSearchSyntax(text), text).toBe(true);
    for (const text of ["kelp", "kelp basalt", "KELP BASALT", "Maria Ostrova", "COVID-19 vaccine", "Sjögren's syndrome", "O'Strova", "kelp, basalt", "kelp and basalt",
      "a long phrase with many words not in quotes", "BRCA1", "vitamin B12", "海带 玄武岩", "input/output models"]) expect(hasSearchSyntax(text), text).toBe(false);
  });
  it("never gives up a free answer to search syntax, however few works it finds", async () => {
    const people = [{ id: "https://openalex.org/A5000000001", display_name: "Kelp Basalt Ostrova", works_count: 900 }];
    let free = 0;
    for (const text of SYNTAX) {
      for (const count of [1, 5]) {
        // the API gives the search and its echo the same count (kwSame)
        const oa: Lookup = { ...fakeApi({ "/authors": people }, count), async post(body: any) { return { meta: { count, x_query: { x_new_oql: body.oql } }, results: [] }; } };
        const d = await frontDoor(text, async (q: string) => ({ ok: true, count, canonical: q, top_rows: [] }), { oa });
        // to the model only when the free step had no answer at all, as before #1660: never one held back
        if (d.path === "model") expect(d.weak, text).toBeUndefined();
        else { free++; expect(d, text).toMatchObject({ preview: { count } }); }
      }
    }
    expect(free).toBeGreaterThan(40);
    const plain = await frontDoor("kelp basalt", noRun, { oa: fakeApi({}, 1) });
    expect(plain).toMatchObject({ path: "model", weak: { path: "keywords" } });
  });
  it("asks for publishers once, never again", async () => {
    const once: string[] = [];
    const ok = fakeApi({}, 16050);
    await frontDoor("kelp", noRun, { oa: { ...ok, async get(path: string, params: any, opts?: any) { if (opts?.once) once.push(path); return ok.get(path, params); } } });
    expect(once).toEqual(["/publishers"]);
  });
  it("sends a name with no works on, and keeps a name with one", async () => {
    const person = { id: "https://openalex.org/A5000000001", display_name: "Maria Ostrova", works_count: 40 };
    const api = (count: number): Lookup => ({ ...fakeApi({ "/authors": [person] }, 5),
      async post(body: any) { return { meta: { count, x_query: { x_new_oql: body.oql } }, results: [] }; } });
    expect(await frontDoor("maria ostrova", noRun, { oa: api(0) })).toEqual({ path: "model", tried: ["name"] });
    expect(await frontDoor("maria ostrova", noRun, { oa: api(1) })).toMatchObject({ path: "name", preview: { count: 1 } });
  });
  it("sends keywords that look like a name on, and survives a failed publisher search", async () => {
    const people = [{ id: "https://openalex.org/A5000000001", display_name: "Maria J. Ostrova Lind", works_count: 40 }];
    expect(await frontDoor("maria ostrova", noRun, { oa: fakeApi({ "/authors": people }, 30) }))
      .toMatchObject({ path: "model", tried: ["keywords"], weak: { path: "keywords", preview: { count: 30 } } });
    const press = [{ id: "https://openalex.org/P4310000001", display_name: "Northern Fjord Press", works_count: 90000 }];
    expect(await frontDoor("northern fjord press", noRun, { oa: fakeApi({ "/publishers": press }, 5000) })).toMatchObject({ path: "model", tried: ["keywords"] });
    const ok = fakeApi({}, 16050);
    const down: Lookup = { ...ok, async get(path: string, params: any) { if (path === "/publishers") throw new Error("down"); return ok.get(path, params); } };
    expect(await frontDoor("kelp", noRun, { oa: down })).toMatchObject({ path: "keywords" });
    // one that never answers holds nothing up for long
    const stuck: Lookup = { ...ok, async get(path: string, params: any) { return path === "/publishers" ? new Promise(() => {}) : ok.get(path, params); } };
    expect(await frontDoor("kelp", noRun, { oa: stuck })).toMatchObject({ path: "keywords" });
    // and a question in prose never asks for publishers
    const asked: string[] = [];
    const spy: Lookup = { ...ok, async get(path: string, params: any) { asked.push(path); return ok.get(path, params); } };
    await frontDoor("which countries publish the most about kelp", noRun, { oa: spy });
    expect(asked.length).toBeGreaterThan(0);
    expect(asked).not.toContain("/publishers");
  });
});

describe("DOIs with a label (oxjob #3093)", () => {
  it("reads the DOIs in a citation or a list, and leaves questions about other works to the model", () => {
    expect(listedDois("Tung 2024, JCO, DOI 10.1200/JCO.24.00662")).toEqual(["10.1200/JCO.24.00662"]);
    expect(listedDois("Ann Oncol 2026 (doi 10.1016/j.annonc.2026.09.008, PMID 42906778)")).toEqual(["10.1016/j.annonc.2026.09.008"]);
    expect(listedDois("10.2337/dci24-0032 — ADA/EASD 2024")).toEqual(["10.2337/dci24-0032"]);
    expect(listedDois("find works with these doi 10.1002/2015GB005286,  10.1002/2017GL073174, 10.1002/2017GL074150"))
      .toEqual(["10.1002/2015GB005286", "10.1002/2017GL073174", "10.1002/2017GL074150"]);
    expect(listedDois("papers citing 10.1038/nature12373")).toBeNull();
    expect(listedDois("how many works cite 10.1038/nature12373?")).toBeNull();
    expect(listedDois("papers similar to 10.1038/nature12373")).toBeNull();
    expect(listedDois("kelp forests")).toBeNull();
    expect(doisOql(["10.1/a", "10.1/b"])).toBe("get works where DOI is (10.1/a or 10.1/b)");
  });
  it("answers a pasted DOI or a labelled one on a follow-up too, and never reads other follow-ups", async () => {
    const posts: string[] = [];
    expect(await frontDoor("10.1111/pedi.13406", noRun, { oa: fakeApi({}, 0, posts), followUp: true })).toMatchObject({ path: "id" });
    expect(await frontDoor("Wimmer 2014, J Med Genet (doi 10.1136/jmedgenet-2014-102284)", noRun, { oa: fakeApi({}, 0, posts), followUp: true }))
      .toMatchObject({ path: "id", oql: "get works where DOI is 10.1136/jmedgenet-2014-102284", note: "The work with this DOI." });
    expect(await frontDoor("only open access", noRun, { oa: fakeApi({}, 100), followUp: true })).toEqual({ path: "model", tried: [] });
  });
});

describe("citationShorthand", () => {
  it("reads surname, year and journal as references write them", () => {
    expect(citationShorthand("Tian 2023 (Food Chemistry)")).toEqual({ surname: "Tian", year: 2023, journal: "Food Chemistry" });
    expect(citationShorthand("Xin et al., 2025, International Journal of Geomechanics")).toEqual({ surname: "Xin", year: 2025, journal: "International Journal of Geomechanics" });
    expect(citationShorthand("Belous-Sergeeva, 2018, REPORTER OF THE PRIAZOVSKYI STATE TECHNICAL UNIVERSITY Section Economic sciences"))
      .toMatchObject({ surname: "Belous-Sergeeva", year: 2018 });
    expect(citationShorthand("Boiko, 2019, “International Humanitarian University Herald Jurisprudence”"))
      .toEqual({ surname: "Boiko", year: 2019, journal: "International Humanitarian University Herald Jurisprudence" });
    expect(citationShorthand("Almenräder et al., 2004, Pediatric Anesthesia")).toMatchObject({ surname: "Almenräder" });
    expect(citationShorthand("van der Berg 2019 (Nature)")).toMatchObject({ surname: "van der Berg", journal: "Nature" });
    expect(citationShorthand("Hsiao 2025 (J Mol Diagn)")).toMatchObject({ surname: "Hsiao", journal: "J Mol Diagn" });
  });
  it("leaves prose, plain names and keywords to the other routes", () => {
    expect(citationShorthand("Smith 2020 Nature")).toBeNull();   // no parentheses or comma: prose
    expect(citationShorthand("What has Cheng Xue published since 2024")).toBeNull();
    expect(citationShorthand("kelp forests 2020 (review)")).toBeNull();   // lowercase: not a surname
    expect(citationShorthand("Harvard University")).toBeNull();
    expect(citationShorthand("Smith 2020 (papers since 2015?)")).toBeNull();
  });
  it("matches a journal's name with or without The, and writes one OQL for one or several journals", () => {
    expect(sameJournal("Journal of Cell Biology", ["The Journal of Cell Biology"])).toBe(true);
    expect(sameJournal("ACS Applied Materials & Interfaces", ["ACS Applied Materials & Interfaces"])).toBe(true);
    expect(sameJournal("Cell", ["Cell Reports"])).toBe(false);
    expect(abbreviates("J Mol Diagn", "Journal of Molecular Diagnostics")).toBe(true);
    expect(abbreviates("Ann Surg Oncol", "Annals of Surgical Oncology")).toBe(true);
    expect(abbreviates("J Mol Diagn", "Journal of Molecular Diagnostics and Therapy")).toBe(false);
    expect(abbreviates("Mol Diagn", "Molecular Diagnosis & Therapy")).toBe(false);
    expect(abbreviates("Food Chemistry", "Food Chemistry")).toBe(false);   // the name itself: sameJournal's
    expect(abbreviationSearch("J Mol Diagn")).toBe("mol* diagn*");
    const c = { surname: "Gunwal", year: 2022, journal: "International Journal of Health Sciences" };
    expect(citationOql(c, ["S1"])).toBe('get works from 2022 in (S1) where byline has "Gunwal"');
    expect(citationOql(c, ["S1", "S2"])).toBe('get works from 2022 where source is ((S1) or (S2)) and byline has "Gunwal"');
  });
});

describe("frontDoor's citation route", () => {
  const fs = { id: "https://openalex.org/S98026630", display_name: "Food Chemistry", works_count: 52632 };
  const api = (count: number, posts: string[] = []): Lookup => ({
    async get(path: string) { return path === "/sources" ? { results: [fs] } : { meta: { count: 0 }, results: [] }; },
    async post(body: any) { posts.push(body.oql); return { meta: { count, x_query: { x_new_oql: body.oql } }, results: [{ id: "https://openalex.org/W1", display_name: "A work" }] }; },
  });
  it("answers a few works free, under the title route", async () => {
    const posts: string[] = [];
    expect(await frontDoor("Tian 2023 (Food Chemistry)", noRun, { oa: api(1, posts) })).toMatchObject({
      path: "citation", oql: 'get works from 2023 in (S98026630) where byline has "Tian"',
      note: "The paper with Tian in the byline in Food Chemistry in 2023." });
    expect(posts).toEqual(['get works from 2023 in (S98026630) where byline has "Tian"']);
  });
  it("goes to the model when nothing or too much matches, and never runs on a follow-up", async () => {
    for (const n of [98, 0]) expect(await frontDoor("Tian 2023 (Food Chemistry)", noRun, { oa: api(n) })).toEqual({ path: "model", tried: ["citation"] });
    const posts: string[] = [];
    await frontDoor("Tian 2023 (Food Chemistry)", noRun, { oa: api(1, posts), followUp: true });
    expect(posts).toEqual([]);
  });
});
