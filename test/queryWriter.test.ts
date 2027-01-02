import { describe, it, expect } from "vitest";
import { parseRequest, callerKey, creditsFor, handle, confidence, shapeOf, accountOf, asksAboutOwnWorks, claimedAuthor, REFUSED_HERE_NOTE, PRICE_MULTIPLIER, MAX_QUERY_CHARS, USER_ID_HEADER, ORG_ID_HEADER } from "../src/queryText";
import { costUsd } from "../src/chat";
import { helpDesk } from "../src/router";

/** A request message's text, whether sent as a string or as blocks (the newest carries a cache mark). */
const textOf = (c: any): string => (typeof c === "string" ? c : c.map((b: any) => b.text ?? "").join("\n"));


const BASE = "https://api.openalex.org";

function fakeOpenAlex() {
  return {
    async get() { return { results: [{ id: "https://openalex.org/I146416000", display_name: "University of Kansas", works_count: 1 }] }; },
    async checkOql(oql: string) { return { oql, validation: { valid: true, errors: [] } }; },
    async post() { return { meta: { count: 5559 }, results: [{ id: "https://openalex.org/W1", display_name: "Coffee and health", publication_year: 2021, cited_by_count: 3 }] }; },
  };
}

const USAGE = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 };

function fakeAnthropic(turns: any[][], usage = USAGE) {
  const requests: any[] = [];
  let i = 0;
  return {
    requests,
    messages: {
      async create(body: any) {
        requests.push(JSON.parse(JSON.stringify(body)));
        const content = turns[Math.min(i, turns.length - 1)];
        i++;
        return { id: `m${i}`, type: "message", role: "assistant", model: body.model, content, stop_reason: content.length ? "tool_use" : "end_turn", stop_sequence: null, usage } as any;
      },
    },
  };
}

const tool = (id: string, name: string, input: any) => ({ type: "tool_use", id, name, input });

/**
 * A fake that answers by role, since the router runs beside the agent: the router (a JSON-schema call), the help desk
 * (its read_help_page tool) and the agent (its submit tool), each from its own canned turns. `agentHangs`: the agent's
 * call waits until it is stopped, like a real model call still thinking when the router says help desk.
 */
function fakeRoles(roles: { router?: any[][]; help?: any[][]; agent?: any[][]; agentHangs?: boolean }) {
  const seen: Record<string, any[]> = { router: [], help: [], agent: [] };
  const at: Record<string, number> = { router: 0, help: 0, agent: 0 };
  return {
    seen,
    messages: {
      async create(body: any, options?: { signal?: AbortSignal }) {
        const role = body.output_config?.format ? "router" : (body.tools ?? []).some((t: any) => t.name === "read_help_page") ? "help" : "agent";
        seen[role].push(JSON.parse(JSON.stringify(body)));
        if (role === "agent" && roles.agentHangs) {
          await new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
        }
        const turns = roles[role as "router" | "help" | "agent"] ?? [[]];
        const content = turns[Math.min(at[role]++, turns.length - 1)];
        return { id: `m`, type: "message", role: "assistant", model: body.model, content, stop_reason: content.some((b: any) => b.type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null, usage: USAGE } as any;
      },
    },
  };
}
const DATA = async () => ({ route: "data" as const, costUsd: 0 });
const SUBMIT = tool("s", "submit", { oql: "get works where title-abstract-keywords has (coffee AND health) and it's open access", sort: "", note: "All years." });

const jevFetch = (p: number) => (async () => new Response(JSON.stringify({ answers: { answers: { type: "noul", noul: p } }, usage: { input_tokens: 600 } }))) as unknown as typeof fetch;

const get = (path: string, key = "k123") => new Request(BASE + path, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
const post = (body: any, key = "k123") => new Request(BASE + "/query/text", {
  method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body),
});

describe("parseRequest", () => {
  it("refuses an over-long current_query or institution, on GET and POST, before any model call (#1762)", async () => {
    const long = "x".repeat(MAX_QUERY_CHARS + 1);
    expect(await parseRequest(post({ text: "kelp", current_query: long }))).toMatchObject({ status: 400, error: expect.stringMatching(/current_query is too long/) });
    expect(await parseRequest(get(`/query/text?text=kelp&current_query=${long}`))).toMatchObject({ status: 400 });
    expect(await parseRequest(post({ text: "kelp", institution: { id: "I".repeat(101), name: "KU" } }))).toMatchObject({ status: 400, error: expect.stringMatching(/institution/) });
    expect(await parseRequest(post({ text: "kelp", institution: { id: "I1", name: "K".repeat(301) } }))).toMatchObject({ status: 400 });
    expect(await parseRequest(post({ text: "kelp", current_query: "x".repeat(MAX_QUERY_CHARS), institution: { id: "I".repeat(100), name: "K".repeat(300) } })))
      .toMatchObject({ text: "kelp", currentQuery: "x".repeat(MAX_QUERY_CHARS) });
    const anthropic = fakeAnthropic([[SUBMIT]]);
    const res = await handle(post({ text: "kelp", current_query: long }), { OPENALEX_API_BASE: BASE }, { anthropic, openalex: fakeOpenAlex(), guide: "G", route: DATA });
    expect(res.status).toBe(400);
    expect(res.headers.get("X-Credits-Cost")).toBe("0");
    expect(anthropic.requests).toHaveLength(0);
  });
  it("reads the question from the path", async () => {
    expect(await parseRequest(get("/query/text/open%20access%20coffee"))).toEqual({ text: "open access coffee", currentQuery: null, institution: null, history: [] });
  });
  it("reads ?text= and ?current_query=", async () => {
    const r: any = await parseRequest(get("/query/text?text=kelp&current_query=get%20works"));
    expect(r.text).toBe("kelp");
    expect(r.currentQuery).toBe("get works");
  });
  it("reads a POST body", async () => {
    expect(await parseRequest(post({ text: " since 2020 ", current_query: "get works where title has kelp", institution: { id: "I146416000", name: "KU" } })))
      .toEqual({ text: "since 2020", currentQuery: "get works where title has kelp", institution: { id: "I146416000", name: "KU" }, history: [] });
  });
  it("reads the chat's history, keeps the newest 6 and drops malformed turns", async () => {
    const history = [{ text: "q0", oql: "get works about a" }, { text: "", oql: "x" }, "junk",
      ...[1, 2, 3, 4, 5, 6].map((i) => ({ text: `q${i}`, oql: i === 3 ? null : `get works about b${i}` }))];
    const r: any = await parseRequest(post({ text: "since 2020", history }));
    expect(r.history.map((h: any) => h.text)).toEqual(["q1", "q2", "q3", "q4", "q5", "q6"]);
    expect(r.history[2].oql).toBeNull();
  });
  it("refuses empty, long, non-JSON and wrong-method requests", async () => {
    expect(await parseRequest(get("/query/text/"))).toMatchObject({ status: 400 });
    expect(await parseRequest(post({ text: "x".repeat(2001) }))).toMatchObject({ status: 400 });
    expect(await parseRequest(post("not json"))).toMatchObject({ status: 400 });
    expect(await parseRequest(new Request(BASE + "/query/text", { method: "DELETE" }))).toMatchObject({ status: 405 });
    expect(await parseRequest(get("/works"))).toMatchObject({ status: 404 });
  });
});

describe("callerKey and creditsFor", () => {
  it("takes the bearer key, else api_key", () => {
    expect(callerKey(get("/query/text/x", "abc"))).toBe("abc");
    expect(callerKey(new Request(BASE + "/query/text/x?api_key=zzz"))).toBe("zzz");
    expect(callerKey(new Request(BASE + "/query/text/x"))).toBeNull();
  });
  it("rounds credits up", () => {
    expect(creditsFor(0.02)).toBe(200);
    expect(creditsFor(0.020001)).toBe(201);
    expect(creditsFor(0)).toBe(0);
  });
});

describe("handle", () => {
  it("answers with the query, note, confidence, count and a cost header the proxy settles from", async () => {
    const anthropic = fakeAnthropic([[tool("r", "run_oql", { oql: SUBMIT.input.oql })], [SUBMIT]]);
    const res = await handle(get("/query/text/open%20access%20articles%20about%20coffee%20and%20health"), { OPENALEX_API_BASE: BASE, TYPESAFE_API_KEY: "t" },
      { anthropic, openalex: fakeOpenAlex(), fetchImpl: jevFetch(0.874), guide: "G", route: DATA });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.oql).toContain("coffee AND health");
    expect(body.note).toBe("All years.");
    expect(body.confidence).toBe(0.874);
    expect(body.count).toBe(5559);
    const usd = 2 * costUsd(USAGE) + 600 * 0.042 / 1e6;
    expect(body.meta.cost.credits).toBe(Math.ceil(usd * PRICE_MULTIPLIER * 10000));
    expect(body.meta.cost.usd).toBe(body.meta.cost.credits / 10000);   // the price, not our cost
    expect(res.headers.get("X-Credits-Cost")).toBe(String(body.meta.cost.credits));
    expect(body.meta.model).toBe("claude-opus-5-5");
  });

  it("logs one line per request: how it went, the question, the queries and the account's ids, never the key", async () => {
    const lines: string[] = [];
    const anthropic = fakeAnthropic([[tool("r", "run_oql", { oql: SUBMIT.input.oql })], [SUBMIT]]);
    const asked = post({ text: "open access articles about coffee and health", current_query: "get works about coffee",
      history: [{ text: "coffee", oql: "get works about coffee" }], institution: { id: "I146416000", name: "University of Kansas" } }, "k123-secret");
    asked.headers.set(USER_ID_HEADER, "user-abc");
    await handle(asked, { OPENALEX_API_BASE: BASE, TYPESAFE_API_KEY: "t" },
      { anthropic, openalex: fakeOpenAlex(), fetchImpl: jevFetch(0.874), guide: "G", route: DATA }, (l) => lines.push(l));
    const orgAsked = get("/query/text/kelp", "k123-secret");
    orgAsked.headers.set(ORG_ID_HEADER, "org-xyz");
    await handle(orgAsked, { OPENALEX_API_BASE: BASE }, { anthropic: fakeAnthropic([[{ type: "text", text: "hmm ".repeat(80) }]]), openalex: fakeOpenAlex(), guide: "G", route: DATA }, (l) => lines.push(l));
    await handle(post({ text: "" }), { OPENALEX_API_BASE: BASE }, {}, (l) => lines.push(l));
    expect(lines).toHaveLength(3);
    for (const l of lines) expect(l).not.toMatch(/k123|secret|Bearer|Kansas|I146416000/i);
    const [ok, none, bad] = lines.map((l) => JSON.parse(l));
    expect(ok).toMatchObject({ event: "query_text", v: 5, path: "model", colo: null, status: 200, error: null, me: null, route: "query", follow_up: true, history: 1, words: 7, tries: 1,
      count: 5559, confidence: 0.874, shape: "list", user_id: "user-abc", org_id: null,
      text: "open access articles about coffee and health", current_query: "get works about coffee", oql: SUBMIT.input.oql });
    expect(ok.credits).toBeGreaterThan(0);
    expect(none).toMatchObject({ status: 422, error: "The assistant stopped without a query.", follow_up: false, count: null, text: "kelp", oql: null, user_id: null, org_id: "org-xyz" });
    expect(bad).toMatchObject({ status: 400, words: null, text: null, user_id: null });
  });

  it("reads the account's ids from the proxy's headers only, trimmed and capped", () => {
    const r = new Request(BASE + "/query/text/kelp", { headers: { [USER_ID_HEADER]: "  user-abc ", [ORG_ID_HEADER]: "x".repeat(500) } });
    expect(accountOf(r)).toEqual({ userId: "user-abc", orgId: "x".repeat(100) });
    expect(accountOf(get("/query/text/kelp"))).toEqual({ userId: null, orgId: null });
  });

  it("answers a model refused for the caller's region with a free reply, not an error; another 403 stays a 502", async () => {
    // the SDK's message for Anthropic's region refusal (#1494: 27 Nov 2026), and for a key without access
    const refusal = (body: any) => ({ messages: { async create() { throw Object.assign(new Error(`403 ${JSON.stringify(body)}`), { status: 403, error: body }); } } });
    const region = refusal({ error: { type: "forbidden", message: "Request not allowed" } });
    const lines: string[] = [];
    const asked = post({ text: "papers on coffee and sleep in older adults" });
    Object.defineProperty(asked, "cf", { value: { colo: "HKG" } });
    const res = await handle(asked, { OPENALEX_API_BASE: BASE }, { anthropic: region, openalex: fakeOpenAlex(), guide: "G", route: DATA }, (l) => lines.push(l));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Credits-Cost")).toBe("0");
    expect(await res.json()).toMatchObject({ route: "unavailable", oql: null, note: REFUSED_HERE_NOTE });
    expect(JSON.parse(lines[0])).toMatchObject({ v: 5, status: 200, route: "unavailable", colo: "HKG", credits: 0 });
    expect(JSON.parse(lines[0]).error).toMatch(/^The model call failed: 403 .*forbidden/);
    const denied = refusal({ type: "error", error: { type: "permission_error", message: "Your key does not have access to this model." } });
    expect((await handle(post({ text: "papers on coffee and sleep in older adults" }), { OPENALEX_API_BASE: BASE }, { anthropic: denied, openalex: fakeOpenAlex(), guide: "G", route: DATA })).status).toBe(502);
  });

  it("falls back on the front door's weak answer, free, when the model has none (#1660)", async () => {
    const works = (count: number) => ({ ...fakeOpenAlex(),
      async get(path: string) { return path === "/works" ? { meta: { count, x_query: { x_new_oql: "get works about (kelp basalt)" } }, results: [] } : { results: [] }; } });
    const failing = (status: number, type: string) => ({ messages: { async create() { throw Object.assign(new Error(`${status} ${type}`), { status, error: { error: { type } } }); } } });
    const region = failing(403, "forbidden");
    const down = failing(500, "api_error");
    const ask = (anthropic: any, count: number) => handle(
      post({ text: "kelp basalt" }), { OPENALEX_API_BASE: BASE }, { anthropic, openalex: works(count), guide: "G", route: DATA });
    for (const anthropic of [region, down, fakeAnthropic([[]])]) {
      const res = await ask(anthropic, 1);
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Credits-Cost")).toBe("0");
      const body: any = await res.json();
      expect(body).toMatchObject({ route: "keywords", oql: "get works about (kelp basalt)", count: 1, meta: { path: "keywords", tried: ["keywords"], cost: { credits: 0, usd: 0 } } });
      expect(body.meta.model_error).toBeTruthy();
    }
    // a weak answer that found nothing is no net: these replies stay as they were
    expect(await (await ask(region, 0)).json()).toMatchObject({ route: "unavailable", note: REFUSED_HERE_NOTE });
    expect((await ask(down, 0)).status).toBe(502);
    // the model's own answer wins when it has one
    expect(await (await ask(fakeAnthropic([[SUBMIT]]), 1)).json()).toMatchObject({ route: "query", meta: { path: "model", tried: ["keywords"] } });
  });

  it("logs a thrown request as a 500 and logs nothing without a logger", async () => {
    const lines: string[] = [];
    const broken = { messages: { async create() { throw new Error("boom"); } } };
    const failing = { ...fakeOpenAlex(), async post() { throw new Error("down"); }, async get() { throw new Error("down"); } };
    await handle(post({ text: "kelp" }), { OPENALEX_API_BASE: BASE }, { anthropic: broken, openalex: failing, guide: "G", route: async () => { throw new Error("router down"); } }, (l) => lines.push(l)).catch(() => {});
    expect(JSON.parse(lines[0])).toMatchObject({ status: 500, words: 1 });
    expect(await handle(post({ text: "" }), { OPENALEX_API_BASE: BASE })).toBeTruthy();
  });

  it("names a query's shape: one number, a table, a list or the general form", () => {
    expect(shapeOf("get the count of works about kelp")).toBe("number");
    expect(shapeOf("get the count and mean FWCI of works about kelp by country")).toBe("table");
    expect(shapeOf("get authors at [UBC](I141945490), most cited first")).toBe("list");
    expect(shapeOf("get works where it's about kelp; then, group those works by year; finally, summarize using count")).toBe("general");
    expect(shapeOf("get authors at [UBC](I141945490) who published works where it's about kelp")).toBe("table");
    expect(shapeOf(null)).toBeNull();
  });

  it("needs the caller's key and charges nothing without one", async () => {
    const res = await handle(get("/query/text/kelp", ""), { OPENALEX_API_BASE: BASE }, { anthropic: fakeAnthropic([[SUBMIT]]), openalex: fakeOpenAlex() });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Credits-Cost")).toBe("0");
  });

  it("reports what the model cost when it finds no query (422; the proxy charges errors nothing)", async () => {
    // a stop with more than a short question back is a failure, not a reply
    const res = await handle(get("/query/text/kelp"), { OPENALEX_API_BASE: BASE }, { anthropic: fakeAnthropic([[{ type: "text", text: "hmm ".repeat(80) }]]), openalex: fakeOpenAlex(), guide: "G", route: DATA });
    expect(res.status).toBe(422);
    expect(Number(res.headers.get("X-Credits-Cost"))).toBe(Math.ceil(costUsd(USAGE) * PRICE_MULTIPLIER * 10000));
  });

  it("runs a Boolean search string as typed, with no model call and no model charge", async () => {
    const anthropic = fakeAnthropic([[SUBMIT]]);
    const res = await handle(post({ text: '("kelp forest" OR seaweed) AND decline' }), { OPENALEX_API_BASE: BASE }, { anthropic, openalex: fakeOpenAlex(), guide: "G" });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Credits-Cost")).toBe("0");
    expect(anthropic.requests).toHaveLength(0);
    const body: any = await res.json();
    expect(body).toMatchObject({ route: "search_string", oql: 'get works where title-abstract-keywords has (("kelp forest" OR seaweed) AND decline)', count: 5559 });
    expect(body.preview).not.toHaveProperty("pipeline");   // the older form is for the word check only
    expect(body.note).toContain("run as written over titles, abstracts and keywords");
  });

  it("answers a pasted title from a confirmed lookup", async () => {
    const anthropic = fakeAnthropic([[SUBMIT]]);
    const oa = { ...fakeOpenAlex(), async post() { return { meta: { count: 1 }, results: [{ id: "https://openalex.org/W2", display_name: "Coffee and Health: A Review of Recent Human Research", publication_year: 2006 }] }; } };
    const res = await handle(post({ text: "Coffee and Health: A Review of Recent Human Research" }), { OPENALEX_API_BASE: BASE }, { anthropic, openalex: oa, guide: "G" });
    const body: any = await res.json();
    expect(body).toMatchObject({ route: "title", oql: 'get works where title has ("Coffee and Health: A Review of Recent Human Research")', note: "The paper with this title." });
    expect(anthropic.requests).toHaveLength(0);
  });

  it("answers a how-to with no subject from the help site, with a link and no query", async () => {
    const anthropic = fakeRoles({ agentHangs: true, agent: [[SUBMIT]], help: [
      [tool("p", "read_help_page", { url: "https://help.openalex.org/how-to/fixing-authors/" })],
      [tool("a", "answer", { text: "Claim your profile, then add or remove works yourself.", link: "https://help.openalex.org/how-to/fixing-authors/" })],
    ] });
    const pages: string[] = [];
    const fetchImpl = (async (u: any) => { pages.push(String(u)); return new Response(String(u).endsWith("llms.txt") ? "# OpenAlex Help\n- [Fixing authors](https://help.openalex.org/how-to/fixing-authors/)" : "# Fixing authors\nClaim it."); }) as unknown as typeof fetch;
    const res = await handle(post({ text: "how do I fix my author profile?" }), { OPENALEX_API_BASE: BASE },
      { anthropic, openalex: fakeOpenAlex(), guide: "G", fetchImpl, route: async () => ({ route: "help_desk", costUsd: 0.0003 }) });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body).toMatchObject({ route: "help_desk", oql: null, link: "https://help.openalex.org/how-to/fixing-authors/" });
    expect(body.answer).toContain("Claim your profile");
    expect(pages).toContain("https://help.openalex.org/how-to/fixing-authors.md");
    expect(anthropic.seen.help[0].system[0].text).toContain("# OpenAlex Help");
    expect(anthropic.seen.agent.length).toBe(1);   // started beside the router, stopped when it said help desk
    expect(body.meta.cost.credits).toBe(Math.ceil((0.0003 + 2 * (1000 * 4 + 200 * 20 + 9000 * 0.2) / 1e6) * PRICE_MULTIPLIER * 10000));
  });

  it("drops a help-desk link that isn't an https page on help.openalex.org (#1762)", async () => {
    const fetchImpl = (async (u: any) => new Response(String(u).endsWith("llms.txt") ? "# OpenAlex Help" : "# Page")) as unknown as typeof fetch;
    const linkFor = async (link: string) => {
      const anthropic = fakeRoles({ help: [[tool("a", "answer", { text: "See the help page.", link })]] });
      const res = await handle(post({ text: "how do I fix my author profile?" }), { OPENALEX_API_BASE: BASE },
        { anthropic, openalex: fakeOpenAlex(), guide: "G", fetchImpl, route: async () => ({ route: "help_desk", costUsd: 0 }) });
      return ((await res.json()) as any).link;
    };
    for (const bad of ["javascript:alert(1)", "https://evil.example/", "//evil.example/how-to/", "http://evil.example/", "https://help.openalex.org.evil.example/", "https://x@help.openalex.org/", "https://help.openalex.org:8443/", ""]) {
      expect(await linkFor(bad)).toBeNull();
    }
    expect(await linkFor("https://help.openalex.org/how-to/fixing-authors/")).toBe("https://help.openalex.org/how-to/fixing-authors/");
    // a relative link is read against the help site, and http on that host is upgraded
    expect(await linkFor("/how-to/fixing-authors/")).toBe("https://help.openalex.org/how-to/fixing-authors/");
    expect(await linkFor("http://help.openalex.org/how-to/fixing-authors/")).toBe("https://help.openalex.org/how-to/fixing-authors/");
  });

  it("routes with the router model and falls back to data when the router fails", async () => {
    const anthropic = fakeRoles({ router: [[{ type: "text", text: '{"route": "data"}' }]], agent: [[SUBMIT]] });
    const res = await handle(post({ text: "open access articles about coffee and health" }), { OPENALEX_API_BASE: BASE }, { anthropic, openalex: fakeOpenAlex(), guide: "G" });
    expect(res.status).toBe(200);
    expect(anthropic.seen.router[0].model).toBe("claude-haiku-5-5");
    expect(anthropic.seen.router[0].output_config.format.schema.properties.route.enum).toEqual(["help_desk", "data"]);
    expect(anthropic.seen.agent[0].model).toBe("claude-opus-5-5");
    const broken = fakeRoles({ router: [[{ type: "text", text: "not json" }]], agent: [[SUBMIT]] });
    expect((await handle(post({ text: "open access articles about coffee and health" }), { OPENALEX_API_BASE: BASE }, { anthropic: broken, openalex: fakeOpenAlex(), guide: "G" })).status).toBe(200);
  });

  it("charges our cost times the multiplier, which a Worker var can change (never below 1)", async () => {
    const run = async (env: any) => {
      const res = await handle(post({ text: "coffee and health" }), { OPENALEX_API_BASE: BASE, ...env }, { anthropic: fakeRoles({ agent: [[SUBMIT]] }), openalex: fakeOpenAlex(), guide: "G", route: DATA });
      return Number(res.headers.get("X-Credits-Cost"));
    };
    const base = await run({ PRICE_MULTIPLIER: "1" });
    expect(PRICE_MULTIPLIER).toBe(3);
    expect(await run({})).toBe(Math.ceil(costUsd(USAGE) * 3 * 10000));
    expect(await run({ PRICE_MULTIPLIER: "2" })).toBe(Math.ceil(costUsd(USAGE) * 2 * 10000));
    expect(await run({ PRICE_MULTIPLIER: "0.5" })).toBe(await run({}));   // never below cost
    expect(base).toBe(Math.ceil(costUsd(USAGE) * 10000));
  });

  it("runs a follow-up on the follow-up model and effort when they are set", async () => {
    const anthropic = fakeRoles({ agent: [[SUBMIT]] });
    const env = { OPENALEX_API_BASE: BASE, FOLLOWUP_MODEL: "claude-sonnet-5-5", FOLLOWUP_EFFORT: "high" };
    const res = await handle(post({ text: "only open access", current_query: "get works about coffee" }), env, { anthropic, openalex: fakeOpenAlex(), guide: "G", route: DATA });
    const body: any = await res.json();
    expect(anthropic.seen.agent[0].model).toBe("claude-sonnet-5-5");
    expect(anthropic.seen.agent[0].output_config.effort).toBe("high");
    expect(body.meta).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });
    await handle(post({ text: "coffee and health" }), env, { anthropic, openalex: fakeOpenAlex(), guide: "G", route: DATA });
    expect(anthropic.seen.agent.at(-1).model).toBe("claude-opus-5-5");   // a fresh question keeps the agent's model
  });

  it("returns the question left out, what's out of reach and a line of how-to", async () => {
    const sub = tool("s", "submit", { ...SUBMIT.input, left_out: "what they cite", out_of_reach: " ", howto: "Search titles and abstracts for coffee and health, then filter to open access." });
    const res = await handle(post({ text: "how do I find open access articles about coffee and health, and what do they cite?" }), { OPENALEX_API_BASE: BASE },
      { anthropic: fakeAnthropic([[sub]]), openalex: fakeOpenAlex(), guide: "G", route: DATA });
    const body: any = await res.json();
    expect(body).toMatchObject({ route: "query", left_out: "what they cite", out_of_reach: null });
    expect(body.howto).toContain("filter to open access");
  });

  it("passes a follow-up's current query on and has no spending cap beyond the turn limit", async () => {
    const pricey = { input_tokens: 0, output_tokens: 8000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }; // $0.16 a turn
    const anthropic = fakeAnthropic([[tool("f", "find_entity", { type: "institutions", name: "Kansas" })], [tool("r", "run_oql", { oql: "x" })], [SUBMIT]], pricey);
    const res = await handle(post({ text: "only open access", current_query: "get works where title has (coffee AND health)" }), { OPENALEX_API_BASE: BASE },
      { anthropic, openalex: fakeOpenAlex(), guide: "G", route: DATA });
    expect(res.status).toBe(200);
    expect(anthropic.requests).toHaveLength(3);
    expect(JSON.stringify(anthropic.requests[1].messages)).not.toContain("Last turn");
    expect(textOf(anthropic.requests[0].messages[0].content)).toContain("The results page currently shows this query: get works where title has (coffee AND health)");
    const body: any = await res.json();
    expect(body.meta.cost.credits).toBe(Math.ceil(3 * costUsd(pricey) * PRICE_MULTIPLIER * 10000));
    expect(body.confidence).toBeNull(); // no Jev key configured
  });
});

describe("when a model is unavailable (#1660)", () => {
  const ENV = { OPENALEX_API_BASE: BASE, FOLLOWUP_MODEL: "claude-haiku-5-5", FOLLOWUP_EFFORT: "high", PRICE_MULTIPLIER: "1" };
  const HAIKU = "claude-haiku-5-5", OPUS = "claude-opus-5-5";
  const FOLLOW_UP = { text: "only open access", current_query: "get works about coffee and health" };
  const apiError = (status: number | undefined, type: string) =>
    Object.assign(new Error(`${status ?? "Connection error:"} ${type}`), status ? { status, error: { type: "error", error: { type } } } : {});

  /** Plays one step per call: an error to throw, or the content to answer with. */
  function scripted(steps: Array<Error | any[]>) {
    const requests: any[] = [], retries: any[] = [];
    return {
      requests, retries,
      messages: {
        async create(body: any, opts?: any) {
          const step = steps[requests.length];
          retries.push(opts?.maxRetries);
          requests.push(JSON.parse(JSON.stringify(body)));
          if (!step) throw new Error("one model call too many");
          if (step instanceof Error) throw step;
          return { id: "m", type: "message", role: "assistant", model: body.model, content: step, stop_reason: "tool_use", stop_sequence: null, usage: USAGE } as any;
        },
      },
    };
  }
  const run = async (body: any, steps: Array<Error | any[]>, env: any = ENV) => {
    const anthropic = scripted(steps);
    const lines: string[] = [];
    const res = await handle(post(body), env, { anthropic, openalex: fakeOpenAlex(), guide: "G", route: DATA }, (l) => lines.push(l));
    return { res, body: (await res.json()) as any, line: JSON.parse(lines[0]), requests: anthropic.requests, retries: anthropic.retries, models: anthropic.requests.map((r) => r.model) };
  };

  it("answers a follow-up on the first questions' model when the follow-up model is rate-limited", async () => {
    const r = await run(FOLLOW_UP, [apiError(429, "rate_limit_error"), [SUBMIT]]);
    expect(r.res.status).toBe(200);
    expect(r.models).toEqual([HAIKU, OPUS]);
    expect(r.requests[1].output_config.effort).toBe("xhigh");
    expect(r.requests[1].messages).toEqual(r.requests[0].messages);
    expect(r.retries).toEqual([0, undefined]);   // no waiting on the refused model; the last resort keeps the SDK's retries
    expect(r.body.meta).toMatchObject({ model: OPUS, effort: "xhigh", fell_back_from: HAIKU, turns: 1 });
    expect(r.line).toMatchObject({ status: 200, model: OPUS, effort: "xhigh", fell_back_from: HAIKU });
  });

  it("switches on a later turn, stays switched, and prices each model's turns at its own price", async () => {
    const look = tool("f", "find_entity", { type: "institutions", name: "Kansas" });
    const r = await run(FOLLOW_UP, [[look], apiError(529, "overloaded_error"), [look], [SUBMIT]]);
    expect(r.models).toEqual([HAIKU, HAIKU, OPUS, OPUS]);
    expect(r.body.meta).toMatchObject({ model: OPUS, fell_back_from: HAIKU, turns: 3 });
    const haiku = (1000 * 0.1 + 200 * 0.5 + 9000 * 0.01) / 1e6, opus = (1000 * 4 + 200 * 20 + 9000 * 0.2) / 1e6;
    expect(r.body.meta.cost.credits).toBe(Math.ceil((haiku + 2 * opus) * 10000));
  });

  it("answers a first question on the follow-up model when the first questions' model is overloaded or unreachable", async () => {
    for (const e of [apiError(529, "overloaded_error"), apiError(undefined, "timed out")]) {
      const r = await run({ text: "coffee and health" }, [e, [SUBMIT]]);
      expect(r.models).toEqual([OPUS, HAIKU]);
      expect(r.body.meta).toMatchObject({ model: HAIKU, effort: "high", fell_back_from: OPUS });
    }
  });

  it("makes no second call for a region refusal or a bad request", async () => {
    const refused = await run(FOLLOW_UP, [apiError(403, "forbidden")]);
    expect(refused.models).toEqual([HAIKU]);
    expect(refused.body).toMatchObject({ route: "unavailable", note: REFUSED_HERE_NOTE });
    const bad = await run(FOLLOW_UP, [apiError(400, "invalid_request_error")]);
    expect(bad.models).toEqual([HAIKU]);
    expect(bad.res.status).toBe(502);
    expect(bad.body.meta).not.toHaveProperty("fell_back_from");
    expect(bad.line.fell_back_from).toBeNull();
  });

  it("fails as before when both models fail, or when there is no other model", async () => {
    const both = await run(FOLLOW_UP, [apiError(429, "rate_limit_error"), apiError(529, "overloaded_error")]);
    expect(both.models).toEqual([HAIKU, OPUS]);
    expect(both.res.status).toBe(502);
    expect(both.body.error).toBe("The model call failed: 529 overloaded_error");
    const alone = await run(FOLLOW_UP, [apiError(429, "rate_limit_error")], { OPENALEX_API_BASE: BASE });
    expect(alone.models).toEqual([OPUS]);
    expect(alone.body.error).toBe("The model call failed: 429 rate_limit_error");
  });

  it("switches only once per question", async () => {
    const look = tool("f", "find_entity", { type: "institutions", name: "Kansas" });
    const r = await run(FOLLOW_UP, [apiError(429, "rate_limit_error"), [look], apiError(429, "rate_limit_error")]);
    expect(r.models).toEqual([HAIKU, OPUS, OPUS]);
    expect(r.res.status).toBe(502);
  });

  it("stays switched when the question starts over after a failed help desk", async () => {
    const models: string[] = [];
    let onOpus!: () => void;
    const switched = new Promise<void>((r) => { onOpus = r; });
    const anthropic = { messages: { async create(body: any, opts: any) {
      if (body.tools.some((t: any) => t.name === "read_help_page")) throw apiError(500, "api_error");
      models.push(body.model);
      if (models.length === 1) throw apiError(429, "rate_limit_error");
      if (models.length === 2) {   // thinking until the router's help-desk route stops it
        onOpus();
        return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return { id: "m", type: "message", role: "assistant", model: body.model, content: [SUBMIT], stop_reason: "tool_use", stop_sequence: null, usage: USAGE } as any;
    } } } as any;
    const fetchImpl = (async () => new Response("# OpenAlex Help")) as unknown as typeof fetch;
    const res = await handle(post(FOLLOW_UP), ENV, { anthropic, openalex: fakeOpenAlex(), guide: "G", fetchImpl,
      route: async () => { await switched; return { route: "help_desk", costUsd: 0 }; } });
    expect(res.status).toBe(200);
    expect(models).toEqual([HAIKU, OPUS, OPUS]);
    expect(((await res.json()) as any).meta).toMatchObject({ model: OPUS, fell_back_from: HAIKU });
  });
});

describe("help desk's last turn (#1660)", () => {
  it("asks for the answer in words, never with a forced tool_choice, which Opus 5.5 refuses", async () => {
    const read = [tool("p", "read_help_page", { url: "https://help.openalex.org/a/" })];
    const anthropic = fakeAnthropic([read, read, read, [tool("a", "answer", { text: "Do this.", link: "https://help.openalex.org/a/" })]]);
    const fetchImpl = (async () => new Response("# Page")) as unknown as typeof fetch;
    expect(await helpDesk(anthropic, "how do I export?", fetchImpl)).toMatchObject({ text: "Do this.", turns: 4 });
    expect(anthropic.requests.map((r) => r.tool_choice.type)).toEqual(["auto", "auto", "auto", "auto"]);
    expect(anthropic.requests.map((r) => JSON.stringify(r.messages).includes("Last turn: call answer now"))).toEqual([false, false, false, true]);
    expect(anthropic.requests[3].messages.at(-1).content.map((b: any) => b.type)).toEqual(["tool_result", "text"]);
  });
});

describe("confidence", () => {
  const ans = { oql: "q", sort: null, note: "", preview: { ok: true, count: 1 } };
  it("is null without a key or when Jev fails", async () => {
    expect((await confidence(undefined, "q", ans)).p).toBeNull();
    const failing = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    expect((await confidence("t", "q", ans, failing)).p).toBeNull();
    const throwing = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect((await confidence("t", "q", ans, throwing)).p).toBeNull();
  });
});

describe("my works (#1494)", () => {
  const ask = (text: string, history: string[] = []) => ({ text, history: history.map((t) => ({ text: t, oql: null })) });
  it("knows a question about the asker's own works, in this turn or an earlier one", () => {
    for (const t of ["Can you list all my publications?", "How many citations do my papers have?", "what have I published since 2020",
      "who cited me", "Quais são os meus artigos?", "mes publications"]) expect(asksAboutOwnWorks(ask(t))).toBe(true);
    for (const t of ["What is my institution's open access output?", "For my research I need journal titles", "How do I find kelp papers?"]) {
      expect(asksAboutOwnWorks(ask(t))).toBe(false);
    }
    expect(asksAboutOwnWorks(ask("I'm logged in and my ORCID is there"))).toBe(true);
    expect(asksAboutOwnWorks(ask("I'm logged in", ["Can you list all my publications?"]))).toBe(true);
  });

  const USERS = "https://user.test";
  const users = (status: number, body: any) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const authors = { async get(path: string) { return { id: `https://openalex.org${path}`, display_name: "Ann Lee" }; } };
  it("finds the claimed profile on the caller's key, says none for an account without one, and unknown otherwise", async () => {
    expect(await claimedAuthor("k", USERS, authors, users(200, { author_id: "https://openalex.org/authors/a5000000001" })))
      .toEqual({ id: "A5000000001", name: "Ann Lee" });
    expect(await claimedAuthor("k", USERS, authors, users(200, { author_id: null }))).toBeNull();
    expect(await claimedAuthor("k", USERS, authors, users(401, { error: true }))).toBeUndefined();
    expect(await claimedAuthor("k", undefined, authors, users(200, { author_id: "A1" }))).toBeUndefined();
    const down = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect(await claimedAuthor("k", USERS, authors, down)).toBeUndefined();
    const slow = { async get() { return new Promise(() => {}); } };   // never answers: the lookup gives up, the agent goes on
    expect(await claimedAuthor("k", USERS, slow, users(200, { author_id: "A1" }))).toBeUndefined();
  }, 5000);

  it("tells the agent who is asking only when they ask about their own works, and logs that it did", async () => {
    const lines: string[] = [];
    const seenUrls: string[] = [];
    const fetchImpl = (async (u: any) => {
      seenUrls.push(String(u));
      return String(u).includes("/users/me") ? new Response(JSON.stringify({ author_id: "https://openalex.org/authors/A5000000001" }))
        : new Response(JSON.stringify({ answers: { answers: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 600 } }));
    }) as unknown as typeof fetch;
    const openalex = { ...fakeOpenAlex(), async get() { return { display_name: "Ann Lee" }; } };
    const mine = fakeAnthropic([[tool("s", "submit", { oql: "get [Ann Lee](A5000000001)'s works", sort: "", note: "" })]]);
    const res = await handle(post({ text: "Can you list all my publications?" }), { OPENALEX_API_BASE: BASE, USERS_API_BASE: USERS, TYPESAFE_API_KEY: "t" },
      { anthropic: mine, openalex, fetchImpl, guide: "G", route: DATA }, (l) => lines.push(l));
    expect(res.status).toBe(200);
    expect(textOf(mine.requests[0].messages[0].content)).toContain("[Ann Lee](A5000000001)");
    expect(mine.requests[0].system[0].text).not.toContain("A5000000001");   // the cached system prompt stays the same for all
    expect(JSON.parse(lines[0])).toMatchObject({ v: 5, me: "profile" });

    const other = fakeAnthropic([[SUBMIT]]);
    seenUrls.length = 0;
    await handle(post({ text: "open access articles about coffee and health" }), { OPENALEX_API_BASE: BASE, USERS_API_BASE: USERS, TYPESAFE_API_KEY: "t" },
      { anthropic: other, openalex, fetchImpl, guide: "G", route: DATA }, (l) => lines.push(l));
    expect(seenUrls.some((u) => u.includes("/users/me"))).toBe(false);
    expect(textOf(other.requests[0].messages[0].content)).not.toContain("author profile");
    expect(JSON.parse(lines[1]).me).toBeNull();
  });

  it("answers a question back as a free reply the page shows, not an error", async () => {
    const lines: string[] = [];
    const anthropic = fakeAnthropic([[{ type: "text", text: "Whose works? Tell me your name or ORCID." }]]);
    const res = await handle(post({ text: "list all my publications" }), { OPENALEX_API_BASE: BASE },
      { anthropic, openalex: fakeOpenAlex(), guide: "G", route: DATA }, (l) => lines.push(l));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Credits-Cost")).toBe("0");
    expect(await res.json()).toMatchObject({ route: "ask", oql: null, note: "Whose works? Tell me your name or ORCID." });
    expect(JSON.parse(lines[0])).toMatchObject({ status: 200, route: "ask", credits: 0, error: null });
  });
});
