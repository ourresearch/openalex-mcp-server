/**
 * Sends N searches in the same instant through a deployed connector, each with more than 5 AND/OR/NOT, and prints how
 * many answered and how long each took (oxjob #4119: they should all answer, lined up by the API, not be refused).
 * Usage: MCP_URL=<connector>/mcp SMOKE_USER_API_KEY=<a free account's key> [N=20] [SEMANTIC=4] npx tsx scripts/burst.ts
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { oauthLogin } from "./oauth-login";

const url = process.env.MCP_URL!;
const login = await oauthLogin({ mcpUrl: url, usersApiBase: "https://user.openalex.org", userApiKey: process.env.SMOKE_USER_API_KEY! });
const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${login.accessToken}` } } }));

const words = ["kelp", "coral", "seagrass", "mangrove", "plankton", "salmon", "oyster", "lichen", "moss", "fern", "pollen", "beetle",
  "termite", "heron", "falcon", "otter", "bison", "lynx", "tapir", "gecko", "newt", "squid", "urchin", "sponge", "barnacle"];
const nonce = Math.random().toString(36).slice(2, 6);   // no cached answers
const long = (i: number) => `${words[i % words.length]} AND (growth OR decline OR loss OR recovery OR mortality OR survival) NOT ${nonce}${i}`;

async function burst(label: string, calls: Record<string, unknown>[]) {
  const runs = await Promise.all(calls.map(async (args) => {
    const from = Date.now();
    const res = await client.callTool({ name: "search_works", arguments: args }) as { isError?: boolean; content: { text?: string }[] };
    return { ok: !res.isError, ms: Date.now() - from, text: res.content?.[0]?.text ?? "" };
  }));
  const ms = runs.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`${label}: ${runs.filter((r) => r.ok).length} of ${runs.length} answered; ms fastest ${ms[0]}, middle ${ms[ms.length >> 1]}, slowest ${ms.at(-1)}`);
  for (const r of runs.filter((r) => !r.ok).slice(0, 2)) console.log("  refused:", r.text.slice(0, 220));
}
const n = Number(process.env.N ?? 20), semantic = Number(process.env.SEMANTIC ?? 0);
await burst(`${n} long Boolean searches at once`, Array.from({ length: n }, (_, i) => ({ query: long(i), limit: 5 })));
if (semantic) await burst(`${semantic} semantic searches at once`, Array.from({ length: semantic }, (_, i) => ({ query: `how ${words[i]} respond to heat ${nonce}`, mode: "semantic", limit: 5 })));
await client.close();
