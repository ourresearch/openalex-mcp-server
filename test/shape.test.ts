import { describe, it, expect } from "vitest";
import { abstractFromInvertedIndex, shapeWork, shapeEntity, serializeWithinBudget, truncate } from "../src/shape";
import { buildWorkFilter, assertSemanticCompatible, workFilterShape, WORK_TYPES } from "../src/filters";
import { normalizeWorkId, normalizeEntityId, shortId, idList, workPath, entityPath, InvalidIdError, arxivDoi } from "../src/ids";

describe("abstractFromInvertedIndex", () => {
  it("rebuilds word order", () => {
    expect(abstractFromInvertedIndex({ the: [0, 3], cat: [1], sat: [2], mat: [4] })).toBe("the cat sat the mat");
  });
  it("handles null/empty", () => {
    expect(abstractFromInvertedIndex(null)).toBeNull();
    expect(abstractFromInvertedIndex({})).toBeNull();
  });
});

describe("ids", () => {
  it("normalizes work ids", () => {
    expect(normalizeWorkId("https://openalex.org/w2741809807")).toBe("W2741809807");
    expect(normalizeWorkId("10.7717/peerj.4375")).toBe("https://doi.org/10.7717/peerj.4375");
    expect(normalizeWorkId("https://doi.org/10.7717/peerj.4375")).toBe("https://doi.org/10.7717/peerj.4375");
    expect(normalizeWorkId("doi:10.7717/peerj.4375")).toBe("https://doi.org/10.7717/peerj.4375");
    expect(normalizeWorkId("pmid:12345")).toBe("pmid:12345");
    expect(normalizeWorkId("12345")).toBe("pmid:12345");
  });
  it("normalizes entity ids", () => {
    expect(normalizeEntityId("authors", "https://orcid.org/0000-0001-6187-6610")).toBe("https://orcid.org/0000-0001-6187-6610");
    expect(normalizeEntityId("authors", "0000-0001-6187-6610")).toBe("https://orcid.org/0000-0001-6187-6610");
    expect(normalizeEntityId("institutions", "https://ror.org/02y3ad647")).toBe("https://ror.org/02y3ad647");
    expect(normalizeEntityId("institutions", "02y3ad647")).toBe("https://ror.org/02y3ad647");
    expect(normalizeEntityId("sources", "0028-0836")).toBe("issn:0028-0836");
    expect(normalizeEntityId("authors", "a5067184382")).toBe("A5067184382");
  });
  it("reads PMCIDs and MAG ids as path ids", () => {
    expect(normalizeWorkId("PMC1234567")).toBe("pmcid:1234567");
    expect(normalizeWorkId("pmcid:PMC1234567")).toBe("pmcid:1234567");
    expect(normalizeWorkId("pmc: 1234567")).toBe("pmcid:1234567");
    expect(normalizeWorkId("mag:2741809807")).toBe("mag:2741809807");
    expect(normalizeEntityId("institutions", "ror:02y3ad647")).toBe("ror:02y3ad647");
    expect(normalizeEntityId("sources", "wikidata:Q180445")).toBe("wikidata:Q180445");
  });
  it("still reads the forms the API resolved before the id check: ROR and Wikidata URLs, openalex:, website URLs", () => {
    for (const kind of ["institutions", "funders", "publishers"] as const) {
      expect(normalizeEntityId(kind, "https://ror.org/021nxhr62")).toBe("https://ror.org/021nxhr62");
      expect(normalizeEntityId(kind, "ror.org/021nxhr62")).toBe("https://ror.org/021nxhr62");
      expect(entityPath(kind, "https://ror.org/021nxhr62")).toBe(`/${kind}/https://ror.org/021nxhr62`);
    }
    expect(normalizeEntityId("funders", "https://www.wikidata.org/wiki/Q304878")).toBe("wikidata:Q304878");
    expect(normalizeEntityId("funders", "http://www.wikidata.org/entity/q304878")).toBe("wikidata:Q304878");
    for (const kind of ["authors", "institutions", "sources", "publishers"] as const) {
      expect(normalizeEntityId(kind, "https://www.wikidata.org/wiki/Q49108")).toBeNull();
    }
    expect(normalizeEntityId("authors", "openalex:A5067184382")).toBe("A5067184382");
    expect(normalizeWorkId("openalex:W2741809807")).toBe("W2741809807");
    expect(normalizeWorkId("https://openalex.org/works/W2741809807")).toBe("W2741809807");
    expect(workPath("https://openalex.org/works/w2741809807")).toBe("/works/W2741809807");
    expect(normalizeEntityId("authors", "https://openalex.org/authors/A5067184382")).toBe("A5067184382");
    expect(normalizeEntityId("institutions", "https://openalex.org/institutions/I27837315")).toBe("I27837315");
    // the wrong kind, and anything that would leave a dot segment, are still refused
    expect(normalizeEntityId("institutions", "https://openalex.org/authors/A5067184382")).toBeNull();
    for (const bad of ["https://openalex.org/works/../snapshots/credentials", "openalex:../snapshots/credentials", "https://openalex.org/works/..", "openalex:."]) {
      expect(() => workPath(bad)).toThrow(InvalidIdError);
      expect(() => entityPath("funders", bad)).toThrow(InvalidIdError);
    }
  });
  it("refuses anything that is not an id, so no request is built (#1762)", () => {
    const bad = ["../snapshots/credentials", ".", "..", "/snapshots/credentials", "W1/../../snapshots/credentials", "pmcid:../../x", "hello world"];
    for (const s of bad) {
      expect(normalizeWorkId(s)).toBeNull();
      expect(() => workPath(s)).toThrow(InvalidIdError);
      expect(normalizeEntityId("authors", s)).toBeNull();
      expect(() => entityPath("authors", s)).toThrow(InvalidIdError);
    }
    // a DOI with a dot segment, alone or inside a free-text reference
    for (const s of ["10.1234/../../../../../snapshots/credentials", "doi:10.1234/../../../../../snapshots/credentials", "10.1234/./x", "10.1234/x/.."]) {
      expect(normalizeWorkId(s)).toBeNull();
      expect(() => workPath(s)).toThrow(InvalidIdError);
    }
    expect(() => entityPath("sources", "wikidata:../../snapshots/credentials")).toThrow(InvalidIdError);
    expect(() => entityPath("institutions", "A5067184382")).toThrow(/institutions/);
  });
  it("builds paths that stay under /works/ and /<entity>/ after URL parsing", () => {
    const resolved = (p: string) => new URL("https://api.openalex.org" + p).pathname;
    expect(workPath("W2741809807")).toBe("/works/W2741809807");
    expect(workPath("https://doi.org/10.7717/peerj.4375/")).toBe("/works/https%3A//doi.org/10.7717/peerj.4375/");
    expect(workPath("10.1093/nar/gkaa1100")).toBe("/works/https%3A//doi.org/10.1093/nar/gkaa1100");
    expect(workPath("10.1002/(SICI)1097-4636(199712)37:4<1::AID>3.0.CO;2-#")).toBe("/works/https%3A//doi.org/10.1002/(SICI)1097-4636(199712)37%3A4%3C1%3A%3AAID%3E3.0.CO%3B2-%23");
    expect(entityPath("authors", "0000-0001-6187-6610")).toBe("/authors/https://orcid.org/0000-0001-6187-6610");
    expect(entityPath("sources", "0028-0836")).toBe("/sources/issn:0028-0836");
    for (const id of ["W1", "10.1093/nar/gkaa1100", "10.1234/%2e%2e/x", "10.1234/x?y#z", "10.1234/a\\..\\..\\b", "pmid:1"]) {
      expect(resolved(workPath(id))).toMatch(/^\/works\//);
    }
    for (const id of ["A1", "0000-0001-6187-6610", "orcid:0000-0001-6187-6610"]) expect(resolved(entityPath("authors", id))).toMatch(/^\/authors\//);
  });
  it("shortId + idList", () => {
    expect(shortId("https://openalex.org/A5067184382")).toBe("A5067184382");
    expect(idList(["https://openalex.org/A1, A2", "a3"])).toEqual(["A1", "A2", "A3"]);
  });
});

describe("buildWorkFilter", () => {
  it("adds no retracted filter: the API's default view hides pulled works, include_pulled is a URL parameter (oxjob #2264)", () => {
    expect(buildWorkFilter({})).toBeNull();
    expect(buildWorkFilter({ raw_filter: "is_retracted:true" })).toBe("is_retracted:true");
  });
  it("builds year ranges", () => {
    expect(buildWorkFilter({ from_year: 2020, to_year: 2024 })).toBe("publication_year:2020-2024");
    expect(buildWorkFilter({ from_year: 2020 })).toBe("publication_year:>2019");
    expect(buildWorkFilter({ to_year: 2020 })).toBe("publication_year:<2021");
    expect(buildWorkFilter({ from_year: 2020, to_year: 2020 })).toBe("publication_year:2020");
    expect(() => buildWorkFilter({ from_year: 2024, to_year: 2020 })).toThrow();
  });
  it("joins ids and composes", () => {
    const f = buildWorkFilter({
      author_ids: ["https://openalex.org/A1", "A2"],
      types: ["article", "review"],
      min_citations: 100,
      open_access_only: true,
      countries: ["us", "gb"],
      raw_filter: "has_abstract:true",
    });
    expect(f).toBe(
      "type:article|review,is_oa:true,cited_by_count:>99,authorships.author.id:A1|A2,authorships.institutions.country_code:US|GB,has_abstract:true"
    );
  });
  it("topic_ids is the primary topic (as OQL and group_by); any_topic_ids is any of them (oxjob #1885)", () => {
    expect(buildWorkFilter({ topic_ids: ["https://openalex.org/T10878", "T10102"] })).toBe("primary_topic.id:T10878|T10102");
    expect(buildWorkFilter({ any_topic_ids: ["T10878"] })).toBe("topics.id:T10878");
  });
  it("offers no retired work types: libguides (oxjob #1647) and grant (oxjob #1836)", () => {
    expect(WORK_TYPES).toHaveLength(25);
    expect(workFilterShape.types.safeParse(["libguides"]).success).toBe(false);
    expect(workFilterShape.types.safeParse(["grant"]).success).toBe(false);
    expect(workFilterShape.types.safeParse(["article", "conference-paper"]).success).toBe(true);
  });
  it("offers study-registration, added 7 Nov 2026 (oxjob #2063)", () => {
    expect(workFilterShape.types.safeParse(["study-registration"]).success).toBe(true);
    expect(buildWorkFilter({ types: ["study-registration"] })).toBe("type:study-registration");
  });
  it("rejects semantic-incompatible filters", () => {
    expect(() => assertSemanticCompatible({ min_citations: 5 })).toThrow(/min_citations/);
    expect(() => assertSemanticCompatible({ countries: ["US"] })).toThrow(/countries/);
    expect(() => assertSemanticCompatible({ from_year: 2020 })).not.toThrow();
    // oxjob #2003: the API refuses a sort with semantic search; say so before the call
    expect(() => assertSemanticCompatible({ sort: "publication_date" })).toThrow(/keyword mode/);
    expect(() => assertSemanticCompatible({ sort: "relevance" })).not.toThrow();
  });
});

const sampleWork = {
  id: "https://openalex.org/W2741809807",
  doi: "https://doi.org/10.7717/peerj.4375",
  display_name: "The state of OA",
  publication_year: 2018,
  type: "article",
  authorships: [
    { author: { id: "https://openalex.org/A1", display_name: "Heather Piwowar", orcid: "https://orcid.org/0000-0003-1613-5981" }, institutions: [{ display_name: "Impactstory" }], author_position: "first", is_corresponding: true },
    { author: { id: "https://openalex.org/A2", display_name: "Jason Priem" }, institutions: [] },
    { author: { id: "https://openalex.org/A3", display_name: "C" }, institutions: [] },
    { author: { id: "https://openalex.org/A4", display_name: "D" }, institutions: [] },
    { author: { id: "https://openalex.org/A5", display_name: "E" }, institutions: [] },
    { author: { id: "https://openalex.org/A6", display_name: "F" }, institutions: [] },
    { author: { id: "https://openalex.org/A7", display_name: "G" }, institutions: [] },
  ],
  primary_location: { source: { id: "https://openalex.org/S1983995261", display_name: "PeerJ" }, landing_page_url: "https://peerj.com/articles/4375", license: "cc-by" },
  open_access: { is_oa: true, oa_status: "gold", oa_url: "https://peerj.com/articles/4375.pdf" },
  cited_by_count: 1254,
  fwci: 41.23456,
  primary_topic: { id: "https://openalex.org/T10102", display_name: "scientometrics", subfield: { display_name: "Stats" }, field: { display_name: "Decision" }, domain: { display_name: "Social" } },
  abstract_inverted_index: { Despite: [0], growing: [1], interest: [2] },
  is_retracted: false,
  relevance_score: 12.3456789,
  referenced_works_count: 44,
  counts_by_year: [{ year: 2024, cited_by_count: 100 }],
  biblio: { volume: "6", first_page: "e4375" },
};

describe("shapeWork", () => {
  it("compact list shape", () => {
    const s = shapeWork(sampleWork, { abstractChars: 500 }) as any;
    expect(s.id).toBe("W2741809807");
    expect(s.doi).toBe("10.7717/peerj.4375");
    expect(s.authors).toEqual(["Heather Piwowar (Impactstory)", "Jason Priem", "C", "D", "E", "+2 more"]);
    expect(s.venue).toBe("PeerJ");
    expect(s.fwci).toBe(41.23);
    expect(s.abstract).toBe("Despite growing interest");
    expect(s.primary_topic).toBe("scientometrics");
    expect(s.is_retracted).toBeUndefined();
    expect(s.openalex_url).toBe("https://openalex.org/W2741809807");
    expect("authors" in s && Array.isArray(s.authors)).toBe(true);
  });
  it("full shape", () => {
    const s = shapeWork(sampleWork, { full: true }) as any;
    expect(s.authors).toHaveLength(7);
    expect(s.authors[0]).toEqual({ name: "Heather Piwowar", id: "A1", orcid: "0000-0003-1613-5981", position: "first", is_corresponding: true, institutions: ["Impactstory"] });
    expect(s.primary_topic.name).toBe("scientometrics");
    expect(s.pages).toBe("e4375");
    expect(s.citations_by_year).toEqual([{ year: 2024, citations: 100 }]);
    expect(s.authors_total).toBeUndefined();
  });

  it("full shape carries the arXiv id, an old-style one with its archive (oxjob #2177)", () => {
    const arxiv = (url?: string) => (shapeWork({ ...sampleWork, ids: { arxiv: url } }, { full: true }) as any).arxiv;
    expect(arxiv("https://arxiv.org/abs/0704.0028")).toBe("0704.0028");
    expect(arxiv("https://arxiv.org/abs/hep-th/9901001")).toBe("hep-th/9901001");
    expect(arxiv()).toBeUndefined();
  });

  it("full shape says an author's type when the API types it, and nothing for untyped authors (oxjob #2540)", () => {
    const agent = { author: { id: "https://openalex.org/A9", display_name: "AIRev 2", type: "software-agent" }, institutions: [], author_position: "first" };
    const s = shapeWork({ ...sampleWork, authorships: [agent, ...sampleWork.authorships] }, { full: true }) as any;
    expect(s.authors[0]).toEqual({ name: "AIRev 2", id: "A9", type: "software-agent", position: "first" });
    expect(s.authors[1].type).toBeUndefined();
  });
  it("full shape keeps every year and the unrounded percentile (oxjob #1885)", () => {
    const years = Array.from({ length: 15 }, (_, i) => ({ year: 2026 - i, cited_by_count: i + 1 }));
    const s = shapeWork({ ...sampleWork, counts_by_year: years, citation_normalized_percentile: { value: 0.99997717 } }, { full: true }) as any;
    expect(s.citations_by_year).toHaveLength(15);
    expect(s.citations_by_year.reduce((n: number, c: any) => n + c.citations, 0)).toBe(120);
    expect(s.citation_percentile).toBe(0.99997717);
  });
  it("a big collaboration lists the first 100, the last and the corresponding authors, numbered (oxjob #1885)", () => {
    const authorships = Array.from({ length: 1011 }, (_, i) => ({
      author: { id: `https://openalex.org/A${i + 1}`, display_name: `Author ${i + 1}` },
      author_position: i === 0 ? "first" : i === 1010 ? "last" : "middle",
      is_corresponding: i === 499,
      institutions: [{ display_name: "LIGO Laboratory, California Institute of Technology" }, { display_name: "Some University" }],
    }));
    const s = shapeWork({ ...sampleWork, authorships }, { full: true }) as any;
    expect(s.authors_total).toBe(1011);
    expect(s.authors).toHaveLength(102);
    expect(s.authors[0]).toMatchObject({ n: 1, name: "Author 1", position: "first" });
    expect(s.authors[99].n).toBe(100);
    expect(s.authors[100]).toMatchObject({ n: 500, is_corresponding: true });
    expect(s.authors[101]).toMatchObject({ n: 1011, position: "last" });
    expect(s.authors_note).toMatch(/102 of 1011 authors/);
    expect(s.abstract).toBe("Despite growing interest");
    const text = serializeWithinBudget(s);
    expect(JSON.parse(text).oa_status).toBe("gold");
    expect(JSON.parse(text).truncation_note).toBeUndefined();
    // a record that flags the whole byline corresponding keeps at most 10 more of them
    const allCorresponding = shapeWork({ ...sampleWork, authorships: authorships.map((a) => ({ ...a, is_corresponding: true })) }, { full: true }) as any;
    expect(allCorresponding.authors).toHaveLength(111);
    expect(allCorresponding.authors.at(-1).n).toBe(1011);
  });
});

describe("shapeEntity", () => {
  it("author", () => {
    const a = shapeEntity("authors", {
      id: "https://openalex.org/A5067184382", display_name: "Jennifer A. Doudna", orcid: "https://orcid.org/0000-0001-9161-999X",
      works_count: 682, cited_by_count: 121742, summary_stats: { h_index: 150 },
      last_known_institutions: [{ display_name: "UC Berkeley" }],
      topics: [{ display_name: "CRISPR" }], affiliations: [{ institution: { display_name: "UC Berkeley", id: "https://openalex.org/I1" }, years: [2020, 2018] }],
    }) as any;
    expect(a).toMatchObject({ id: "A5067184382", orcid: "0000-0001-9161-999X", h_index: 150, current_institutions: ["UC Berkeley"], topics: ["CRISPR"] });
    expect(a.affiliation_history).toBeUndefined();
    const full = shapeEntity("authors", { id: "A1", affiliations: [{ institution: { display_name: "X" }, years: [2020, 2018] }] }, true) as any;
    expect(full.affiliation_history[0].years).toBe("2018-2020");
  });
});

describe("serializeWithinBudget", () => {
  it("drops abstracts then trims results", () => {
    const results = Array.from({ length: 40 }, (_, i) => ({ id: `W${i}`, abstract: "x".repeat(3000) }));
    const text = serializeWithinBudget({ results }, 20_000);
    const parsed = JSON.parse(text);
    expect(parsed.results[0].abstract).toBeUndefined();
    expect(parsed.truncation_note).toMatch(/Abstracts omitted/);
    expect(text.length).toBeLessThanOrEqual(20_000);
    const big = Array.from({ length: 400 }, (_, i) => ({ id: `W${i}`, title: "t".repeat(100) }));
    const t2 = serializeWithinBudget({ results: big }, 5_000);
    expect(t2.length).toBeLessThanOrEqual(5_000);
    expect(JSON.parse(t2).truncation_note).toMatch(/trimmed/);
  });
  it("one record too big for the budget is trimmed by structure, never sliced (oxjob #1885)", () => {
    const record = {
      id: "W1", title: "Big", oa_status: "gold", abstract: "a ".repeat(2000),
      authors: Array.from({ length: 3000 }, (_, i) => ({ name: `Author number ${i}`, institutions: ["Institute of Physics"] })),
    };
    const text = serializeWithinBudget(record, 20_000);
    expect(text.length).toBeLessThanOrEqual(20_000);
    const parsed = JSON.parse(text);
    expect(parsed.oa_status).toBe("gold");
    expect(parsed.abstract.length).toBeGreaterThan(1000);
    expect(parsed.authors.length).toBeGreaterThan(50);
    expect(parsed.authors.length).toBeLessThan(3000);
    expect(parsed.truncation_note).toMatch(/authors keeps the first \d+ of 3000/);
  });
  it("a single huge result after result trimming is still valid JSON within budget", () => {
    const one = { id: "W1", authors: Array.from({ length: 5000 }, (_, i) => `Author ${i}`) };
    const text = serializeWithinBudget({ results: [one, one] }, 10_000);
    expect(text.length).toBeLessThanOrEqual(10_000);
    const parsed = JSON.parse(text);
    expect(parsed.results).toHaveLength(1);
    expect(parsed.truncation_note).toMatch(/results\[0\]\.authors keeps the first/);
  });
  it("long text with no lists is shortened, still valid JSON", () => {
    const text = serializeWithinBudget({ id: "W1", abstract: "word ".repeat(10_000) }, 5_000);
    expect(text.length).toBeLessThanOrEqual(5_000);
    expect(JSON.parse(text).truncation_note).toMatch(/abstract shortened/);
  });
  it("truncate at word boundary", () => {
    expect(truncate("hello brave new world", 12)).toBe("hello brave…");
  });
});

import { RETRACTION_WARNING } from "../src/shape";

describe("retracted works lead with the flag (oxjob #1281)", () => {
  const retracted = { ...sampleWork, is_retracted: true };
  it("list rows put is_retracted first", () => {
    const s = shapeWork(retracted) as any;
    expect(Object.keys(s)[0]).toBe("is_retracted");
    expect(s.warning).toBeUndefined();
  });
  it("full records put the warning second", () => {
    const s = shapeWork(retracted, { full: true }) as any;
    expect(Object.keys(s).slice(0, 2)).toEqual(["is_retracted", "warning"]);
    expect(s.warning).toBe(RETRACTION_WARNING);
  });
});

describe("arXiv ids (oxjob #2157)", () => {
  it.each([
    ["arxiv:2305.18290", "10.48550/arxiv.2305.18290"],
    ["arXiv:2305.18290v2", "10.48550/arxiv.2305.18290"],
    ["https://arxiv.org/abs/2305.18290", "10.48550/arxiv.2305.18290"],
    ["https://arxiv.org/pdf/2305.18290v2.pdf", "10.48550/arxiv.2305.18290"],
    ["arxiv.org/abs/1706.03762", "10.48550/arxiv.1706.03762"],
    ["2305.18290", "10.48550/arxiv.2305.18290"],
    ["arXiv:hep-th/9711200v3", "10.48550/arxiv.hep-th/9711200"],
    ["arXiv:math.AG/0309136", "10.48550/arxiv.math/0309136"],
  ])("%s -> %s", (input, doi) => {
    expect(arxivDoi(input)).toBe(doi);
    expect(normalizeWorkId(input)).toBe("https://doi.org/" + doi);
    expect(workPath(input)).toBe("/works/" + encodeURIComponent("https://doi.org/" + doi).replace(/%2F/g, "/"));
  });

  it.each(["arxiv:", "arxiv:notanid", "2305.183", "12345678", "W2741809807", "10.48550/arxiv.2305.18290", "https://arxiv.org/list/hep-th/new"])(
    "%s is not an arXiv id", (input) => {
      expect(arxivDoi(input)).toBeNull();
    });

  it("a DOI and a PMID still win their own forms", () => {
    expect(normalizeWorkId("10.48550/arXiv.2305.18290")).toBe("https://doi.org/10.48550/arXiv.2305.18290");
    expect(normalizeWorkId("12345678")).toBe("pmid:12345678");
  });
});

