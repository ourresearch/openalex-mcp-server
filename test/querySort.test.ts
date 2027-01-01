import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSort, isSortRequest, MAX_SORT_CHARS, SORT_PROMPT, SORT_TIMEOUT_MS, sortCacheKey, surelySearch } from "../src/querySort";
import worker from "../src/queryWriter";

const URL_ = "https://api.openalex.org/query/sort";
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(URL_, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

const answer = (text: string, stop_reason = "end_turn") =>
  ({ content: [{ type: "text", text }], stop_reason, usage: { input_tokens: 400, output_tokens: 100 } }) as any;
function model(create: (body: any, options?: any) => Promise<any> = async () => answer('{"route":"ask"}')) {
  const fn = vi.fn(create);
  return { fn, anthropic: { messages: { create: fn } } };
}
function memoryCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: async (k: any) => store.get(k)?.clone(),
    put: async (k: any, r: Response) => { store.set(k, r); },
  };
}
async function sort(body: unknown, deps: any, headers?: Record<string, string>) {
  const lines: string[] = [];
  const res = await handleSort(post(body, headers), {}, { cache: null, ...deps }, (l) => lines.push(l));
  return { status: res.status, body: await res.json() as any, lines, log: lines.length ? JSON.parse(lines[0]) : null };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("the request", () => {
  it("empty, missing or unreadable text is a 400 with no model call", async () => {
    const { fn, anthropic } = model();
    for (const body of [{ text: "  \n " }, {}, { text: 7 }, "not json", "null"]) {
      expect((await sort(body, { anthropic })).status).toBe(400);
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it("only POST", async () => {
    expect((await handleSort(new Request(URL_), {})).status).toBe(405);
  });

  it("over 1,000 characters is a search with no model call; 1,000 after trimming still asks", async () => {
    const { fn, anthropic } = model();
    const over = await sort({ text: "x".repeat(MAX_SORT_CHARS + 1) }, { anthropic });
    expect(over.body).toEqual({ route: "search" });
    expect(over.log.source).toBe("rules");
    expect(fn).not.toHaveBeenCalled();
    await sort({ text: `  ${"x".repeat(MAX_SORT_CHARS)}  ` }, { anthropic });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("plainly a search: no model", () => {
  it.each([
    "W2741809807", "https://openalex.org/A5023888391", "10.1038/nature12373", "https://doi.org/10.1038/nature12373",
    "0000-0002-1825-0097", "PMID 12345678", "arXiv:1706.03762", "1476-4687",
    "get works where title has (kelp)", "get works where it's open access; then, group those works by year",
    "works where title-abstract-keywords has (kelp)", "get authors with at least 5 works where title has (kelp)",
    "kelp AND (climate OR warming)", '"coverage path planning"', '"kelp forest" survey', "TITLE-ABS-KEY(kelp AND climate)",
    "kelp[tiab] AND climate[mh]",
  ])("%s", async (text) => {
    const { fn, anthropic } = model();
    const r = await sort({ text }, { anthropic });
    expect(r.body).toEqual({ route: "search" });
    expect(r.log).toMatchObject({ source: "rules", cost: 0 });
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    "kelp forests", "papers about kelp since 2020", "get me papers on kelp", "get papers on kelp; also algae",
    "get the latest papers on kelp", "authors with 5 works", "how do I export results?", "what cites 10.1038/nature12373",
    "papers on kelp AND climate since 2020", "Kelp; a review", "hello",
  ])("the model reads: %s", (text) => { expect(surelySearch(text)).toBe(false); });
});

describe("the model call", () => {
  it.each(["search", "ask", "help"])("its route is the answer: %s", async (route) => {
    const { anthropic } = model(async () => answer(JSON.stringify({ route })));
    const r = await sort({ text: "kelp forests" }, { anthropic });
    expect(r).toMatchObject({ status: 200, body: { route }, log: { route, source: "model" } });
    expect(r.log.cost).toBeGreaterThan(0);
  });

  it("carries the tested prompt and the trimmed text, and nothing about the person", async () => {
    const { fn, anthropic } = model();
    await sort({ text: "  kelp since 2020 ", user: "user-secret" }, { anthropic },
      { Authorization: "Bearer KEYSECRET", "CF-Connecting-IP": "203.0.113.7", "X-OpenAlex-User-Id": "user-secret" });
    expect(fn.mock.calls[0][0]).toEqual({
      model: "claude-haiku-5-5", max_tokens: 2000, system: SORT_PROMPT,
      messages: [{ role: "user", content: "kelp since 2020" }],
      output_config: { effort: "high", format: { type: "json_schema", schema: {
        type: "object", properties: { route: { type: "string", enum: ["search", "ask", "help"] } }, required: ["route"], additionalProperties: false } } },
    });
    expect(Object.keys(fn.mock.calls[0][1])).toEqual(["signal"]);
  });

  it("what really goes to Anthropic names no person either, and a failed call is not retried", async () => {
    const sent: Request[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: any, init: any) => { sent.push(new Request(u, init)); return new Response("{}", { status: 500 }); }));
    const req = post({ text: "kelp since 2020" }, { Authorization: "Bearer KEYSECRET", "CF-Connecting-IP": "203.0.113.7", "X-OpenAlex-User-Id": "user-secret" });
    const res = await handleSort(req, { ANTHROPIC_API_KEY: "ours" }, { cache: null });
    expect(await res.json()).toEqual({ route: "search" });
    expect(sent).toHaveLength(1);
    const all = JSON.stringify([...sent[0].headers]) + await sent[0].text();
    expect(all).toContain("kelp since 2020");
    expect(all).not.toMatch(/KEYSECRET|203\.0\.113\.7|user-secret|metadata/);
  });
});

describe("never throws: any trouble is a search, and is not cached", () => {
  it.each<[string, () => Promise<any>]>([
    ["an error", async () => { throw new Error("overloaded"); }],
    ["a refusal", async () => answer("", "refusal")],
    ["a cut-off answer", async () => answer('{"route":"ask"}', "max_tokens")],
    ["bad JSON", async () => answer("ask")],
    ["an unknown route", async () => answer('{"route":"data"}')],
    ["JSON null", async () => answer("null")],
    ["an empty reply", async () => ({})],
  ])("%s", async (_name, create) => {
    const cache = memoryCache();
    const r = await sort({ text: "kelp since 2020" }, { ...model(create), cache });
    expect(r).toMatchObject({ status: 200, body: { route: "search" }, log: { route: "search", source: "fallback" } });
    expect(cache.store.size).toBe(0);
  });

  it("a model that hangs is aborted at 2 s", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const { anthropic } = model((_b, o) => { signal = o.signal; return new Promise(() => {}); });
    const cache = memoryCache();
    let done = false;
    const pending = sort({ text: "kelp since 2020" }, { anthropic, cache }).then((r) => { done = true; return r; });
    await vi.waitFor(() => expect(signal).toBeDefined());
    await vi.advanceTimersByTimeAsync(SORT_TIMEOUT_MS - 100);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect((await pending).body).toEqual({ route: "search" });
    expect(signal!.aborted).toBe(true);
    expect(cache.store.size).toBe(0);
  });

  it("no API key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
    expect((await sort({ text: "kelp since 2020" }, {})).body).toEqual({ route: "search" });
  });

  it("a broken cache or log costs nothing but the cache", async () => {
    const broken = { match: async () => { throw new Error("x"); }, put: () => { throw new Error("x"); } };
    const res = await handleSort(post({ text: "kelp since 2020" }), {}, { ...model(), cache: broken as any }, () => { throw new Error("x"); });
    expect(await res.json()).toEqual({ route: "ask" });
  });
});

describe("the cache", () => {
  it("answers the same text again, whatever its case and spacing, for 24 h", async () => {
    const { fn, anthropic } = model();
    const cache = memoryCache();
    await sort({ text: "Kelp  since 2020" }, { anthropic, cache });
    const again = await sort({ text: " kelp SINCE\n2020 " }, { anthropic, cache });
    expect(again).toMatchObject({ body: { route: "ask" }, log: { source: "cache", cost: 0 } });
    expect(fn).toHaveBeenCalledTimes(1);
    const [[key, stored]] = [...cache.store];
    expect(stored.headers.get("Cache-Control")).toBe("max-age=86400");
    expect(key).toMatch(/\/[0-9a-f]{64}$/);
    expect(key + await stored.text()).not.toMatch(/kelp/i);
  });

  it("another text has another key", async () => {
    expect(await sortCacheKey("kelp")).not.toBe(await sortCacheKey("kelps"));
  });

  it("the write outlives the answer through waitUntil", async () => {
    const waited: Promise<unknown>[] = [];
    const cache = memoryCache();
    await sort({ text: "kelp since 2020" }, { ...model(), cache, waitUntil: (p: Promise<unknown>) => waited.push(p) });
    await Promise.all(waited);
    expect(waited).toHaveLength(1);
    expect(cache.store.size).toBe(1);
  });
});

describe("the log", () => {
  it("is one line with five fields; the text is never logged, by any source", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const cache = memoryCache();
    const runs = [
      await sort({ text: "zebrafish since 2020" }, { ...model(), cache }),
      await sort({ text: "zebrafish since 2020" }, { ...model(), cache }),
      await sort({ text: '"zebrafish"' }, model()),
      await sort({ text: "zebrafish papers" }, model(async () => { throw new Error("bad: zebrafish papers"); })),
    ];
    expect(runs.map((r) => r.log.source)).toEqual(["model", "cache", "rules", "fallback"]);
    for (const r of runs) {
      expect(r.lines).toHaveLength(1);
      expect(Object.keys(r.log).sort()).toEqual(["cost", "event", "ms", "route", "source"]);
      expect(r.log.event).toBe("query_sort");
      expect(r.lines[0]).not.toContain("zebrafish");
    }
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});

describe("the Worker's entry", () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
  it("sends /query/sort here", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await worker.fetch(post({ text: "10.1038/nature12373" }), {} as any, ctx);
    expect(await res.json()).toEqual({ route: "search" });
  });

  it("leaves every other path to /query/text's handler", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const p of ["/query/text", "/query/text/sort", "/query/sorted", "/query/sort/kelp", "/query"]) {
      expect(isSortRequest(new Request(`https://api.openalex.org${p}`))).toBe(false);
    }
    const text = await worker.fetch(new Request("https://api.openalex.org/query/text/kelp"), {} as any, ctx);
    expect(text.status).toBe(401);   // asks for a key, as before
    expect((await worker.fetch(new Request("https://api.openalex.org/query/sorted"), {} as any, ctx)).status).toBe(404);
  });
});
