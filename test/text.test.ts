import { describe, it, expect } from "vitest";
import { titleCoverage, queryCoverage, extractYear, extractDoi, guessSurnames, titleHypotheses, venueness, venueCoverage, mainTitle, tokens, plainWords, volumePages, unexplainedWords } from "../src/text";

const guessTitle = (citation: string) => titleHypotheses(citation)[0]!;

// Citation styles the old guesser got wrong (oxjob #1328): the expected title is the first guess.
const STYLES: Array<[string, string]> = [
  ["LeCun Y, Bengio Y, Hinton G. Deep learning. Nature. 2015;521(7553):436-444.", "Deep learning"],
  ["Hanahan D, Weinberg RA. The hallmarks of cancer. Cell. 2000;100(1):57-70.", "The hallmarks of cancer"],
  ["He K, Zhang X, Ren S, Sun J. Deep residual learning for image recognition. In: Proceedings of the IEEE Conference on Computer Vision and Pattern Recognition (CVPR); 2016. p. 770-778.", "Deep residual learning for image recognition"],
  ["Kingma DP, Ba J. Adam: A method for stochastic optimization. arXiv preprint arXiv:1412.6980. 2014.", "Adam: A method for stochastic optimization"],
  ["Vaswani A, Shazeer N, Parmar N, et al. Attention is all you need. Advances in Neural Information Processing Systems. 2017;30.", "Attention is all you need"],
  ["Bourdieu P. Distinction: A Social Critique of the Judgement of Taste. Cambridge, MA: Harvard University Press; 1984.", "Distinction: A Social Critique of the Judgement of Taste"],
  ["Page MJ, McKenzie JE, Bossuyt PM, et al. The PRISMA 2020 statement: an updated guideline for reporting systematic reviews. BMJ. 2021;372:n71.", "The PRISMA 2020 statement: an updated guideline for reporting systematic reviews"],
  ["W. Zhou, D. Liu, W. Fu, H. Wang, X. Song, S. Hu and H. Niu, Insight into the Wetting Behavior of AgCu-xTi on ZrO2: Spreading and Microstructural Evolution, J. Am. Ceram. Soc., 2022, 105(10), p 6076–6085.", "Insight into the Wetting Behavior of AgCu-xTi on ZrO2: Spreading and Microstructural Evolution"],
  ["Cao, J., Yang, J.: Mechanical behavior and low-cycle fatigue performance of a carburized steel for GTF engines. Processes 11(4), 1275 (2023)", "Mechanical behavior and low-cycle fatigue performance of a carburized steel for GTF engines"],
  ["Towl, G.J. and Walker, T. (2019) Tackling Sexual Violence at Universities: An International Perspective, London: Routledge.", "Tackling Sexual Violence at Universities: An International Perspective"],
  ["Torres-Guerrero E, Isa-Isa R, Isa M, Arenas R. Chromoblastomycosis. Clin Dermatol. 2012;30(4):403–8.", "Chromoblastomycosis"],
  ["Perez L R R, Caierão J, Antunes A L S, d'Azevedo P A, Use of the D test method to detect inducible clindamycin resistance in coagulase negative staphylococci (CoNS).Braz J Infect Dis 2007;11(2):186-8", "Use of the D test method to detect inducible clindamycin resistance in coagulase negative staphylococci (CoNS)"],
];

describe("text helpers", () => {
  it("extracts DOIs and years", () => {
    expect(extractDoi("see https://doi.org/10.7717/peerj.4375.")).toBe("10.7717/peerj.4375");
    expect(extractDoi("no doi here")).toBeNull();
    expect(extractYear("Piwowar H, et al. (2018). The state of OA. PeerJ 6:e4375")).toBe(2018);
  });
  it("guesses the title from an APA-ish citation", () => {
    const t = guessTitle("Piwowar, H., Priem, J., Larivière, V., Alperin, J. P. (2018). The state of OA: a large-scale analysis of the prevalence and impact of Open Access articles. PeerJ, 6, e4375.");
    expect(t.toLowerCase()).toContain("state of oa");
    expect(t.toLowerCase()).not.toContain("piwowar");
  });
  it("prefers quoted titles", () => {
    expect(guessTitle('Smith J. "A very specific title about kelp forests" Nature 2020')).toBe("A very specific title about kelp forests");
  });
  it("scores title coverage", () => {
    expect(titleCoverage("The state of OA: a large-scale analysis of the prevalence and impact of Open Access articles", "The state of OA: a large-scale analysis of the prevalence and impact of Open Access articles")).toBe(1);
    expect(titleCoverage("CRISPR off-target effects", "Engineering precision nanoparticles for drug delivery")).toBe(0);
  });
  it("short citations: guessed title fully inside candidate, surnames found", () => {
    const cit = "Piwowar et al. (2018) The state of OA. PeerJ";
    const guess = guessTitle(cit);
    expect(guess.toLowerCase()).toBe("the state of oa");
    expect(queryCoverage(guess, "The state of OA: a large-scale analysis of the prevalence and impact of Open Access articles")).toBe(1);
    expect(guessSurnames(cit)).toEqual(["piwowar"]);
    expect(guessSurnames("Lazzarotto CR, Malinin NL, Li Y, et al. CHANGE-seq reveals. Nat Biotechnol. 2020")).toContain("lazzarotto");
  });
  it("reads surnames from the byline only, when given the title", () => {
    const c = "Hanahan D, Weinberg RA. The hallmarks of cancer. Cell. 2000;100(1):57-70.";
    expect(guessSurnames(c, "The hallmarks of cancer")).toEqual(["hanahan", "weinberg"]);
  });
  it.each(STYLES)("finds the title in %s", (citation, title) => {
    expect(titleHypotheses(citation)[0]).toBe(title);
  });

  it("ends a title at //, but not at a URL's", () => {
    expect(guessTitle("Radford A, et al. 2021. Learning transferable visual models//Proceedings of the 38th Conference. 1-15")).toBe("Learning transferable visual models");
    expect(guessTitle("Li H, Wang Q. (2019). High voltage aqueous Zn//MnO2 batteries for grid storage. Energy Storage Mater. 20:1-9")).toContain("batteries for grid storage");
    expect(guessTitle("Fanning C. Reproducing kernel hilbert spaces on diagram groups https: //x.org/a")).toBe("Reproducing kernel hilbert spaces on diagram groups https: //x.org/a");
  });
  it("keeps the venue as a later guess, never the first", () => {
    const h = titleHypotheses("Livak KJ, Schmittgen TD. Analysis of relative gene expression data using real-time quantitative PCR and the 2(-Delta Delta C(T)) Method. Methods. 2001;25(4):402-8.");
    expect(h[0]).toMatch(/^Analysis of relative gene expression/);
  });
  it("tells venues and places from titles", () => {
    for (const v of ["In: Proceedings of the IEEE Conference on Computer Vision", "Cambridge, MA: Harvard University Press", "J Biol Chem", "Advances in Neural Information Processing Systems", "Paris, France", "arXiv preprint", "In LPNMR"]) expect(venueness(v)).toBeGreaterThanOrEqual(0.8);
    for (const t of ["Hallmarks of cancer: the next generation", "Deep learning", "Advances in the treatment of melanoma", "Adam: A method for stochastic optimization", "In vivo transcutaneous penetration of nicotinates and sensitive skin", "In Defense of Food: An Eater's Manifesto"]) expect(venueness(t)).toBeLessThan(0.8);
  });
  it("reads abbreviated venues in the citation", () => {
    const c = "Moher D. Preferred reporting items: the PRISMA statement. PLoS Med. 2009;6(7):e1000097.";
    expect(venueCoverage(c, "PLoS Medicine", "Preferred reporting items: the PRISMA statement")).toBe(1);
    expect(venueCoverage(c, "Annals of Internal Medicine", "Preferred reporting items: the PRISMA statement")).toBeLessThan(0.5);
    expect(venueCoverage("Zhou W. Insight. J. Am. Ceram. Soc., 2022", "Journal of the American Ceramic Society")).toBe(1);
  });
  it("splits a main title off its subtitle", () => {
    expect(mainTitle("Evolutionary Ecology of Birds: Life Histories, Mating Systems, and Extinction")).toBe("Evolutionary Ecology of Birds");
    expect(mainTitle("Potentialities: Collected Essays in Philosophy")).toBe("Potentialities");
    expect(mainTitle("Adam: A method for stochastic optimization")).toBeNull();
    expect(mainTitle("Deep learning")).toBeNull();
  });
});

describe("other scripts", () => {
  it("leaves the words of Latin text as they were: accents off, symbols and lone letters of other scripts out", () => {
    expect([...tokens("Sørensen's 2(-ΔΔCT) Method for β-catenin and αβ T cells: naïve Łódź, TNF-α")]).toEqual(["rensen", "ct", "method", "catenin", "cells", "naive", "odz", "tnf"]);
  });
  it.each([
    ["Проблема Борсука и ёлки", ["проблема", "борсука", "елки"]], ["Εκπαίδευση ενηλίκων", ["εκπαιδευση", "ενηλικων"]], ["التعليم في الإسلام", ["التعليم", "في", "الاسلام"]],
    ["microRNA研究进展", ["microrna", "研究", "究进", "进展"]], ["に関する", ["に関", "関す", "する"]], ["교육 연구", ["교육", "연구"]],
  ])("reads %s", (title, words) => {
    expect([...tokens(title)]).toEqual(words);
  });
  it.each([
    ["章莺,陈江华.microRNA研究进展[J].国际移植与血液净化杂志,2014,12(4):8-11.", "microRNA研究进展"],
    ["Матросова Л. Н. Инновационное развитие экономики // Экономический вестник Донбасса. 2013. № 2.", "Инновационное развитие экономики"],
    ["Αναστασία Ράικου. Εκπαίδευση ενηλίκων και τριτοβάθμια εκπαίδευση. 2013.", "Εκπαίδευση ενηλίκων και τριτοβάθμια εκπαίδευση"],
    ["حسين أمين. التعليم في الإسلام. حوليات كلية الآداب والعلوم الإنسانية, 2005.", "التعليم في الإسلام"],
    ["越川 正三. 「三四郎」における「影響」. 関西大学文学論集, 1989, 39: 1.", "「三四郎」における「影響」"],
  ])("guesses the title of %s", (citation, title) => {
    expect(guessTitle(citation)).toBe(title);
  });
});

describe("plainWords", () => {
  it.each([
    ["cancer OR tumor AND gene", "cancer or tumor and gene"], ["TO ERR IS HUMAN OR NOT", "TO ERR IS HUMAN or not"], ["(NOT:impact) AND", "not:impact and"],
    ["can* ther* A* search", "can ther A search"], ["!cancer|tumor||gene", "cancer tumor gene"], ["\"open access\"~5 “curly” „low”", "open access 5 curly low"],
    ["Should we ditch impact factors?", "Should we ditch impact factors"], ["a,is_retracted:true;b", "a is_retracted:true b"], ["f(x)^2 [sic] {y} \\z", "f x 2 sic y z"],
    ["Meta-analysis: Alzheimer’s and O'Brien's e-cigarettes & H2O/CO2", "Meta-analysis: Alzheimer’s and O'Brien's e-cigarettes & H2O/CO2"],
    ["NOTES ON ANDROID ORES, NORTH", "NOTES ON ANDROID ORES NORTH"], ["Проблема Борсука", "Проблема Борсука"], ["深度学习：推进", "深度学习：推进"], ["*?!", ""],
  ])("%s -> %s", (title, plain) => {
    expect(plainWords(title)).toBe(plain);
  });
});

describe("extractYear", () => {
  it.each([["R. Sorbello, Phys. Rev. Lett. 63, 1815 (1989)", 1989], ["Dwivedi. Int J Inf Manag 2023b;71:102642", 2023], ["Khan Y (2022b) Threats. Electronics 12:88", 2022],
    ["Phys. Rev. Lett. 2006, 96, 1920", 2006], ["No year here", null]])("%s: %s", (s, year) => { expect(extractYear(s)).toBe(year); });
});

describe("volumePages", () => {
  it.each([
    ["J. Smith, Phys. Rev. D 74, 085006 (2006)", "74 085006"], ["Phys. Rev. D 74: 085006, 2006", "74 085006"], ["Phys.Rev.D74 (2006) 085006", "74 085006"],
    ["Nature 99, 47 (1987)", "99 47"], ["R. Sorbello, Phys. Rev. Lett. 63, 1815 (1989)", "63 1815"], ["J. Organomet. Chem. 1985, 289, 319-329", "289 319"],
    ["Lancet. 1998;351(9103):637-41", "351 637"], ["J Test 2010, 12(2), 540-545", "12 540"], ["AMS Vol. 89, Providence, 1994, p. 12", "89 12"],
    ["IEEE Trans, vol. 46, no. 3, pp. 211-220, 2000", "46 211"], ["Mind, vol. 12, no. 3, 2020, pp. 540-45", "12 540"], ["Mind 12, no. 3 (2020): 540–45", "12 540"],
    ["Physica A 128 (2020) 104-112", "128 104"], ["Smith 2001, PhRvL, 108, 011102", "108 011102"], ["PLoS Med. 2009;6(7):e1000097", "6 e1000097"],
    ["ApJ 451 (1995) L15–L18", "451 L15"], ["Smith 2020 Angew. Chem. Int. Ed. 59 16114", "59 16114"], ["Technol Soc 2022;68:Article 101853", "68 101853"],
    ["Успехи матем. 2001. Т. 56, № 1. С. 107–146.", "56 107"], ["Biomed Res Int. 2013;2013:123456", "2013 123456"],
  ])("%s: %s", (s, first) => {
    const [v] = volumePages(s);
    expect(`${v?.volume} ${v?.page}`).toBe(first);
  });
  it("reads two places at most, and none in a year, a page range or an issue", () => {
    expect(volumePages("A 1, 2; B 3, 4; C 5, 6 (2001)")).toHaveLength(2);
    for (const s of ["Cancer statistics 2018. 2019", "Book, pp. 211-220, 2020", "Deep learning. 2015", "See https://x.org/12,34 2015", "Kelp 4.0, 2015"]) expect(volumePages(s)).toEqual([]);
  });
  it("stays quick on hostile text", () => {
    const t = Date.now();
    for (const u of ["1 ", "1,", "1(", "1(a) ", "(1)", "vol ", "vol. 1 ", "p. 1 ", "1, no. 1 ", "1–", "A1", "№", "1(aaaaaaaaaaaaaaaaaaaa)", "no ", "9999 ", "e1:", "AB "]) {
      const s = u.repeat(1000).slice(0, 1000);
      for (let i = 0; i < 20; i++) { volumePages(s); unexplainedWords(s, ["Ada Kelp"], "Journal of Kelp"); extractYear(s); }
    }
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("unexplainedWords", () => {
  it("leaves next to nothing of a reference that prints no title, and the title of one that does", () => {
    expect(unexplainedWords("C Bjørnskov, WWK Li et al. Proc Natl Acad Sci USA 2013;114:1225", ["Christian Bjørnskov", "Wen Li"], "Proceedings of the National Academy of Sciences")).toEqual([]);
    expect(unexplainedWords("Bjørnskov C (2013) Kelp forests recover. Soc Indic Res 114:1225", ["Christian Bjørnskov"], "Social Indicators Research")).toEqual(["kelp", "forests", "recover"]);
  });
});
