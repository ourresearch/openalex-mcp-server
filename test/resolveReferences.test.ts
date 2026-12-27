/** The connector's resolve_references, pinned whole: the shared module (checkReferences.ts) must not change its answers (oxjob #3401). */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server";
import { OpenAlexClient } from "../src/openalex";
import { jevJudge, resetJevPause, JEV_URL } from "../src/sameWork";

const work = (id: string, title: string, extra: Record<string, any> = {}) => ({
  id: `https://openalex.org/${id}`, doi: `https://doi.org/10.1/${id.toLowerCase()}`, display_name: title, publication_year: 2015, type: "article",
  authorships: [{ author: { id: "https://openalex.org/A1", display_name: "Yann LeCun" }, raw_author_name: "Y. LeCun" }],
  primary_location: { source: { id: "https://openalex.org/S1", display_name: "Nature" } }, biblio: {}, cited_by_count: 5, ...extra,
});
const json = (body: any, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  resetJevPause();
  vi.stubGlobal("fetch", vi.fn(async (u: any) => {
    const url = decodeURIComponent(String(u).replace(/\+/g, " "));
    if (url.startsWith(JEV_URL)) return json({ answers: { cited_work: { probabilities: { c1: 0.93, none: 0.07 } } } });
    if (url.includes("/works/https://doi.org/10.1234/retracted")) return json(work("W2", "A retracted paper", { is_retracted: true }));
    if (url.includes("/works/https://doi.org/10.1234/pulled")) return json(work("W3", "A withdrawn paper", { is_pulled: true }));
    if (url.includes("/works/W44") || url.includes("/works/pmid:12345678")) return json(work("W44", "By its id"));
    if (url.includes("/works/")) return json({ error: "Not found" }, 404);
    if (url.includes("title.search:Deep AND learning")) return json({ meta: { count: 1 }, results: [work("W1", "Deep learning")] });
    if (url.includes("/authors/A1")) return json({ id: "https://openalex.org/A1", display_name: "Yann LeCun" });
    return json({ meta: { count: 0 }, results: [] });
  }));
});
afterEach(() => vi.unstubAllGlobals());

async function resolve(args: Record<string, unknown>) {
  const server = createServer({ client: new OpenAlexClient({ apiKey: "k" }), sameWork: jevJudge("t", (...a) => fetch(...a)), features: { findExperts: false, keywordSearch: false, alertTools: false } } as any);
  const client = new Client({ name: "t", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return ((await client.callTool({ name: "resolve_references", arguments: args })) as any).content[0].text;
}

const REFS = [
  "LeCun Y, Bengio Y, Hinton G. Deep learning. Nature. 2015;521(7553):436-444.",
  "Some other text. doi:10.1234/retracted", "https://doi.org/10.1000/unknown", "10.1234/pulled", "10.1234/../x", "W44", "12345678",
  "Smith J. Songbird migration in urban heat islands. Nature. 2019;570:123-130.",
];

describe("resolve_references", () => {
  it("answers text, IDs, unknown IDs and misses as it always has", async () => {
    expect(await resolve({ references: REFS })).toMatchSnapshot();
  });
  it("annotates each match against a profile", async () => {
    expect(await resolve({ references: REFS, author_id: "A1" })).toMatchSnapshot();
  });
});
