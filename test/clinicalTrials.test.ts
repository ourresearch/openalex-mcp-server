import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server";
import { entityPath, InvalidIdError } from "../src/ids";

// Clinical trials in search_entities and get_entity (oxjob #3262).
const TRIAL = {
  id: "https://openalex.org/R1000112421", display_name: "BI 10773 (Empagliflozin) Cardiovascular Outcome Event Trial",
  registration_number: "NCT01131676", acronym: null, status: { display_name: "Completed" }, phases: [3], masking: 2,
  conditions: ["Diabetes Mellitus, Type 2"], interventions: [{ display_name: "BI 10773 low dose", type: { display_name: "Drug" } }],
  sponsors: [{ institution: null, raw_institution_name: "Eli Lilly and Company", is_lead: false },
    { institution: { display_name: "Boehringer Ingelheim" }, raw_institution_name: "Boehringer Ingelheim", is_lead: true }],
  secondary_ids: ["1245.25"], results_works_count: 1, results_works: ["https://openalex.org/W2146264128"],
  enrollment: 7064, start_date: "2010-07-01", countries: ["DE", "GB"], sites_count: 615, ids: { nct: "NCT01131676" },
};

const PAPER = { id: "https://openalex.org/W2146264128", doi: "https://doi.org/10.1056/nejmoa1504720", publication_year: 2015,
  display_name: "Empagliflozin, Cardiovascular Outcomes, and Mortality in Type 2 Diabetes", cited_by_count: 12000 };

async function connect(works: () => any = () => ({ meta: { count: 1 }, results: [PAPER] })) {
  const get = vi.fn(async (path: string, _params: any = {}) =>
    path === "/works" ? works() : path === "/clinical-trials" ? { meta: { count: 1, page: 1, per_page: 10 }, results: [TRIAL] } : TRIAL);
  const client: any = { creditsUsed: 0, budgetNote: () => null, get, post: vi.fn() };
  const server = createServer({ client, users: null, account: null, features: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return { mcp, get };
}
const body = (r: any) => JSON.parse(r.content[0].text);

describe("clinical trials", () => {
  it("looks a trial up by R id or registry number", () => {
    expect(entityPath("clinical-trials", "R1000112421")).toBe("/clinical-trials/R1000112421");
    expect(entityPath("clinical-trials", "https://openalex.org/clinical-trials/r12")).toBe("/clinical-trials/R12");
    expect(entityPath("clinical-trials", "nct:NCT01131676")).toBe("/clinical-trials/nct:NCT01131676");
    expect(entityPath("clinical-trials", "NCT01131676")).toBe("/clinical-trials/NCT01131676");
    expect(entityPath("clinical-trials", "2020-001113-21")).toBe("/clinical-trials/2020-001113-21");
    expect(() => entityPath("clinical-trials", "../works")).toThrow(InvalidIdError);
    expect(() => entityPath("clinical-trials", "NCT 01131676")).toThrow(InvalidIdError);
  });

  it("get_entity returns the trial's profile", async () => {
    const { mcp, get } = await connect();
    const out = body(await mcp.callTool({ name: "get_entity", arguments: { entity_type: "clinical-trials", id: "NCT01131676" } }));
    expect(get.mock.calls[0][0]).toBe("/clinical-trials/NCT01131676");
    expect(out).toMatchObject({ id: "R1000112421", registration_number: "NCT01131676", status: "Completed", phases: [3],
      masking: 2, lead_sponsor: "Boehringer Ingelheim", collaborators: ["Eli Lilly and Company"], secondary_ids: ["1245.25"],
      results_works_count: 1, interventions: ["BI 10773 low dose (Drug)"], sites_count: 615 });
  });

  // oxjob #3264: given bare W ids, Claude recited a trial's findings from memory instead of opening its papers.
  it("get_entity names the trial's results papers, and keeps their ids if that call fails", async () => {
    const args = { entity_type: "clinical-trials", id: "NCT01131676" };
    const { mcp, get } = await connect();
    const out = body(await mcp.callTool({ name: "get_entity", arguments: args }));
    expect(get.mock.calls[1][1]).toMatchObject({ filter: "ids.openalex:W2146264128", sort: "cited_by_count:desc" });
    expect(out.results_works).toEqual([{ id: "W2146264128", title: PAPER.display_name, year: 2015, doi: PAPER.doi, cited_by_count: 12000 }]);
    const down = await connect(() => { throw new Error("503"); });
    expect(body(await down.mcp.callTool({ name: "get_entity", arguments: args })).results_works).toEqual(["W2146264128"]);
  });

  // oxjob #3264: without these names Claude tried lead_sponsor.id with a funder's ID, was refused, and gave up on trials.
  it("search_entities names the filters that find a funder's, an institution's and a researcher's trials", async () => {
    const { mcp } = await connect();
    const text = (await mcp.listTools()).tools.find((t) => t.name === "search_entities")!.description!;
    for (const f of ["funders.id", "awards.id", "institutions.lineage", "lead_sponsor.id", "investigators.institutions.id", "author.id",
      "results_works_count", "has_posted_results", "to_primary_completion_date"]) expect(text).toContain(`${f}:`);
  });

  it("a stale status shows as the last known one, never as today's", async () => {
    const { shapeEntity } = await import("../src/shape");
    expect(shapeEntity("clinical-trials", TRIAL)).toMatchObject({ status: "Completed" });
    expect(shapeEntity("clinical-trials", TRIAL)).not.toHaveProperty("last_known_status");
    const stale: any = shapeEntity("clinical-trials", { ...TRIAL, status: null, last_known_status: { display_name: "Recruiting" } });
    expect(stale.status ?? null).toBeNull();
    expect(stale.last_known_status).toBe("Recruiting");
  });

  it("search_entities searches trials with a country, in the trials' own order", async () => {
    const { mcp, get } = await connect();
    const out = body(await mcp.callTool({ name: "search_entities", arguments: { entity_type: "clinical-trials", query: "empagliflozin", country: "gb" } }));
    expect(get.mock.calls[0][0]).toBe("/clinical-trials");
    expect(get.mock.calls[0][1]).toMatchObject({ search: "empagliflozin", filter: "countries:GB", sort: undefined });
    expect(out.results[0].id).toBe("R1000112421");
    const refused = await mcp.callTool({ name: "search_entities", arguments: { entity_type: "clinical-trials", query: "x", min_h_index: 3 } });
    expect((refused as any).isError).toBe(true);
  });
});

// Against api.openalex.org (an admin key while trials are hidden):
// LIVE_TRIALS=1 OPENALEX_API_KEY=... npx vitest run test/clinicalTrials.test.ts
describe.skipIf(!process.env.LIVE_TRIALS)("clinical trials, live", () => {
  it("answers lookups and searches", async () => {
    const { OpenAlexClient } = await import("../src/openalex");
    const client = new OpenAlexClient({ apiKey: process.env.OPENALEX_API_KEY! });
    const server = createServer({ client, users: null, account: null, features: {} } as any);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "live", version: "0" });
    await Promise.all([server.connect(a), mcp.connect(b)]);
    const calls: [string, any][] = [
      ["get_entity", { entity_type: "clinical-trials", id: "nct:NCT01131676" }],
      ["get_entity", { entity_type: "clinical-trials", id: "NCT04381936" }],
      ["get_entity", { entity_type: "clinical-trials", id: "R1000112421" }],
      ["search_entities", { entity_type: "clinical-trials", query: "empagliflozin heart failure", limit: 3 }],
      ["search_entities", { entity_type: "clinical-trials", raw_filter: "phases:3,status.id:recruiting,lead_sponsor.type:company", country: "fr", limit: 3 }],
      ["search_entities", { entity_type: "clinical-trials", query: "NCT01131676", limit: 1 }],
    ];
    for (const [name, args] of calls) {
      const r: any = await mcp.callTool({ name, arguments: args });
      const text = r.content?.[0]?.text ?? "";
      console.log(name, JSON.stringify(args), text.slice(0, 300).replace(/\s+/g, " "));
      expect(r.isError, text).toBeFalsy();
      const out = JSON.parse(text);
      if (name === "get_entity") {
        expect(out.registration_number).toBeTruthy();
        expect(out.lead_sponsor).toBeTruthy();
        expect(out.phases.every((p: unknown) => typeof p === "number")).toBe(true);
      }
      else expect(out.results.length).toBeGreaterThan(0);
    }
  }, 120_000);
});
