import { describe, it, expect } from "vitest";
import { allWords, matchFreeText, orFallbackWords, someWords } from "../src/references";
import { OpenAlexError, type OpenAlexClient } from "../src/openalex";

/** A fake client: answers each /works call by its filter, and records the filters asked for. */
function fakeClient(answer: (filter: string) => any[]) {
  const filters: string[] = [];
  const client = { get: async (_path: string, params: any) => { filters.push(params.filter); return { meta: {}, results: answer(params.filter) }; } };
  return { client: client as unknown as OpenAlexClient, filters };
}

const work = (id: string, title: string, year: number, extra: Record<string, any> = {}) => ({
  id: `https://openalex.org/${id}`, display_name: title, publication_year: year, type: "article",
  authorships: [{ author: { display_name: extra.author ?? "Nobody" } }], primary_location: { source: { display_name: extra.venue ?? null } },
  biblio: extra.biblio ?? {}, doi: extra.doi ?? `https://doi.org/10.1/${id}`, cited_by_count: extra.cites ?? 0, ...(extra.type ? { type: extra.type } : {}),
});

describe("matchFreeText", () => {
  it("stops after one search on an exact, corroborated title", async () => {
    const lecun = work("W2919115771", "Deep learning", 2015, { author: "Yann LeCun", biblio: { volume: "521", first_page: "436" } });
    const { client, filters } = fakeClient((f) => (f.startsWith("title.search:Deep AND learning") ? [lecun] : []));
    const m = await matchFreeText(client, "LeCun Y, Bengio Y, Hinton G. Deep learning. Nature. 2015;521(7553):436-444.", "id");
    expect(m.match).toBe("exact");
    expect(m.work.id).toBe(lecun.id);
    expect(filters).toEqual(["title.search:Deep AND learning"]);
  });

  it("falls back to some of the title's words when the all-words search misses (a typo)", async () => {
    const oa = work("W2741809807", "The state of OA: a large-scale analysis of the prevalence and impact of Open Access articles", 2018, { author: "Heather Piwowar" });
    const { client, filters } = fakeClient((f) => (f.includes(" OR ") ? [oa] : []));
    const m = await matchFreeText(client, "Piwowar H et al. The state of open access: a large scale analysis of the prevalance and impact of open access articles. PeerJ 2018.", "id");
    expect(m.work?.id).toBe(oa.id);
    expect(m.match).not.toBe("none");
    expect(filters).toContain("title.search:(state OR large OR prevalance) AND (access OR scale OR articles)");
  });

  it("picks the co-published copy whose volume and pages the citation states", async () => {
    const t = "Preferred reporting items for systematic reviews and meta-analyses: the PRISMA statement";
    const bmj = work("W2156098321", t, 2009, { author: "David Moher", venue: "BMJ", biblio: { volume: "339", first_page: "b2535" }, cites: 83810 });
    const plos = work("W4294215472", t, 2009, { author: "David Moher", venue: "PLoS Medicine", biblio: { volume: "6", first_page: "e1000097" }, cites: 63978 });
    const { client } = fakeClient((f) => (f.includes("publication_year") ? [bmj, plos] : [bmj]));
    const m = await matchFreeText(client, `Moher D, Liberati A, Tetzlaff J, Altman DG; PRISMA Group. ${t}. PLoS Med. 2009;6(7):e1000097.`, "id");
    expect(m.work.id).toBe(plos.id);
  });

  it("answers with the book, not a review of it, when the citation names the publisher", async () => {
    const review = work("W2989411908", "The Nazi Connection: Eugenics, American Racism, and German National Socialism.", 1995, { author: "Stefan Kühl", type: "article" });
    const book = work("W4388057633", "The Nazi Connection", 1994, { author: "Stefan Kühl", type: "book", cites: 304 });
    const { client } = fakeClient((f) => (f.includes("publication_year") ? [book] : [review]));
    const m = await matchFreeText(client, "Kühl, S. (1994). The Nazi connection: Eugenics, American racism, and German national socialism. New York: Oxford University Press.", "id");
    expect(m.work.id).toBe(book.id);
  });

  it("answers with the published version, not the preprint, when the citation names no preprint server", async () => {
    const t = "From Monge to Higgs: a survey of distance computations in noncommutative geometry";
    const preprint = work("W4298235936", t, 2016, { author: "Pierre Martinetti", type: "preprint", cites: 0 });
    const chapter = work("W2336708343", t, 2016, { author: "Pierre Martinetti", type: "other", cites: 8 });
    const { client } = fakeClient(() => [preprint, chapter]);
    const m = await matchFreeText(client, `Martinetti P (2016) ${t}. In: Noncommutative geometry and optimal transport, vol 676`, "id");
    expect(m.work.id).toBe(chapter.id);
    const m2 = await matchFreeText(client, `Martinetti P (2016) ${t}. arXiv:1604.00499`, "id");
    expect(m2.work.id).not.toBe(undefined);
  });

  it("never answers with a venue record or a one-word title met through a venue fragment", async () => {
    const venue = work("W2612690371", "Advances in Neural Information Processing Systems 29", 2016, { type: "book" });
    const surf = work("W2798891709", "SuRF", 2018);
    const { client } = fakeClient(() => [venue, surf]);
    const m1 = await matchFreeText(client, "Vaswani A, Shazeer N, Parmar N, et al. Attention is all you need. Advances in Neural Information Processing Systems. 2017;30.", "id");
    expect(m1.match).toBe("none");
    const m2 = await matchFreeText(client, "Ning, Q., Lan, L., Zhu, L.: Microstructure and mechanical properties of SiC-reinforced Inconel 718 composites. Surf. Coat. Technol., 463 (2023)", "id");
    expect(m2.match).toBe("none");
  });

  it("still says none for a fabricated reference", async () => {
    const { client } = fakeClient(() => [work("W1", "Urban heat islands and bird migration", 2015, { author: "Ann Other" })]);
    const m = await matchFreeText(client, "Smith J, Lee K. Quantum entanglement effects on songbird migration in urban heat islands. Nature. 2019;570:123-130.", "id");
    expect(m.match).toBe("none");
  });

  it("answers from the fallbacks when the first search fails", async () => {
    const hit = work("W2", "Basic local alignment search tool", 1990, { author: "Stephen Altschul" });
    const { client } = fakeClient((f) => { if (!f.includes(" OR ")) throw new Error("400"); return [hit]; });
    const m = await matchFreeText(client, "Altschul SF, Gish W, Miller W, Myers EW, Lipman DJ. Basic local alignment search tool. J Mol Biol. 1990;215(3):403-10.", "id");
    expect(m.work?.id).toBe(hit.id);
  });
});

describe("orFallbackWords", () => {
  it("keeps at most six specific words, longest first", () => {
    const w = orFallbackWords("Analysis of relative gene expression data using real-time quantitative PCR and the 2(-Delta Delta C(T)) Method");
    expect(w.length).toBeLessThanOrEqual(6);
    expect(w).toContain("quantitative");
    expect(w).not.toContain("analysis");
  });
  it("searches words of other scripts as they are written: the index tells й from и", () => {
    expect(orFallbackWords("Английский язык")).toEqual(["английский", "язык"]);
  });
});

describe("someWords", () => {
  it("asks for a word from each half, the halves taking turns through the title, within the proxy's five operators", () => {
    const some = someWords("Tom Woodin, Working-Class Writing and Publishing in the Late Twentieth-Century: Literature, Culture and Community (Manchester")!;
    const [a, b] = some.split(" AND ").map((h) => h.slice(1, -1).split(" OR "));
    expect([a!.length, b!.length]).toEqual([3, 3]);
    expect(some.match(/\b(?:AND|OR)\b/g)).toHaveLength(5);
  });
  it("is an OR of two or three words, and nothing for one", () => {
    expect(someWords("Английский язык")).toBe("английский OR язык");
    expect(someWords("Kelp")).toBeNull();
  });
});

describe("allWords", () => {
  it.each([
    ["Attention is all you need", "Attention AND is all you need"],
    ["Cats and dogs OR birds", "Cats AND and dogs or birds"],
    ["– Heat (transfer) 2.0 &", "– Heat AND transfer 2.0 &"],
    ["Kelp", "Kelp"],
    ["深度学习", "深度学习"],
    ["***", ""],
  ])("puts one AND between two words: %s", (title, search) => expect(allWords(title)).toBe(search));
});

describe("what is sent as a search", () => {
  it.each([
    ["Smith J. cancer OR tumor OR gene OR cell OR protein OR therapy OR mice OR human OR clinical OR model OR study. J Test 2020."],
    ["Smith J. can* ther* pro* gen* cel* hum* mic* stu* mod* cli*. J Test 2020."],
    ["Smith J. \"((((open access)))) AND (NOT (impact)) ~10 ^5. J Test 2020."],
    ["Smith J. !cancer|tumor|gene,is_retracted:true,publication_year:2020. J Test 2020."],
    ["SMITH J. CORAL REEFS DO NOT RECOVER AND KELP OR SEAGRASS DECLINES: WHAT NEXT? ECOLOGY, 2020."],
  ])("is plain words: %s", async (citation) => {
    const { client, filters } = fakeClient(() => []);
    await matchFreeText(client, citation, "id");
    expect(filters.length).toBeGreaterThan(0);
    for (const f of filters) {
      const [, text, rest] = f.match(/^title\.search:([^,]*)(,publication_year:\d{4}-\d{4})?$/) ?? [];
      expect([f, text !== undefined]).toEqual([f, true]);
      expect((text!.match(/\b(?:AND|OR|NOT)\b/g) ?? []).length).toBeLessThanOrEqual(5);
      if (/\bOR\b/.test(text!)) {   // the checker's own fallback
        const some = String.raw`[\p{L}\p{N}]+(?: OR [\p{L}\p{N}]+)+`;
        expect([rest, text]).toEqual([undefined, expect.stringMatching(new RegExp(`^(?:${some}|\\(${some}\\) AND \\(${some}\\))$`, "u"))]);
      } else {
        expect(text!.replace(" AND ", " ")).not.toMatch(/[*?~"|!()^]|\b(AND|NOT)\b/);   // one AND, ours
      }
    }
  });
  it("sends nothing when there are no words", async () => {
    const { client, filters } = fakeClient(() => []);
    expect((await matchFreeText(client, "!!! ***", "id")).match).toBe("none");
    expect(filters).toEqual([]);
  });
});

describe("what a miss rests on", () => {
  const citation = "Smith J. Songbird migration in urban heat islands. Ecology. 2019;570:123-130.";
  const near = work("W3", "Songbird migration in urban gardens and parks", 2019);
  it("says when a search failed, but not when the API refused its wording", async () => {
    for (const [status, failed] of [[500, true], [400, false]] as const) {
      const { client } = fakeClient((f) => { if (f.includes(" OR ")) throw new OpenAlexError("x", status); return []; });
      expect((await matchFreeText(client, citation, "id")).search_failed).toBe(failed);
    }
  });
  it.each([
    [{ picked: true, best: 0, p: 0.9, none: 0.1 }, "picked"], [{ picked: false, best: 0, p: 0.1, none: 0.8, unknown: 0.1 }, "none"],
    [{ picked: false, best: 0, p: 0.1, none: 0.3, unknown: 0.6 }, "unknown"], [null, "unavailable"],
  ])("says what Jev said: %j is %s", async (answer, jev) => {
    const { client } = fakeClient(() => [near]);
    expect((await matchFreeText(client, citation, "id", async () => answer)).jev).toBe(jev);
  });
});

describe("a reference that prints no title", () => {
  const PRD = "Physical review. D. Particles, fields, gravitation, and cosmology";
  const thermal = work("W10", "Thermal operator and cutting rules at finite temperature", 2006, { author: "Fernando Brandt", venue: PRD, biblio: { volume: "74", first_page: "085006" } });
  const same = work("W11", "Fish stocks of the northern shelf", 2006, { author: "Ada Kelp", venue: "Marine Policy", biblio: { volume: "74", first_page: "085006" } });
  const citation = "F. Brandt, Phys. Rev. D 74, 085006 (2006)";
  const numbered = (...works: any[]) => fakeClient((f) => (f.startsWith("biblio.") ? works : []));
  const seen: any[][] = [];
  const pickFirst = async (_c: string, _y: number | null, works: any[]) => { seen.push(works); return { picked: true, best: 0, p: 0.95, none: 0.05 }; };

  it("is searched by volume, first page and year, beside the other fallbacks", async () => {
    const named = work("W14", "Phys. Rev. D", 2004);
    const { client, filters } = fakeClient((f) => (f.startsWith("biblio.") ? [same, thermal] : [named]));
    const m = await matchFreeText(client, citation, "id", pickFirst);
    expect(filters).toContain("biblio.volume:74,biblio.first_page:085006,publication_year:2005-2007");
    expect(m.work.id).toBe(thermal.id);
    expect(seen.at(-1)!.map((w) => w.id)).toEqual([thermal.id, same.id]);   // the author and the venue fit; a work named like the venue is left out
  });
  it("shows Jev every work with the numbers, best fit first", async () => {
    const { client } = numbered(same, thermal);
    await matchFreeText(client, "Phys. Rev. D 74, 085006 (2006)", "id", pickFirst);
    expect(seen.at(-1)!.map((w) => w.id)).toEqual([thermal.id, same.id]);
  });
  it("accepts nothing on numbers alone: Jev may say none, and without Jev there is no match", async () => {
    const { client } = numbered(thermal);
    expect((await matchFreeText(client, citation, "id", async () => ({ picked: false, best: 0, p: 0.1, none: 0.9 }))).match).toBe("none");
    expect((await matchFreeText(client, citation, "id", async () => null)).match).toBe("none");
    expect((await matchFreeText(client, citation, "id")).match).toBe("none");
  });
  it("is an error, not a miss, when every title search failed and the numbers found nothing", async () => {
    const { client } = fakeClient((f) => { if (f.startsWith("biblio.")) return []; throw new OpenAlexError("x", 500); });
    await expect(matchFreeText(client, citation, "id")).rejects.toThrow("x");
  });
  it("is not settled by a work named like its author", async () => {
    const book = work("W12", "Brandt", 2006, { type: "book" });
    const { client } = fakeClient((f) => (f.startsWith("biblio.") ? [thermal] : [book]));
    expect((await matchFreeText(client, "Brandt et al., Phys. Rev. D 74 (2006) 085006", "id", async (_c, _y, ws) => ({ picked: true, best: ws.findIndex((w) => w.id === thermal.id), p: 0.95 }))).work.id).toBe(thermal.id);
  });
  it("asks for two places at most, and for none when no year is stated", async () => {
    const byNumber = async (c: string) => { const { client, filters } = numbered(); await matchFreeText(client, c, "id"); return filters.filter((f) => f.startsWith("biblio.")).length; };
    expect(await byNumber("Brandt, Phys. Rev. D 74, 085006; 75, 12; 76, 13 (2006)")).toBe(2);
    expect(await byNumber("Brandt, Phys. Rev. D 74, 085006")).toBe(0);
  });
  it("is the only kind narrowed to works with its numbers: a printed title that nearly fits keeps the others beside it", async () => {
    const own = work("W15", "A Statistical Model for Urban Radio Propogation", 1977, { author: "Hajime Suzuki", venue: "IRE Transactions on Communications Systems", biblio: { volume: "25", first_page: "673" } });
    const other = work("W16", "Radio propagation in urban areas", 1978, { author: "Anita Longley" });
    const { client } = fakeClient((f) => (f.startsWith("biblio.") ? [own] : f.includes(" OR ") ? [own, other] : []));
    await matchFreeText(client, "Suzuki, H. (1977). A statistical model for urban radio propagation. IEEE Transactions on Communications, 25, 673–680.", "id", pickFirst);
    expect(seen.at(-1)!.map((w) => w.id)).toEqual([own.id, other.id]);
  });
  it("costs a reference whose title matched nothing more", async () => {
    const { client, filters } = fakeClient(() => [work("W13", "Songbird migration in urban heat islands", 2019, { author: "Jo Smith" })]);
    await matchFreeText(client, "Smith J. Songbird migration in urban heat islands. Ecology. 2019;570:123-130.", "id");
    expect(filters).toHaveLength(1);
  });
});

describe("a printed title with another paper's numbers", () => {
  const fintech = "Kim Y, Lee J, Shin J (2020) Dynamic capabilities, innovation strategies, and firm performance in small and medium-sized financial technology (FinTech) companies. Sustainability 12(3):851";
  const never = async () => { throw new Error("Jev was asked"); };
  it.each([["other authors", "Wei Zhang"], ["the same authors", "Yong Kim"]])("is not found, nor put to Jev: %s", async (_k, author) => {
    const bikes = work("W20", "Understanding the usage of dockless bike sharing in Shanghai", 2020, { author, venue: "Sustainability", biblio: { volume: "12", first_page: "851" } });
    const { client, filters } = fakeClient((f) => (f.startsWith("biblio.") ? [bikes] : []));
    const m = await matchFreeText(client, fintech, "id", never);
    expect(filters.some((f) => f.startsWith("biblio.volume:12,biblio.first_page:851"))).toBe(true);
    expect([m.match, m.work]).toEqual(["none", null]);
  });
  it("is not put to Jev when the title is one word either", async () => {
    const bikes = work("W20", "Understanding the usage of dockless bike sharing in Shanghai", 2020, { author: "Yong Kim", venue: "Sustainability", biblio: { volume: "12", first_page: "851" } });
    const { client } = fakeClient((f) => (f.startsWith("biblio.") ? [bikes] : []));
    expect((await matchFreeText(client, "Kim Y, Lee J (2020) Kelp. Sustainability 12(3):851", "id", never)).match).toBe("none");
  });
  it("is found by its numbers when the record's title is the printed one, spelled another way", async () => {
    const own = work("W21", "Dynamic capability, innovation strategy and firm performance in small and medium sized FinTech companies", 2020, { author: "Yong Kim", venue: "Sustainability", biblio: { volume: "12", first_page: "851" } });
    const { client } = fakeClient((f) => (f.startsWith("biblio.") ? [own] : []));
    expect((await matchFreeText(client, fintech, "id", async () => ({ picked: true, best: 0, p: 0.95 }))).work.id).toBe(own.id);
  });
});
