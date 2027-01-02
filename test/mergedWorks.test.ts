import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, serverInstructions } from "../src/server";
import { worksByIds } from "../src/reviews";

// oxjob #1437: from 9 Feb 2027 the API's default works list holds every work, so the connector speaks of one dataset.
vi.mock("../src/mergedWorks", () => ({ WORKS_MERGED: true }));

const PAPER = { id: "https://openalex.org/W1", display_name: "A paper" };

async function connect() {
  const get = vi.fn(async (path: string, _params?: any): Promise<any> => path === "/works"
    ? { meta: { count: 1 }, results: [PAPER] }
    : { id: "https://openalex.org/CT1", display_name: "A trial", results_works: [PAPER.id], results_works_count: 1 });
  const client: any = { creditsUsed: 0, budgetNote: () => null, get };
  const server = createServer({ client, users: null, account: null, features: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const lookups = () => get.mock.calls.filter((c) => c[0] === "/works").map((c) => c[1]);
  return { mcp, client, lookups };
}

describe("with the corpora merged", () => {
  it("the instructions count every work", () => {
    expect(serverInstructions({})).toContain("nearly 400 million works");
    expect(serverInstructions({})).not.toContain("300 million");
  });

  it("lookups by id no longer ask for the extended corpus: reviews, and a trial's results papers", async () => {
    const { mcp, client, lookups } = await connect();
    await worksByIds(client, ["W1"]);
    await mcp.callTool({ name: "get_entity", arguments: { entity_type: "clinical-trials", id: "NCT01131676" } });
    expect(lookups().map((p) => p.filter)).toEqual(["ids.openalex:W1", "ids.openalex:W1"]);
    for (const params of lookups()) expect(params).not.toHaveProperty("include_xpac");
  });

  it("no tool says there is another corpus to ask for", async () => {
    const { tools } = await (await connect()).mcp.listTools();
    expect(tools.length).toBeGreaterThan(5);
    expect(JSON.stringify(tools)).not.toMatch(/xpac|(core|expansion|extended) (corpus|index)/i);
  });
});
