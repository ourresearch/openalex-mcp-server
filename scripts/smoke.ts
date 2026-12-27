/**
 * Live smoke test: logs in through the real OAuth flow, then exercises every tool.
 * Usage: MCP_URL=http://localhost:8788/mcp USERS_API_BASE=http://localhost:8000 \
 *        SMOKE_USER_API_KEY=<a real user's OpenAlex key> npx tsx scripts/smoke.ts
 * The user key stands in for the browser step on the consent page (see oauth-login.ts).
 *
 * SMOKE_LOCAL=1 runs the same tool checks in process instead (no OAuth, no Worker; production's tool set), against the
 * production API: `SMOKE_LOCAL=1 [OQL_STYLE=core] SMOKE_USER_API_KEY=... npx tsx --import ./scripts/md-loader.mjs scripts/smoke.ts`.
 * OQL_STYLE=core previews the API's new-form echo before its default flips (#1555).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { oauthLogin, expectInvalidGrant } from "./oauth-login";

const local = process.env.SMOKE_LOCAL === "1";
const url = process.env.MCP_URL ?? "http://localhost:8788/mcp";
const usersApiBase = process.env.USERS_API_BASE ?? "https://user.openalex.org";
const userKey = process.env.SMOKE_USER_API_KEY;
// The clause the tools used to add (oxjob #1281), as the echo says it (#1555): `it's not retracted`, or in the new form
// before the noun, `get non-retracted works`. Since #2264 the API's default view hides pulled works itself, so a default
// echo must NOT carry it (it would bring the withdrawn works back).
const NOT_RETRACTED = /retracted is \(false\)|it's not retracted|\bnon-retracted\b/;
if (!userKey) {
  console.error("SMOKE_USER_API_KEY is required (an OpenAlex user's API key; stands in for the consent click)");
  process.exit(2);
}

const client = new Client({ name: "smoke", version: "0.0.0" });
if (local) {
  const { createServer } = await import("../src/server");
  const { OpenAlexClient } = await import("../src/openalex");
  const { UsersApiClient } = await import("../src/users");
  const server = createServer({
    client: new OpenAlexClient({ apiKey: userKey, oqlStyle: process.env.OQL_STYLE }),
    users: new UsersApiClient({ apiKey: userKey, baseUrl: usersApiBase }),
    features: { findExperts: false, keywordSearch: true, alertTools: false },   // production's (wrangler.jsonc)
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  console.log(`in process${process.env.OQL_STYLE ? `, oql_style=${process.env.OQL_STYLE}` : ""}`);
} else {
// ---- OAuth flow ------------------------------------------------------------
const login = await oauthLogin({ mcpUrl: url, usersApiBase, userApiKey: userKey });
console.log(`oauth ok: client ${login.clientId.slice(0, 8)}…, key_kind=${login.keyKind}${login.organizationName ? ` (${login.organizationName})` : ""}`);
const firstRefresh = login.refreshToken!;
const rotated = await login.refresh();
if (!rotated.accessToken || !rotated.refreshToken || rotated.refreshToken === firstRefresh) throw new Error("refresh did not rotate");
// The provider keeps the previous refresh token alive until its replacement is first used
// (so a client can retry after a lost response). Use the replacement, then the original must be dead.
await login.refresh();
await expectInvalidGrant(login.tokenEndpoint, login.clientId, firstRefresh, url);
console.log("refresh ok: rotated; superseded refresh token → invalid_grant");
const badTok = await fetch(url, { method: "POST", headers: { authorization: "Bearer not-a-real-token", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
if (badTok.status !== 401) throw new Error(`garbage bearer: expected 401, got ${badTok.status}`);
console.log("garbage bearer → 401");

const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${login.accessToken}` } } });
await client.connect(transport);
}

const { tools } = await client.listTools();
console.log(`connected to ${url}; ${tools.length} tools`);
let failures = 0;
// The OQL overview (help.openalex.org/access/oql/, the sentence form since #1589) rides in the instructions, with the calculations pointer.
const instructions = client.getInstructions() ?? "";
for (const must of ["## Tables of groups", "## When a sentence can't say it: the general form", "Calculations: write the pipeline form"]) {
  if (!instructions.includes(must)) { console.log(`FAIL instructions: missing "${must}"`); failures++; }
}
console.log(`instructions: ${instructions.length} chars`);
for (const t of tools) {
  const problems: string[] = [];
  if (!t.title && !t.annotations?.title) problems.push("missing title");
  if (t.annotations?.readOnlyHint !== true && t.annotations?.destructiveHint === undefined) problems.push("missing readOnlyHint/destructiveHint");
  if (t.name.length > 64) problems.push("name > 64 chars");
  console.log(`  - ${t.name}${problems.length ? "  !! " + problems.join(", ") : ""}`);
  failures += problems.length;
}

const calls: Array<[string, Record<string, any>, (r: any) => void]> = [
  // Relevance searches are reranked by default (oxjob #1521); rerank=false turns it off.
  ["search_works", { query: "coral bleaching recovery after marine heatwaves", limit: 5 }, (r) => { if (r.reranked !== true || typeof r.results?.[0]?.rerank_score !== "number" || !r.rerank_note) throw new Error("not reranked " + JSON.stringify({ reranked: r.reranked, s: r.results?.[0]?.rerank_score })); }],
  ["search_works", { query: "coral bleaching recovery after marine heatwaves", limit: 5, rerank: false }, (r) => { if (r.reranked !== undefined || r.results?.[0]?.rerank_score) throw new Error("reranked although rerank=false"); }],
  ["search_works", { query: "CRISPR off-target effects", from_year: 2020, sort: "cited_by_count", limit: 5 }, (r) => { if (!r.results?.length) throw new Error("no results"); if (!r.oql) throw new Error("no oql echo"); if (!r.results.some((w: any) => w.abstract)) throw new Error("no abstracts at all"); if (!/crispr|cas9|off-target/i.test(r.results[0].title)) throw new Error("top result off-topic: " + r.results[0].title); }],
  ["search_works", { query: "CRISPR off-target effects", search_in: "fulltext", from_year: 2020, sort: "cited_by_count", limit: 3 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_works", { query: '(CRISPR OR Cas9) AND "off-target", base editors', from_year: 2020, limit: 3 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_works", { queries: ["(armadillo OR armadillos) AND (cancer OR neoplasm OR tumor)", "(Dasypus OR xenarthrans) AND (neoplasia OR carcinoma)", "armadillo AND (cancer"], limit: 5 }, (r) => { if (!r.results?.length) throw new Error("no results"); if (r.queries_used !== 2 || r.queries_dropped?.length !== 1) throw new Error("expected 2 wordings joined, 1 dropped"); }],
  ["search_works", { query: "methods to reduce unintended edits by CRISPR-Cas9 nucleases", mode: "semantic", from_year: 2020, limit: 5 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_works", { author_ids: ["A5067184382"], from_year: 2023, limit: 3 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_works", { query: "x", mode: "semantic", min_citations: 5 }, (r) => { if (!r.error) throw new Error("expected error"); }],
  ["search_works", { oql: 'works where title-abstract has (("open access" or "freely available") and (citation or cited) and (advantage or increases)) and year >= (2004) and retracted is (false)', preview: true }, (r) => { if (!r.preview || !r.total_results || !r.oql || !r.reproduce_url || r.results.length !== 10 || r.results[0].abstract) throw new Error("bad preview " + JSON.stringify(r).slice(0, 200)); }],
  ["search_works", { oql: 'title-abstract has ("open access" and citation) and year >= (2010)', preview: true, preview_sample: "random", preview_limit: 5 }, (r) => { if (!r.preview || r.results.length !== 5 || !/random/.test(r.sample_basis) || r.total_results <= 5) throw new Error(`bad random preview ${r.sample_basis} total ${r.total_results}`); }],
  ["search_works", { query: "telework", preview: true, preview_sample: "random", preview_limit: 5 }, (r) => { if (r.results.length !== 5 || r.total_results <= 5) throw new Error(`random preview total is the sample size: ${r.total_results}`); }],
  ["search_works", { oql: 'works where title-abstract has ("open access" and "citation advantage") and abstract has (not pediatric)', limit: 5 }, (r) => { if (!r.results?.length || !r.results[0].abstract || !r.oql) throw new Error("bad oql run"); }],
  ["search_works", { oql: "works where title contains (cancer)" }, (r) => { if (!r.error || !/renamed|has/.test(r.error)) throw new Error("expected OQL validation error, got " + r.error); }],
  ["search_works", { oql: 'works where title-abstract has "microplastics"', limit: 3, include_abstracts: false }, (r) => { if (r.error || !r.results?.length || !(r.sort_note || r.rerank_note)) throw new Error("quoted-phrase OQL should run in relevance or citation order, and say which: " + (r.error ?? JSON.stringify(r).slice(0, 120))); }],
  ["search_works", { oql: "works where year is (2020)", from_year: 2019 }, (r) => { if (!r.error) throw new Error("expected exclusivity error"); }],
  ["search_works", { query: "CRISPR off-target effects", from_year: 2020, preview: true, preview_limit: 3 }, (r) => { if (!r.preview || r.results.length !== 3 || !r.oql) throw new Error("bad structured preview"); }],
  ["group_works", { group_by: "institution", oql: 'title-abstract has ((vaping or "vape*" or "electronic cigarette*") and ("adolescen*" or youth)) and year >= (2018)', limit: 5 }, (r) => { if (!r.groups?.length || !r.oql || !/group (those works )?by institution|get institutions (that|who) published works|\bby institution\b/.test(r.oql)) throw new Error("bad oql group " + r.oql); }],
  ["read_docs", { topic: "oql", section: "Anything else" }, (r) => { if (!/negate on the verb/i.test(JSON.stringify(r))) throw new Error("negation section missing"); }],
  ["read_docs", { topic: "oql_spec", section: "Diagnostics" }, (r) => { if (!/OQL_MISSING_ENTITY_ID/.test(JSON.stringify(r))) throw new Error("spec section missing"); }],
  ["get_work", { id: "10.7717/peerj.4375" }, (r) => { if (r.id !== "W2741809807") throw new Error("wrong work " + r.id); if (!r.abstract) throw new Error("no abstract"); }],
  ["get_work", { id: "10.9999/does-not-exist" }, (r) => { if (!r.error) throw new Error("expected error"); }],
  ["list_citations", { work_id: "W2741809807", limit: 3 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["list_citations", { work_id: "10.7717/peerj.4375", direction: "references", limit: 3 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_entities", { entity_type: "authors", query: "Jennifer Doudna", limit: 3 }, (r) => { if (r.results?.[0]?.id !== "A5067184382") throw new Error("unexpected top author " + JSON.stringify(r.results?.[0])); }],
  ["search_entities", { entity_type: "institutions", query: "MIT", limit: 3 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_entities", { entity_type: "sources", query: "Nature Communications", limit: 3 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_entities", { entity_type: "topics", query: "CRISPR", limit: 3 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["get_entity", { entity_type: "authors", id: "A5067184382" }, (r) => { if (!r.h_index) throw new Error("no h_index"); }],
  ["get_entity", { entity_type: "institutions", id: "https://ror.org/042nb2s44" }, (r) => { if (!r.name) throw new Error("no name"); }],
  ["get_entity", { entity_type: "sources", id: "0028-0836" }, (r) => { if (r.name !== "Nature") throw new Error("expected Nature, got " + r.name); }],
  ["group_works", { group_by: "author", query: "CRISPR off-target", from_year: 2020, limit: 10 }, (r) => { if (!r.groups?.length || !r.groups[0].name) throw new Error("no groups"); }],
  ["group_works", { group_by: "year", query: "CRISPR off-target", from_year: 2015 }, (r) => { if (!r.groups?.length) throw new Error("no groups"); }],
  ["group_works", { group_by: "institution", topic_ids: ["T10102"], limit: 5 }, (r) => { if (!r.groups?.length) throw new Error("no groups"); }],
  ["group_works", { group_by: "institution", query: "symbiotic associations in marine and freshwater habitats and their ecological and evolutionary roles", mode: "semantic", limit: 5 }, (r) => { if (!r.groups?.length || !r.basis) throw new Error("no semantic groups"); }],
  ["group_works", { group_by: "top_10_percent", institution_ids: ["I27837315"], from_year: 2024, to_year: 2024 }, (r) => { if (!r.groups?.length) throw new Error("no groups"); }],
  ["list_citations", { work_id: "W2741809807", direction: "related", limit: 3 }, (r) => { if (!r.results?.length) throw new Error("no related"); }],
  ["search_entities", { entity_type: "authors", institution_ids: ["I27837315"], topic_ids: ["T10102"], sort: "works_count", limit: 5 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_entities", { entity_type: "sources", topic_ids: ["T10102"], is_oa: true, max_apc_usd: 0, limit: 5 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_entities", { entity_type: "institutions", country: "AU", type: "company", min_works_count: 100, limit: 5 }, (r) => { if (!r.results?.length) throw new Error("no results"); }],
  ["search_entities", { entity_type: "topics", country: "US", query: "x" }, (r) => { if (!r.error) throw new Error("expected error"); }],
  ["analyze_works", { institution_ids: ["I185261750"], from_year: 2024, to_year: 2024, top_n: 5 }, (r) => { if (!r.total_works || !r.open_access || !r.citation_impact || !r.top_fields?.length || !r.collaboration) throw new Error("incomplete profile " + Object.keys(r)); }],
  ["analyze_works", { query: "perovskite solar cells", from_year: 2015, sections: ["by_year", "top_institutions"], top_n: 5 }, (r) => { if (!r.by_year?.length || !r.top_institutions?.length || r.top_fields) throw new Error("sections wrong"); }],
  ["resolve_references", { references: [
    "10.7717/peerj.4375",
    "Piwowar et al. (2018) The state of OA. PeerJ",
    "Piwowar, H., Priem, J., Larivière, V., et al. (2018). The state of OA: a large-scale analysis of the prevalence and impact of Open Access articles. PeerJ, 6, e4375.",
    "Lazzarotto CR et al. CHANGE-seq reveals genetic and epigenetic effects on CRISPR-Cas9 genome-wide activity. Nat Biotechnol. 2020",
    "Smith, J. (2021). Quantum entanglement of kelp forests and municipal bond yields: a randomized trial. Journal of Imaginary Results, 12(3), 45-67.",
    "10.9999/definitely-not-real",
  ] }, (r) => {
    const m = r.results.map((x: any) => x.match);
    if (m[0] !== "exact" || !["exact","likely"].includes(m[1]) || m[2] !== "exact" || !["exact","likely"].includes(m[3]) || m[4] !== "none" || m[5] !== "none") throw new Error("unexpected matches " + JSON.stringify(m));
  }],
  // ---- keyword-aware search (oxjob #1469; KEYWORD_SEARCH) ----
  ["find_keywords", { description: "how microplastics affect human health", phrases: ["microplastics", "human health"], per_phrase: 3 }, (r) => { const ids = [...(r.from_description ?? []), ...(r.from_phrases ?? []).flatMap((p: any) => p.keywords)].map((k: any) => k.id); if (!ids.includes("microplastics") || !ids.includes("human-health")) throw new Error("expected microplastics + human-health, got " + ids); if (!(r.from_description?.[0]?.works > 0) || !r.from_description[0].top_titles?.length) throw new Error("no works/top titles"); }],
  ["search_works", { keyword_ids: ["microplastics"], from_year: 2024, preview: true, preview_limit: 3 }, (r) => { if (!r.total_results || !/keywords\.id:microplastics/.test(r.filter ?? "")) throw new Error("keyword_ids filter not applied " + r.filter); }],
  // Since #1521 a facet's text also matches the keywords it names, so the chosen keywords add only what the text
  // doesn't name: nanoplastics (not named by "microplastic") is what makes added_by_keywords > 0 here.
  ["keyword_search", { facets: [{ label: "microplastics", text: "microplastic or microplastics", keyword_ids: ["microplastics", "nanoplastics"] }, { label: "human health", text: '"human health"', keyword_ids: ["human-health"] }], open_access_only: true, sample_size: 3 }, (r) => { const c = r.counts ?? {}; if (!(c.combined > 0) || !(c.added_by_keywords > 0) || c.combined !== c.search_alone + c.added_by_keywords) throw new Error("counts don't add up " + JSON.stringify(c)); if (r.per_facet?.length !== 2 || r.added_sample?.length !== 3 || !/open access is \(true\)/.test(r.oql) || !/title-abstract-keywords has/.test(r.oql) || !r.reproduce_url) throw new Error("incomplete " + JSON.stringify(r).slice(0, 200)); }],
  ["keyword_search", { facets: [{ label: "x" }] }, (r) => { if (!r.error) throw new Error("expected error"); }],
  ["keyword_search", { facets: [{ text: "microplastics", keyword_ids: ["microplastics", "not-a-real-keyword-1469"] }] }, (r) => { if (!/not-a-real-keyword-1469/.test(r.error ?? "") || /microplastics,/.test(r.error)) throw new Error("expected unknown-id error naming only the bad id, got " + r.error); }],
  // ---- find_experts (oxjob #1274) ----
  ["find_experts", { query: "CRISPR off-target", institution_ids: ["I97018004"], from_year: 2021, limit: 5 }, (r) => { if (!r.experts?.length || !r.experts[0].evidence?.length || !r.experts[0].last_known_institutions?.length || r.experts[0].h_index == null || !r.oql) throw new Error("experts incomplete " + JSON.stringify(r.experts?.[0]).slice(0, 200)); if (r.experts.some((e: any) => e.matching_works < 2)) throw new Error("min_matching_works ignored"); }],
  ["find_experts", { query: "CRISPR off-target", institution_ids: ["I97018004"], from_year: 2021, institution_scope: "any_affiliation", sort: "recent", limit: 5 }, (r) => { if (!r.experts?.length) throw new Error("no experts"); const rec = r.experts.map((e: any) => e.recent_matching_works); if (rec.some((x: any, i: number) => i && x > rec[i - 1])) throw new Error("not sorted by recent " + rec); }],
  ["find_experts", { query: "Off-target effects of CRISPR-Cas9 genome editing and how to detect them.", mode: "semantic", limit: 3 }, (r) => { if (!r.experts?.length || !/semantic/.test(r.basis)) throw new Error("semantic basis missing"); }],
  ["find_experts", { query: "CRISPR off-target", from_year: 2021, exclude_coauthors_of: ["A5067184382"], limit: 5, sort: "h_index" }, (r) => { if (!r.experts?.length) throw new Error("no experts"); if (r.experts.some((e: any) => e.id === "A5067184382")) throw new Error("anchor not excluded"); const h = r.experts.map((e: any) => e.h_index); if (h.some((x: any, i: number) => i && x > h[i - 1])) throw new Error("not sorted by h " + h); }],
  ["find_experts", { topic_ids: ["T10102"], country: "CA", limit: 3 }, (r) => { if (!r.experts?.length || r.experts.some((e: any) => e.country !== "CA") || r.experts[0].topic_share == null) throw new Error("country/topic_share wrong " + JSON.stringify(r.experts?.map((e: any) => [e.name, e.country, e.topic_share]))); }],
  ["find_experts", { oql: 'works where title-abstract has ((vaping or "e-cigarette*") and "adolescen*") and year >= (2018)', limit: 3 }, (r) => { if (!r.experts?.length || !r.basis) throw new Error("oql experts missing"); }],
  ["find_experts", { oql: "works where year is (2020)", query: "x" }, (r) => { if (!r.error) throw new Error("expected exclusivity error"); }],
  ["find_experts", {}, (r) => { if (!r.error) throw new Error("expected 'give the topic' error"); }],
  // ---- profile curation (oxjob #1269): read-only paths + a no-op write the server skips ----
  ["search_works", { author_ids: ["A5023888391"], for_author: "A5023888391", limit: 5, include_abstracts: false }, (r) => { if (!r.profile?.name || !r.results?.length || !r.results[0].this_authorship?.raw_author_name || r.results[0].this_authorship.match !== "attributed") throw new Error("audit view incomplete " + JSON.stringify(r.results?.[0]?.this_authorship)); }],
  ["search_works", { author_ids: ["A5023888391"], for_author: "not-an-id" }, (r) => { if (!r.error) throw new Error("expected for_author validation error"); }],
  ["resolve_references", { author_id: "A5023888391", references: ["10.7717/peerj.4375", "10.1038/s41586-021-03819-2"] }, (r) => { if (r.results[0].on_profile !== true || r.results[1].on_profile !== false) throw new Error("on_profile wrong " + JSON.stringify(r.results.map((x: any) => x.on_profile))); }],
  ["find_candidate_works", { author_id: "A5023888391", orcid: "0000-0001-6187-6610", limit: 3 }, (r) => { if (!r.name_matches?.works?.length || !r.orcid_matches?.orcid_record?.works_on_record || !r.sibling_profiles) throw new Error("candidates incomplete " + Object.keys(r)); if (r.name_matches.works[0].this_authorship?.match === undefined) throw new Error("no byline pick"); }],
  ["find_candidate_works", { author_id: "A5023888391", name: "Jason Priem", sources: ["name"], from_year: 2015, limit: 3 }, (r) => { if (!r.name_matches) throw new Error("no name section"); if (r.orcid_matches || r.sibling_profiles) throw new Error("sources filter ignored"); }],
  ["get_my_account", {}, (r) => {
    if (r.error && /reconnect/i.test(r.error)) { console.log("     (grant has no personal key yet; users-api tools skipped until users-api ships #1269)"); return; }
    if (!r.user?.emails?.length || !("claim_eligibility" in r)) throw new Error("account incomplete " + Object.keys(r));
  }],
  ["list_my_curations", { limit: 3 }, (r) => { if (r.error && /reconnect/i.test(r.error)) return; if (typeof r.total !== "number") throw new Error("no total"); }],
  ["submit_curations", { items: [{ action: "set_display_name", value: "\u0000" }] }, (r) => { if (r.error && /reconnect/i.test(r.error)) return; if (!r.results?.[0] || r.results[0].status === "submitted") throw new Error("a control character must not be submitted: " + JSON.stringify(r.results?.[0])); }],
  ["submit_curations", { items: [{ action: "cancel", curation_id: "cur-doesnotexist" }, { action: "add_work", work_id: "10.9999/definitely-not-real", raw_author_name: "x" }] }, (r) => { if (r.error && /reconnect/i.test(r.error)) return; if (r.summary?.errors !== 2) throw new Error("expected 2 item errors " + JSON.stringify(r)); }],
  ["claim_author_profile", { author_id: "A5023888391" }, (r) => { if (r.error && /reconnect/i.test(r.error)) return; if (!r.already_claimed && !/already/.test(r.error ?? "")) throw new Error("expected already-claimed " + JSON.stringify(r)); }],
  // ---- pulled works: the API's default view hides them, include_pulled=true brings them back (oxjobs #1281, #2264) ----
  ["search_works", { oql: "works where title has (hydroxychloroquine) and year >= (2020)", preview: true }, (r) => { if (NOT_RETRACTED.test(r.oql)) throw new Error("the tools still add a retracted clause: " + r.oql); if (!/excluded by default/.test(r.pulled_works ?? "")) throw new Error("no pulled_works note"); if (r.results.some((w: any) => w.is_retracted || w.is_pulled)) throw new Error("pulled row leaked"); }],
  ["search_works", { oql: "works where title has (hydroxychloroquine) and year >= (2020)", preview: true, include_pulled: true }, (r) => { if (/retracted/.test(r.oql)) throw new Error("opt-in filtered: " + r.oql); if (!/included/.test(r.pulled_works ?? "") || !/include_pulled=true/.test(r.reproduce_url ?? "")) throw new Error("no included note or reproduce_url " + JSON.stringify(r).slice(0, 300)); }],
  ["search_works", { oql: "works where retracted is (true)", preview: true, preview_limit: 5 }, (r) => { if ((r.oql.match(/retracted/g) ?? []).length !== 1) throw new Error("double retracted clause: " + r.oql); if (!r.results.length || !r.results.every((w: any) => w.is_retracted === true)) throw new Error("expected only retracted rows"); }],
  ["search_works", { query: "hydroxychloroquine", from_year: 2020, limit: 3 }, (r) => { if (/is_retracted|is_pulled/.test(r.filter)) throw new Error("structured path adds a retracted filter: " + r.filter); if (!/excluded by default/.test(r.pulled_works ?? "")) throw new Error("no pulled_works note"); }],
  // a filter naming is_pulled is the API's shortcut (a 302 to include_pulled=true): the client must follow it
  ["search_works", { raw_filter: "is_pulled:true,is_retracted:false", limit: 3 }, (r) => { if (!r.results?.length || !r.results.every((w: any) => w.is_pulled === true && !w.is_retracted)) throw new Error("expected withdrawn rows " + JSON.stringify(r).slice(0, 300)); }],
  ["search_works", { author_ids: ["A5012924666"], for_author: "A5012924666", limit: 3 }, (r) => { if (/is_retracted/.test(r.filter)) throw new Error("audit view filters retractions: " + r.filter); if (!/included/.test(r.pulled_works ?? "")) throw new Error("audit view hides pulled works"); }],
  ["get_work", { id: "10.1016/j.ijantimicag.2020.105949" }, (r) => { const k = Object.keys(r); if (k[0] !== "is_retracted" || k[1] !== "warning") throw new Error("retracted work not flagged first: " + k.slice(0, 3).join(",")); }],
  ["resolve_references", { references: ["10.1016/j.ijantimicag.2020.105949", "10.7717/peerj.4375"] }, (r) => { if (r.summary.retracted !== 1) throw new Error("retracted count " + r.summary.retracted); if (!r.results[0].retracted || !r.results[0].retraction_warning || !r.note) throw new Error("retracted item not flagged"); if (r.results[1].retracted) throw new Error("clean item flagged"); }],
  ["group_works", { oql: "works where title has (hydroxychloroquine)", group_by: "year", limit: 5 }, (r) => { if (NOT_RETRACTED.test(r.oql)) throw new Error("group_works oql has the old retracted clause: " + r.oql); if (!r.pulled_works) throw new Error("no note"); }],
  // OQL calculations (#1537)
  ["calculate_works", { oql: "get works where topic is (T10878); then, group those works by institution in (I63966007, I97018004, I136199984); finally, summarize using count, mean FWCI, and percent open access" }, (r) => { if (r.groups?.length !== 3 || typeof r.groups[0]["mean FWCI"] !== "number" || typeof r.groups[0]["percent open access"] !== "number" || !r.summary?.all?.count || !r.price?.credits || NOT_RETRACTED.test(r.oql)) throw new Error("bad calculation " + JSON.stringify(r).slice(0, 300)); }],
  ["check_oql", { oql: "get works where topic is (T10878); then, group those works by FWCI; finally, summarize using count" }, (r) => { if (r.valid !== false || !r.problems?.[0]?.fix) throw new Error("bad check " + JSON.stringify(r).slice(0, 300)); }],
  ["check_oql", { oql: "get works where topic is (T10878); then, group those works by year; finally, summarize using count and mean FWCI" }, (r) => { if (r.valid !== true || !r.price?.credits || typeof r.estimated_seconds !== "number") throw new Error("bad check " + JSON.stringify(r).slice(0, 300)); }],
  ["search_works", { oql: "get works where topic is (T10878); then, summarize using count and mean FWCI" }, (r) => { if (!r.summary?.all?.count || r.results) throw new Error("pipeline calculation not shaped " + JSON.stringify(r).slice(0, 300)); }],
  // The new form (OQL core v3, #1555): the API's echo once its default flips, which agents paste back
  ["search_works", { oql: "get works since 2020 with hydroxychloroquine in the title", preview: true }, (r) => { if (r.error || !r.total_results || NOT_RETRACTED.test(r.oql) || !/excluded by default/.test(r.pulled_works ?? "")) throw new Error("sentence list " + JSON.stringify(r).slice(0, 300)); }],
  ["search_works", { oql: "get non-retracted works about kelp since 2020, newest first", limit: 5, include_abstracts: false }, (r) => { const y = (r.results ?? []).map((w: any) => w.publication_date ?? String(w.year)); if (r.error || y.length < 2 || [...y].sort().reverse().join() !== y.join() || (r.oql.match(/retracted/g) ?? []).length !== 1) throw new Error("sentence order " + JSON.stringify(r).slice(0, 300)); }],
  ["search_works", { oql: "get open access articles about kelp", preview: true, preview_sample: "random", preview_limit: 5 }, (r) => { if (r.error || r.results?.length !== 5 || r.total_results <= 5) throw new Error("sentence random preview " + JSON.stringify(r).slice(0, 300)); }],
  ["search_works", { oql: "get the count of works about kelp by year" }, (r) => { if (r.error || !r.groups?.length || !r.summary?.all?.count) throw new Error("sentence table in search_works " + JSON.stringify(r).slice(0, 300)); }],
  ["group_works", { oql: "get works about kelp since 2015", group_by: "year", limit: 20 }, (r) => { if (r.error || (r.groups?.length ?? 0) < 5 || NOT_RETRACTED.test(r.oql)) throw new Error("sentence group_works " + JSON.stringify(r).slice(0, 300)); }],
  ["calculate_works", { oql: "get the count and mean FWCI of works in the topic (T10878) by country, highest mean FWCI first", limit: 5 }, (r) => { const v = (r.groups ?? []).map((g: any) => g["mean FWCI"]); if (r.error || v.length !== 5 || [...v].sort((a, b) => b - a).join() !== v.join() || NOT_RETRACTED.test(r.oql)) throw new Error("sentence calculation " + JSON.stringify(r).slice(0, 300)); }],
  ["calculate_works", { oql: "get the count of works in the topic (T10005) by journal. Only journals with at least 50 works in the topic (T10005).", limit: 3 }, (r) => { if (r.error || !r.groups?.length || r.groups.some((g: any) => g.count < 50)) throw new Error("sentence floor " + JSON.stringify(r).slice(0, 300)); }],
  ["calculate_works", { oql: "get the count and mean FWCI of works about kelp by country, highest first" }, (r) => { if (!/name it/.test(r.error ?? "")) throw new Error("expected the API's own refusal, got " + JSON.stringify(r).slice(0, 300)); }],
  ["check_oql", { oql: "get the count of works about kelp by year" }, (r) => { if (r.valid !== true || !r.price?.credits || !r.checked_oql) throw new Error("sentence check " + JSON.stringify(r).slice(0, 300)); }],
  ["list_citations", { work_id: "W2741809807", limit: 3 }, (r) => { if (!/excluded by default/.test(r.pulled_works ?? "")) throw new Error("no pulled_works note"); }],
  ["analyze_works", { institution_ids: ["I27837315"], from_year: 2023, sections: ["by_type"] }, (r) => { if (!/excluded by default/.test(r.pulled_works ?? "")) throw new Error("no pulled_works note"); }],
];

const listed = new Set(tools.map((t) => t.name));
for (const [name, args, check] of calls) {
  if (!listed.has(name)) { console.log(`skip ${name} (not registered on this deployment)`); continue; }
  const t0 = Date.now();
  try {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { parsed = { text }; }
    check(parsed);
    const approxTokens = Math.round(text.length / 4);
    console.log(`ok   ${name} ${JSON.stringify(args).slice(0, 70)}  ${Date.now() - t0}ms ~${approxTokens} tok${parsed.error ? " (expected error: " + parsed.error.slice(0, 60) + ")" : ""}`);
  } catch (e: any) {
    failures++;
    console.log(`FAIL ${name} ${JSON.stringify(args).slice(0, 70)}: ${e?.message ?? e}`);
  }
}
// Alert tools (oxjob #1509): create, list, change, turn off, delete on the smoke user's own
// account, then a refusal. Writes to the real users-api; the alert is deleted at the end.
if (listed.has("create_alert")) {
  const callJson = async (name: string, args: Record<string, any>) => {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    try { return JSON.parse(text); } catch { return { error: text }; }
  };
  const step = async (label: string, fn: () => Promise<void>) => {
    try { await fn(); console.log(`ok   alerts: ${label}`); }
    catch (e: any) { failures++; console.log(`FAIL alerts: ${label}: ${e?.message ?? e}`); }
  };
  const oql = 'works where title-abstract has ("coral bleaching") and year >= (2025)';
  let id: string | undefined;
  await step("create_alert from OQL, with a preview", async () => {
    let r = await callJson("create_alert", { name: "Smoke test: coral bleaching", oql, frequency: "monthly" });
    const stale = /existing id: (\w+)/.exec(r.error ?? "")?.[1];
    if (stale) {  // left over from a failed run
      await callJson("delete_alert", { id: stale });
      r = await callJson("create_alert", { name: "Smoke test: coral bleaching", oql, frequency: "monthly" });
    }
    if (!r.alert?.id || r.alert.frequency !== "monthly" || !r.alert.api_url || !r.matching_works_today || !r.newest?.length) throw new Error(JSON.stringify(r).slice(0, 300));
    id = r.alert.id;
  });
  await step("list_my_alerts shows it", async () => {
    const r = await callJson("list_my_alerts", {});
    if (!r.results?.some((a: any) => a.id === id)) throw new Error(JSON.stringify(r).slice(0, 300));
  });
  await step("update_alert renames and goes weekly", async () => {
    const r = await callJson("update_alert", { id, name: "Smoke test: coral bleaching (renamed)", frequency: "weekly" });
    if (r.alert?.frequency !== "weekly" || !/renamed/.test(r.alert?.name)) throw new Error(JSON.stringify(r).slice(0, 300));
  });
  await step("update_alert off keeps the saved search", async () => {
    const r = await callJson("update_alert", { id, frequency: "off" });
    if (r.alert?.frequency !== "off") throw new Error(JSON.stringify(r).slice(0, 300));
    const l = await callJson("list_my_alerts", { include_saved_searches: true });
    if (!l.results?.some((a: any) => a.id === id && a.frequency === "off")) throw new Error("not listed as a saved search");
  });
  await step("delete_alert", async () => {
    const r = await callJson("delete_alert", { id });
    if (r.error) throw new Error(r.error);
    const l = await callJson("list_my_alerts", { include_saved_searches: true });
    if (l.results?.some((a: any) => a.id === id)) throw new Error("still listed after delete");
    id = undefined;
  });
  await step("create_alert refuses a non-works search with a code", async () => {
    const r = await callJson("create_alert", { name: "Smoke test: authors", url: "https://api.openalex.org/authors?filter=display_name.search:doudna" });
    if (!/^[a-z_]+: /.test(r.error ?? "")) throw new Error("expected a coded refusal, got " + JSON.stringify(r).slice(0, 300));
  });
  if (id) await callJson("delete_alert", { id });
}

await client.close();
console.log(failures ? `\n${failures} failure(s)` : "\nall good");
process.exit(failures ? 1 : 0);
