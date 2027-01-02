import { describe, it, expect } from "vitest";
import { runChat, runOql, findEntity, systemPrompt, costUsd, meContext, BARE_LIST_MESSAGE, MAX_TURNS, type ChatEvent, type OpenAlexLike } from "../src/chat";
import { oqlIsBareList } from "../src/oql";

/** A request message's text, whether sent as a string or as blocks (the newest carries a cache mark). */
const textOf = (c: any): string => (typeof c === "string" ? c : c.map((b: any) => b.text ?? "").join("\n"));


// A fake OpenAlex: /query check refuses anything containing "bogus"; runs return a fixed grouped or summary answer.
function fakeOpenAlex(): OpenAlexLike & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async get(path: string, params: any = {}) {
      calls.push(`GET ${path} ${params.search ?? ""}`);
      return { results: [{ id: "https://openalex.org/I146416000", display_name: "University of Kansas", works_count: 120000, country_code: "US" }] };
    },
    async checkOql(oql: string) {
      calls.push(`CHECK ${oql}`);
      if (oql.includes("bogus")) return { oql, validation: { valid: false, errors: [{ message: 'unknown field "bogus"' }] } };
      return { oql: oql.replace("year >= 2020", "published since 2020"), validation: { valid: true, errors: [] } };
    },
    async post(body: any) {
      calls.push(`POST ${body.oql} ${body.sort ?? ""}`);
      if (body.oql.includes("summarize using count") && !body.oql.includes("group")) {
        return { meta: { count: 48213 }, summary: { all: { key: "all", count: 48213 } }, group_by: [], results: [] };
      }
      return {
        meta: { count: 1309, groups_count: 2, measures: [{ key: "count" }] },
        summary: { all: { key: "all", count: 1309 } },
        group_by: [{ key: "https://openalex.org/countries/US", key_display_name: "United States", count: 900 }, { key: "x", key_display_name: "Kenya", count: 409 }],
        results: [],
      };
    },
  };
}

// A fake Anthropic that plays back scripted assistant turns and records each request.
function fakeAnthropic(turns: any[][]) {
  const requests: any[] = [];
  let i = 0;
  return {
    requests,
    messages: {
      async create(body: any) {
        requests.push(JSON.parse(JSON.stringify(body)));
        const content = turns[Math.min(i, turns.length - 1)];
        i++;
        return { id: `msg_${i}`, type: "message", role: "assistant", model: body.model, content, stop_reason: "tool_use", stop_sequence: null,
                 usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 } } as any;
      },
    },
  };
}

const tool = (id: string, name: string, input: any) => ({ type: "tool_use", id, name, input });
const thinking = { type: "thinking", thinking: "", signature: "sig-abc" };

describe("runOql", () => {
  it("returns a refusal as data", async () => {
    const p = await runOql(fakeOpenAlex(), "get works where bogus is 1");
    expect(p.ok).toBe(false);
    expect(JSON.stringify(p.errors)).toContain("bogus");
  });
  it("previews a grouped answer from the canonical form", async () => {
    const oa = fakeOpenAlex();
    const p = await runOql(oa, "get works where year >= 2020; then, group those works by country", "count:desc");
    expect(p.ok).toBe(true);
    expect(p.canonical).toContain("published since 2020");
    expect(p.top_groups?.map((g) => g.key_display_name)).toEqual(["United States", "Kenya"]);
    expect(p.top_groups?.[0]).not.toHaveProperty("key");
    expect(oa.calls.at(-1)).toContain("count:desc");
  });
  it("sends no sort beside a sample, which comes back in random order (oxjob #2444)", async () => {
    const oa = fakeOpenAlex();
    await runOql(oa, "get works where year >= 2020; then, sample 50 of those works", "cited_by_count:desc");
    expect(oa.calls.at(-1)).toBe("POST get works where published since 2020; then, sample 50 of those works ");
  });
  it("reads a no-split calculation from summary.all", async () => {
    const p = await runOql(fakeOpenAlex(), "get works where institution is (I146416000); then, summarize using count");
    expect(p.summary_all?.count).toBe(48213);
    expect(p.top_rows).toBeUndefined();
  });
  it("runs and returns the new sentence (it keeps the order), with the older form kept for the word check", async () => {
    const oa = fakeOpenAlex();
    const sentence = "get [University of Kansas](I146416000)'s works about kelp, most cited first";
    oa.checkOql = async (oql: string) => ({ oql: "get works where institution is (I146416000) and title-abstract-keywords has (kelp)", x_new_oql: sentence, validation: { valid: true } });
    const p = await runOql(oa, "get [University of Kansas](I146416000)'s works about kelp, most cited first");
    expect(p.canonical).toBe(sentence);
    expect(p.pipeline).toContain("title-abstract-keywords has (kelp)");
    expect(oa.calls.at(-1)).toContain("most cited first");
  });
  it("reports a canonical form that fails to run, without retrying another form", async () => {
    const oa = fakeOpenAlex();
    oa.checkOql = async () => ({ oql: "get works where x", x_new_oql: "broken render", validation: { valid: true } });
    const post = oa.post;
    oa.post = async (body: any) => { if (body.oql === "broken render") throw new Error("400"); return post(body); };
    const p = await runOql(oa, "get works about x");
    expect(p.ok).toBe(false);
    expect(p.canonical).toBe("broken render");
  });
});

describe("runChat reuse", () => {
  it("doesn't run a query again when the model submits what it just tried", async () => {
    const q = "get works where year >= 2020; then, group those works by country";
    const anthropic = fakeAnthropic([[tool("r", "run_oql", { oql: q })], [tool("s", "submit", { oql: q, note: "n" })]]);
    const oa = fakeOpenAlex();
    let answered = false;
    await runChat({ anthropic, openalex: oa }, { messages: [{ role: "user", content: "works since 2020 by country" }] }, (e) => { if (e.type === "answer") answered = true; });
    expect(answered).toBe(true);
    expect(oa.calls.filter((c: string) => c.startsWith("POST")).length).toBe(1);
  });
});

describe("runChat speed", () => {
  it("runs a turn's lookups together and keeps their results in order", async () => {
    const anthropic = fakeAnthropic([[tool("a", "find_entity", { type: "institutions", name: "Kansas" }), tool("b", "find_entity", { type: "institutions", name: "Oxford" })],
      [tool("s", "submit", { oql: "get works where year >= 2020; then, group those works by country", note: "n" })]]);
    const oa: any = fakeOpenAlex();
    let open = 0, most = 0;
    const get = oa.get;
    oa.get = async (...args: any[]) => { open++; most = Math.max(most, open); await new Promise((r) => setTimeout(r, 5)); open--; return get(...args); };
    await runChat({ anthropic, openalex: oa }, { messages: [{ role: "user", content: "Kansas and Oxford" }] }, () => {});
    expect(most).toBe(2);
    const results = anthropic.requests[1].messages[2].content;
    expect(results.map((r: any) => r.tool_use_id)).toEqual(["a", "b"]);
  });
  it("marks the newest block for caching on the request only", async () => {
    const anthropic = fakeAnthropic([[tool("s", "submit", { oql: "get works where year >= 2020; then, group those works by country", note: "n" })]]);
    let stored: any[] = [];
    await runChat({ anthropic, openalex: fakeOpenAlex() }, { messages: [{ role: "user", content: "kelp by country" }] }, (e) => { if (e.type === "done") stored = e.messages; });
    expect(anthropic.requests[0].messages[0].content.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(JSON.stringify(stored)).not.toContain("cache_control");
  });
});

describe("history", () => {
  it("puts earlier turns before the question and the page's query after it", async () => {
    const anthropic = fakeAnthropic([[tool("t1", "submit", { oql: "get works where year >= 2020; then, group those works by country", note: "n" })]]);
    await runChat({ anthropic, openalex: fakeOpenAlex() }, {
      messages: [{ role: "user", content: "only open access" }],
      currentQuery: "rank countries by count of works about kelp",
      history: [{ text: "which countries publish most on kelp?", oql: "rank countries by count of works about kelp" }],
    }, () => {});
    const sent = textOf(anthropic.requests[0].messages[0].content);
    expect(sent.indexOf("which countries publish most on kelp?")).toBeLessThan(sent.indexOf("only open access"));
    expect(sent.indexOf("only open access")).toBeLessThan(sent.indexOf("currently shows this query"));
  });
  it("runs on the model it is given, priced as that model", async () => {
    const anthropic = fakeAnthropic([[tool("t1", "submit", { oql: "get works where year >= 2020; then, group those works by country", note: "n" })]]);
    let cost = -1;
    await runChat({ anthropic, openalex: fakeOpenAlex(), model: "claude-sonnet-5-5" }, { messages: [{ role: "user", content: "kelp by country" }] },
      (e) => { if (e.type === "done") cost = e.cost_usd; });
    expect(anthropic.requests[0].model).toBe("claude-sonnet-5-5");
    expect(cost).toBeGreaterThanOrEqual(0);
  });
  it("runs at the effort it is given", async () => {
    const anthropic = fakeAnthropic([[tool("t1", "submit", { oql: "get works where year >= 2020; then, group those works by country", note: "n" })]]);
    await runChat({ anthropic, openalex: fakeOpenAlex(), effort: "high" }, { messages: [{ role: "user", content: "kelp by country" }] }, () => {});
    expect(anthropic.requests[0].output_config.effort).toBe("high");
  });
});

describe("fallback (#1660)", () => {
  const fallback = { model: "claude-opus-5-5", effort: "xhigh" };
  const failing = (fail: (n: number) => void) => {
    const requests: any[] = [];
    return { requests, messages: { async create(body: any): Promise<any> {
      requests.push(JSON.parse(JSON.stringify(body)));
      fail(requests.length);
      return { content: [tool("f", "find_entity", { type: "institutions", name: "Kansas" })], usage: {} };
    } } };
  };
  it("makes no second call once the run is stopped", async () => {
    const stop = new AbortController();
    const anthropic = failing(() => { stop.abort(); throw new Error("Request was aborted."); });
    const out = await runChat({ anthropic, openalex: fakeOpenAlex(), model: "claude-haiku-5-5", fallback, signal: stop.signal },
      { messages: [{ role: "user", content: "kelp" }] }, () => {});
    expect(anthropic.requests).toHaveLength(1);
    expect(out).toMatchObject({ model: "claude-haiku-5-5", fell_back_from: undefined });
  });
  it("sends the last turn's nudge once when that turn is tried again", async () => {
    const anthropic = failing((n) => { if (n === MAX_TURNS) throw Object.assign(new Error("429"), { status: 429 }); });
    await runChat({ anthropic, openalex: fakeOpenAlex(), model: "claude-haiku-5-5", fallback }, { messages: [{ role: "user", content: "kelp" }] }, () => {});
    expect(anthropic.requests).toHaveLength(MAX_TURNS + 1);
    expect(JSON.stringify(anthropic.requests.at(-1).messages).split("Last turn: call submit now.")).toHaveLength(2);
  });
});

describe("findEntity", () => {
  it("returns short ids and names", async () => {
    const out = JSON.parse(await findEntity(fakeOpenAlex(), "institutions", "Kansas"));
    expect(out[0]).toEqual({ id: "I146416000", name: "University of Kansas", works: 120000, country: "US" });
  });
  it("refuses a type outside the enum before any request (#1762)", async () => {
    const oa = fakeOpenAlex();
    for (const type of ["query/text/count works about kelp", "authors/../query/text/q2", "works", "", "authors?x=1"]) {
      expect(JSON.parse(await findEntity(oa, type, "Kansas")).error).toMatch(/^type must be one of/);
    }
    expect(oa.calls).toEqual([]);
  });
  it("refuses it inside a run too: the model gets the error, the API gets nothing", async () => {
    const anthropic = fakeAnthropic([
      [tool("t1", "find_entity", { type: "query/text/x", name: "y" })],
      [tool("t2", "submit", { oql: "get works where year >= 2020; then, group those works by country", sort: "", note: "ok" })],
    ]);
    const oa = fakeOpenAlex();
    await runChat({ anthropic, openalex: oa, guide: "G" }, { messages: [{ role: "user", content: "q" }] }, () => {});
    expect(oa.calls.filter((c) => c.startsWith("GET"))).toEqual([]);
    expect(JSON.parse(anthropic.requests[1].messages.at(-1).content[0].content).error).toMatch(/^type must be one of/);
  });
});

describe("runChat", () => {
  it("looks up, checks, submits, and returns a conversation that can be sent back", async () => {
    const anthropic = fakeAnthropic([
      [thinking, tool("t1", "find_entity", { type: "institutions", name: "Kansas" })],
      [tool("t2", "run_oql", { oql: "get works where institution is [University of Kansas](I146416000); then, group those works by country" })],
      [tool("t3", "submit", { oql: "get works where institution is [University of Kansas](I146416000); then, group those works by country", sort: "count:desc", note: "All years." })],
    ]);
    const events: ChatEvent[] = [];
    const out = await runChat({ anthropic, openalex: fakeOpenAlex(), guide: "GUIDE" },
      { messages: [{ role: "user", content: "Where do KU's coauthors come from?" }] }, (e) => { events.push(e); });
    expect(out.answered).toBe(true);
    expect(events.map((e) => e.type)).toEqual(["step", "step", "answer", "done"]);
    const answer = events.find((e) => e.type === "answer") as any;
    expect(answer.sort).toBe("count:desc");
    expect(answer.preview.count).toBe(1309);
    const done = events.at(-1) as any;
    // user, then (assistant, user tool_result) per turn; the thinking block is kept untouched
    expect(done.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant", "user"]);
    expect(done.messages[1].content[0]).toEqual(thinking);
    expect(done.turns).toBe(3);
    expect(done.cost_usd).toBeCloseTo(3 * costUsd({ input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 }), 10);
    // model settings and a cached system prompt carrying the guide
    expect(anthropic.requests[0].model).toBe("claude-opus-5-5");
    expect(anthropic.requests[0].output_config).toEqual({ effort: "xhigh" });
    expect(anthropic.requests[0].system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(anthropic.requests[0].system[0].text).toContain("GUIDE");
  });

  it("hands a failing submit back to the model instead of setting the page", async () => {
    const anthropic = fakeAnthropic([
      [tool("t1", "submit", { oql: "get works where bogus is 1", sort: "", note: "" })],
      [tool("t2", "submit", { oql: "get works where year >= 2020; then, group those works by country", sort: "", note: "ok" })],
    ]);
    const events: ChatEvent[] = [];
    await runChat({ anthropic, openalex: fakeOpenAlex(), guide: "G" }, { messages: [{ role: "user", content: "q" }] }, (e) => { events.push(e); });
    expect(events.filter((e) => e.type === "answer")).toHaveLength(1);
    const secondRequest = anthropic.requests[1];
    const toolResult = secondRequest.messages.at(-1).content[0];
    expect(toolResult.is_error).toBe(true);
    expect(toolResult.content).toContain("Not submitted");
  });

  it("refuses a submit with search words the person never typed, then takes their own words", async () => {
    const anthropic = fakeAnthropic([
      [tool("r", "run_oql", { oql: "get works where title-abstract-keywords has (kelp OR seaweed)" })],
      [tool("s1", "submit", { oql: "get works where title-abstract-keywords has (kelp OR seaweed)", sort: "", note: "" })],
      [tool("s2", "submit", { oql: "get works where title-abstract-keywords has (kelp)", sort: "", note: "ok" })],
    ]);
    const events: ChatEvent[] = [];
    await runChat({ anthropic, openalex: fakeOpenAlex(), guide: "G" }, { messages: [{ role: "user", content: "papers on kelp" }] }, (e) => { events.push(e); });
    const trial = JSON.parse(anthropic.requests[1].messages.at(-1).content[0].content);
    expect(trial.new_search_words).toEqual(["seaweed"]);
    const refused = anthropic.requests[2].messages.at(-1).content[0];
    expect(refused.is_error).toBe(true);
    expect(refused.content).toContain('new search words ["seaweed"]');
    const answer: any = events.find((e) => e.type === "answer");
    expect(answer.oql).toBe("get works where title-abstract-keywords has (kelp)");
    expect(answer.new_words).toEqual([]);
    expect(events.find((e) => e.type === "done")).toMatchObject({ word_retries: 1 });
  });

  it("takes new search words on the last turn rather than no answer, and says which", async () => {
    const anthropic = fakeAnthropic([[tool("s", "submit", { oql: "get works where title-abstract-keywords has (kelp OR seaweed)", sort: "", note: "" })]]);
    const events: ChatEvent[] = [];
    const out = await runChat({ anthropic, openalex: fakeOpenAlex(), guide: "G" }, { messages: [{ role: "user", content: "papers on kelp" }] }, (e) => { events.push(e); });
    expect(out.answered).toBe(true);
    expect(anthropic.requests).toHaveLength(MAX_TURNS);
    expect(events.find((e) => e.type === "answer")).toMatchObject({ new_words: ["seaweed"] });
  });

  it("adds the page's current query to the newest user turn only", async () => {
    const anthropic = fakeAnthropic([[tool("t1", "submit", { oql: "get works where year >= 2020; then, group those works by country", sort: "", note: "" })]]);
    const history: any[] = [
      { role: "user", content: "works on kelp" },
      { role: "assistant", content: [{ type: "text", text: "earlier" }] },
      { role: "user", content: "only open access" },
    ];
    await runChat({ anthropic, openalex: fakeOpenAlex(), guide: "G" }, { messages: history, currentQuery: "get works where title-abstract-keywords has kelp" }, () => {});
    const sent = anthropic.requests[0].messages;
    expect(sent[0].content).toBe("works on kelp");
    expect(textOf(sent[2].content)).toContain("The results page currently shows this query: get works where title-abstract-keywords has kelp");
    expect(history[2].content).toBe("only open access"); // the caller's array is not mutated
  });

  it("stops after MAX_TURNS with an error and a valid conversation, nudging on the last turn", async () => {
    const anthropic = fakeAnthropic([[tool("t", "find_entity", { type: "authors", name: "x" })]]);
    const events: ChatEvent[] = [];
    const out = await runChat({ anthropic, openalex: fakeOpenAlex(), guide: "G" }, { messages: [{ role: "user", content: "q" }] }, (e) => { events.push(e); });
    expect(out.answered).toBe(false);
    expect(anthropic.requests).toHaveLength(MAX_TURNS);
    const lastSent = anthropic.requests.at(-1).messages.at(-1).content;
    expect(JSON.stringify(lastSent)).toContain("Last turn: call submit now.");
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("refuses a conversation that doesn't end with the person's turn", async () => {
    const events: ChatEvent[] = [];
    await runChat({ anthropic: fakeAnthropic([]), openalex: fakeOpenAlex() }, { messages: [{ role: "assistant", content: "hi" }] }, (e) => { events.push(e); });
    expect(events[0].type).toBe("error");
  });
});

describe("systemPrompt", () => {
  it("names the person's institution when the page knows it", () => {
    expect(systemPrompt({ id: "I146416000", name: "University of Kansas" }, "G")).toContain("University of Kansas (I146416000)");
    expect(systemPrompt(null, "G")).toContain("say in the note which institution the query assumes");
  });
  it("writes this year into the guide's open year ranges (oxjob #3093)", () => {
    const p = systemPrompt(null, "by year from 2004–{YEAR}", 2026);
    expect(p).toContain("by year from 2004–2026");
    expect(p).not.toContain("{YEAR}");
    expect(p).toContain("by year from 2018–2026");
  });
  it("the bundled guide's examples carry the year placeholder and the papers rule (oxjob #3093)", () => {
    const p = systemPrompt(null, undefined, 2026);
    expect(p).not.toContain("{YEAR}");
    expect(p).toContain("where it's a traditional scholarly work by year from 2004–2026");
  });
  it("a follow-up's prompt has no papers rule; a fresh question's keeps it (oxjob #3093)", () => {
    const fresh = systemPrompt(null, undefined, 2026);
    const follow = systemPrompt(null, undefined, 2026, true);
    expect(fresh).toContain("- Papers, publications, output and research mean");
    expect(follow).not.toContain("Papers, publications, output and research mean");
    expect(follow).not.toContain("where it's a traditional scholarly work");
    expect(follow).not.toContain("beyond the papers rule");
    expect(follow).toContain("papers, publications, output and research are `works`, which counts every type, datasets too.");
    expect(follow).toContain("get the count of [University of Florida](I33213144)'s works by year from 2004–2026");
    expect(follow).toContain("- Green open access, as an open access status");
  });
});

describe("nothing to look for (#1494)", () => {
  it("knows a bare list from a real question", () => {
    expect(oqlIsBareList("get works")).toBe(true);
    expect(oqlIsBareList(" GET journals ")).toBe(true);
    expect(oqlIsBareList("get sdgs")).toBe(false);   // a small set someone may want listed
    expect(oqlIsBareList("get works, most cited first")).toBe(false);
    expect(oqlIsBareList("get the count of works")).toBe(false);
    expect(oqlIsBareList("get works about kelp")).toBe(false);
  });
  it("takes a bare list with an order (the most cited works ever)", async () => {
    const anthropic = fakeAnthropic([[tool("s", "submit", { oql: "get works", sort: "cited_by_count:desc", note: "" })]]);
    const events: ChatEvent[] = [];
    const out = await runChat({ anthropic, openalex: fakeOpenAlex() }, { messages: [{ role: "user", content: "most cited ever" }] }, (e) => { events.push(e); });
    expect(out.answered).toBe(true);
  });
  it("refuses a bare list and takes the model's question to the person instead", async () => {
    const anthropic = fakeAnthropic([
      [tool("s1", "submit", { oql: "get works", sort: "", note: "" })],
      [{ type: "text", text: "Whose works? Tell me your name or ORCID." }],
    ]);
    const events: ChatEvent[] = [];
    const out = await runChat({ anthropic, openalex: fakeOpenAlex() }, { messages: [{ role: "user", content: "list all my publications" }] }, (e) => { events.push(e); });
    expect(out.answered).toBe(false);
    expect(anthropic.requests[1].messages.at(-1).content[0]).toMatchObject({ is_error: true });
    expect(events.find((e) => e.type === "ask")).toEqual({ type: "ask", question: "Whose works? Tell me your name or ORCID." });
  });
  it("says what's missing when the last turn is still a bare list", async () => {
    const anthropic = fakeAnthropic([[tool("s", "submit", { oql: "get works", sort: "", note: "" })]]);
    const events: ChatEvent[] = [];
    await runChat({ anthropic, openalex: fakeOpenAlex() }, { messages: [{ role: "user", content: "list all my publications" }] }, (e) => { events.push(e); });
    expect(events.filter((e) => e.type === "answer")).toHaveLength(0);
    expect(events.find((e) => e.type === "ask")).toEqual({ type: "ask", question: BARE_LIST_MESSAGE });
    const done = events.at(-1) as any;   // every tool_use still has its result
    expect(done.messages.at(-1).content[0].type).toBe("tool_result");
  });
  it("keeps the generic message when a stop without a query says too much", async () => {
    const anthropic = fakeAnthropic([[{ type: "text", text: "x".repeat(301) }]]);
    const events: ChatEvent[] = [];
    await runChat({ anthropic, openalex: fakeOpenAlex() }, { messages: [{ role: "user", content: "q" }] }, (e) => { events.push(e); });
    expect((events.find((e) => e.type === "error") as any).message).toBe("The assistant stopped without a query.");
  });
  it("puts the person's own profile, or its absence, before the question only when known", async () => {
    expect(meContext(undefined)).toBe("");
    expect(meContext(null)).toContain("no claimed OpenAlex author profile");
    const anthropic = fakeAnthropic([[tool("s", "submit", { oql: "get [Ann Lee](A1)'s works", sort: "", note: "" })]]);
    await runChat({ anthropic, openalex: fakeOpenAlex() }, { messages: [{ role: "user", content: "my papers" }], me: { id: "A1", name: "Ann Lee" } }, () => {});
    const sent = textOf(anthropic.requests[0].messages[0].content);
    expect(sent.indexOf("[Ann Lee](A1)")).toBeLessThan(sent.indexOf("my papers"));
  });
});
