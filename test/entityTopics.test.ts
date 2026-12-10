import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server";

// oxjob #3111: an institution's or source's own topic list holds only its 25 biggest topics, so search_entities with
// topic_ids ranks institutions and sources from the works (group_by over works carrying the topic) instead of the
// entity filter topics.id, and reports works_in_topic from those counts.

const url = (id: string) => `https://openalex.org/${id}`;
const inst = (id: string, extra: Record<string, any> = {}) => ({ id: url(id), display_name: `Inst ${id}`, works_count: 1000, country_code: "US", type: "education", ...extra });

type Handler = (path: string, params: Record<string, any>) => any;

async function connect(handler: Handler) {
  const get = vi.fn(async (path: string, params: any = {}) => handler(path, params));
  const client: any = { creditsUsed: 0, budgetNote: () => null, get, post: vi.fn() };
  const server = createServer({ client, users: null, account: null });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const call = async (args: Record<string, any>) => {
    const r: any = await mcp.callTool({ name: "search_entities", arguments: args });
    return { isError: !!r.isError, json: JSON.parse(r.content[0].text) };
  };
  return { call, get };
}

/** Records fetched by `openalex:` id list, in the order the API happens to return them (reversed, to test ordering). */
function byIds(params: Record<string, any>, make: (id: string) => any, keep: (e: any) => boolean = () => true) {
  const ids = String(params.filter).match(/openalex:([^,]+)/)![1]!.split("|");
  return { meta: { count: ids.length }, results: ids.map(make).filter(keep).reverse() };
}

describe("search_entities ranks institutions and sources by their works on the topic", () => {
  it("institutions: groups the topic's works by institution lineage and keeps that order and count", async () => {
    const { call, get } = await connect((path, params) => {
      if (path === "/works") return { meta: { count: 500 }, group_by: [
        { key: url("I1"), key_display_name: "Mayo", count: 2711 },
        { key: url("I2"), key_display_name: "London", count: 1905 },
        { key: "unknown", key_display_name: "unknown", count: 50 },
        { key: url("I3"), key_display_name: "Pavia", count: 881 },
      ] };
      if (path === "/institutions") return byIds(params, (id) => inst(id));
      throw new Error(`unexpected ${path}`);
    });
    const { json } = await call({ entity_type: "institutions", topic_ids: ["T11305"], limit: 2 });
    expect(get.mock.calls[0]![0]).toBe("/works");
    expect(get.mock.calls[0]![1]).toMatchObject({ filter: "topics.id:T11305", group_by: "authorships.institutions.lineage", per_page: 200 });
    // Only the page's records are fetched, and never with the entity topic filter.
    expect(get.mock.calls[1]![1].filter).toBe("openalex:I1|I2");
    expect(json.results.map((r: any) => [r.id, r.works_in_topic])).toEqual([["I1", 2711], ["I2", 1905]]);
    expect(json.total_results).toBe(3);
    expect(json.next_page).toBe(2);
    expect(json.ranked_by.works_filter).toBe("topics.id:T11305");
    expect(get.mock.calls.some((c) => String(c[1]?.filter ?? "").includes("topics.id") && c[0] !== "/works")).toBe(false);
  });

  it("sources: groups by primary source; is_oa narrows the works and still filters the records", async () => {
    const { call, get } = await connect((path, params) => {
      if (path === "/works") return { meta: { count: 100 }, group_by: [
        { key: url("S1"), key_display_name: "NAR", count: 3471 }, { key: url("S2"), key_display_name: "eLife", count: 1479 },
      ] };
      if (path === "/sources") return byIds(params, (id) => ({ id: url(id), display_name: id, type: "journal", is_oa: true }));
      throw new Error(`unexpected ${path}`);
    });
    const { json } = await call({ entity_type: "sources", topic_ids: ["T10878"], is_oa: true });
    expect(get.mock.calls[0]![1]).toMatchObject({ filter: "primary_location.source.is_oa:true,topics.id:T10878", group_by: "primary_location.source.id" });
    expect(get.mock.calls[1]![1].filter).toBe("openalex:S1|S2,is_oa:true");
    expect(json.results.map((r: any) => [r.id, r.works_in_topic])).toEqual([["S1", 3471], ["S2", 1479]]);
  });

  it("institutions + country: the works are narrowed to that country and the records filtered by it", async () => {
    const { call, get } = await connect((path, params) => {
      if (path === "/works") return { meta: { count: 96 }, group_by: [
        { key: url("I9"), key_display_name: "CGIAR", count: 59 },   // international umbrella, not Kenyan
        { key: url("I4"), key_display_name: "IITA", count: 31 },
        { key: url("I5"), key_display_name: "Nairobi", count: 9 },
      ] };
      if (path === "/institutions") return byIds(params, (id) => inst(id, { country_code: id === "I9" ? "FR" : "KE" }), (e) => e.country_code === "KE");
      throw new Error(`unexpected ${path}`);
    });
    const { json } = await call({ entity_type: "institutions", topic_ids: ["T10878"], country: "ke" });
    expect(get.mock.calls[0]![1].filter).toBe("topics.id:T10878,authorships.institutions.country_code:KE");
    expect(get.mock.calls[1]![1].filter).toBe("openalex:I9|I4|I5,country_code:KE");
    expect(json.results.map((r: any) => r.id)).toEqual(["I4", "I5"]);
    expect(json.total_results).toBe(2);
  });

  it("a narrow filter that empties the 200 adds the entities whose own topic list names the topic, counted from the works", async () => {
    const full = Array.from({ length: 200 }, (_, i) => ({ key: url(`S${i + 1}`), key_display_name: `S${i + 1}`, count: 1000 - i }));
    const { call, get } = await connect((path, params) => {
      if (path === "/works" && String(params.filter).includes("primary_location.source.id:")) {
        return { meta: { count: 9 }, group_by: [{ key: url("S900"), key_display_name: "S900", count: 7 }] };
      }
      if (path === "/works") return { meta: { count: 1e5 }, group_by: full };
      if (path === "/sources" && String(params.filter).startsWith("openalex:")) return byIds(params, (id) => ({ id: url(id), apc_usd: 2000 }), () => false);
      if (path === "/sources") return { meta: { count: 2 }, results: [{ id: url("S900"), display_name: "Diamond", apc_usd: 0 }, { id: url("S901"), display_name: "Tiny", apc_usd: 0 }] };
      throw new Error(`unexpected ${path}`);
    });
    const { json } = await call({ entity_type: "sources", topic_ids: ["T10878"], max_apc_usd: 0 });
    // The pool of 200 is checked in two batches of 100 ids (the API's limit).
    expect(get.mock.calls.filter((c) => c[0] === "/sources" && String(c[1].filter).startsWith("openalex:")).length).toBe(2);
    const listed = get.mock.calls.find((c) => c[0] === "/sources" && String(c[1].filter).startsWith("topics.id:"))!;
    expect(listed[1].filter).toBe("topics.id:T10878,apc_usd:<1");
    // S901 lists the topic but carries no works on it as their primary source: dropped.
    expect(json.results.map((r: any) => [r.id, r.works_in_topic])).toEqual([["S900", 7]]);
    expect(json.note).toMatch(/plus 1 more found by their own top topics/);
  });

  it("institution type only finds candidates: works_in_topic is counted without it, and the order follows that count", async () => {
    const { call, get } = await connect((path, params) => {
      const filter = String(params.filter);
      if (path === "/works" && params.group_by && filter.includes("authorships.institutions.type")) return { meta: { count: 9 }, group_by: [
        { key: url("I1"), key_display_name: "Big U", count: 600 }, { key: url("I2"), key_display_name: "Tufts", count: 581 },
      ] };
      // Counted again without the type: Tufts' hospital (a healthcare sub-unit) signs works alone.
      if (path === "/works" && params.group_by) return { meta: { count: 9 }, group_by: [
        { key: url("I2"), key_display_name: "Tufts", count: 697 }, { key: url("I1"), key_display_name: "Big U", count: 610 },
      ] };
      if (path === "/institutions") return byIds(params, (id) => inst(id));
      throw new Error(`unexpected ${path} ${filter}`);
    });
    const { json } = await call({ entity_type: "institutions", topic_ids: ["T11305"], type: "education" });
    expect(get.mock.calls[0]![1].filter).toBe("authorships.institutions.type:education,topics.id:T11305");
    const recount = get.mock.calls.find((c) => c[0] === "/works" && c !== get.mock.calls[0])!;
    expect(recount[1].filter).toBe("topics.id:T11305,authorships.institutions.lineage:I1|I2");
    expect(json.results.map((r: any) => [r.id, r.works_in_topic])).toEqual([["I2", 697], ["I1", 610]]);
  });

  it("every page of a filtered ranking comes from the same list", async () => {
    const full = Array.from({ length: 200 }, (_, i) => ({ key: url(`I${i + 1}`), key_display_name: `I${i + 1}`, count: 1000 - i }));
    const { call } = await connect((path, params) => {
      const filter = String(params.filter);
      if (path === "/works" && filter.includes("authorships.institutions.lineage:")) return { meta: { count: 1 }, group_by: [{ key: url("I900"), key_display_name: "I900", count: 3 }] };
      if (path === "/works") return { meta: { count: 1e5 }, group_by: full };
      // 12 of the 200 pass the h-index floor; the topic list adds one more past the 200.
      if (path === "/institutions" && filter.startsWith("openalex:")) return byIds(params, (id) => inst(id), (e) => Number(e.id.split("I").pop()) % 17 === 0);
      if (path === "/institutions") return { meta: { count: 1 }, results: [inst("I900")] };
      throw new Error(`unexpected ${path}`);
    });
    const args = { entity_type: "institutions", topic_ids: ["T1"], min_h_index: 100, limit: 10 };
    const p1 = (await call({ ...args, page: 1 })).json, p2 = (await call({ ...args, page: 2 })).json;
    expect(p1.total_results).toBe(12);
    expect(p2.total_results).toBe(12);
    expect(p1.next_page).toBe(2);
    expect([...p1.results, ...p2.results].map((r: any) => r.id)).toEqual(
      [...Array.from({ length: 11 }, (_, i) => `I${17 * (i + 1)}`), "I900"]
    );
  });

  it("a name query keeps the name match among the topic's institutions, in relevance order", async () => {
    const { call, get } = await connect((path, params) => {
      if (path === "/works") return { meta: { count: 10 }, group_by: [
        { key: url("I1"), key_display_name: "Mayo Clinic", count: 2711 }, { key: url("I2"), key_display_name: "Mayo Arizona", count: 182 },
        { key: url("I3"), key_display_name: "Pavia", count: 881 },
      ] };
      if (path === "/institutions") return { meta: { count: 2 }, results: [
        inst("I2", { relevance_score: 90 }), inst("I1", { relevance_score: 50 }),
      ] };
      throw new Error(`unexpected ${path}`);
    });
    const { json } = await call({ entity_type: "institutions", topic_ids: ["T11305"], query: "Mayo" });
    expect(get.mock.calls[1]![1]).toMatchObject({ search: "Mayo", filter: "openalex:I1|I2|I3" });
    expect(get.mock.calls[1]![1].select).toContain("relevance_score");
    expect(json.results.map((r: any) => [r.id, r.works_in_topic])).toEqual([["I2", 182], ["I1", 2711]]);
  });

  it("authors keep the entity topic filter; publishers still refuse topic_ids", async () => {
    const { call, get } = await connect(() => ({ meta: { count: 1, page: 1, per_page: 10 }, results: [{ id: url("A1"), display_name: "A", topics: [{ id: url("T11305"), count: 12 }] }] }));
    const a = await call({ entity_type: "authors", topic_ids: ["T11305"] });
    expect(get.mock.calls[0]![0]).toBe("/authors");
    expect(get.mock.calls[0]![1].filter).toBe("topics.id:T11305");
    expect(a.json.results[0].works_in_topic).toBe(12);
    const p = await call({ entity_type: "publishers", topic_ids: ["T11305"] });
    expect(p.isError).toBe(true);
  });
});
