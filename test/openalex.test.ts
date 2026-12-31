import { describe, it, expect, vi, afterEach } from "vitest";
import { OpenAlexClient, OpenAlexError, budgetNote } from "../src/openalex";

const jsonResponse = (status: number, body: any, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

afterEach(() => vi.unstubAllGlobals());

describe("budgetNote", () => {
  it("is silent with plenty left", () => {
    expect(budgetNote({ remaining: 90_000, limit: 100_000 }, "your personal OpenAlex key")).toBeNull();
    expect(budgetNote({}, "x")).toBeNull();
  });
  it("warns under 20% or under 2,000 credits, naming the key", () => {
    const n = budgetNote({ remaining: 1500, limit: 10_000, resetSeconds: 7200 }, "your personal OpenAlex key")!;
    expect(n).toContain("1,500 of 10,000 credits");
    expect(n).toContain("$0.15");
    expect(n).toContain("your personal OpenAlex key");
    expect(n).toContain("2 hours");
    expect(budgetNote({ remaining: 150_000, limit: 1_000_000 }, "the Univ organization key")).toContain("the Univ organization key");
  });
});

describe("OpenAlexClient", () => {
  it("records budget headers and credits", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(200, { ok: 1 }, { "x-ratelimit-remaining": "900", "x-ratelimit-limit": "10000", "x-ratelimit-reset": "100", "x-ratelimit-credits-used": "3" })));
    const c = new OpenAlexClient({ apiKey: "k", keyLabel: "your personal OpenAlex key" });
    await c.get("/works");
    expect(c.creditsUsed).toBe(3);
    expect(c.lastBudget).toEqual({ remaining: 900, limit: 10000, resetSeconds: 100 });
    expect(c.budgetNote()).toContain("900 of 10,000");
  });

  it("fires onUnauthorized once on 401 and names the key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(401, { message: "bad key" })));
    const onUnauthorized = vi.fn();
    const c = new OpenAlexClient({ apiKey: "k", keyLabel: "the Univ organization key", onUnauthorized });
    await expect(c.get("/works")).rejects.toMatchObject({ status: 401 });
    await expect(c.get("/works")).rejects.toThrow(/rejected the Univ organization key/);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("never fires onUnauthorized on a 403: a plan refusal is not a dead key (#1762)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(403, { error: "Plan upgrade required", message: "Daily snapshot access is for daily-sync plans." })));
    const onUnauthorized = vi.fn();
    const c = new OpenAlexClient({ apiKey: "k", keyLabel: "your personal OpenAlex key", onUnauthorized });
    const err = await c.get("/snapshots/credentials").catch((e) => e);
    expect(err).toMatchObject({ status: 403 });
    expect(err.message).toContain("Daily snapshot access");
    expect(err.message).not.toMatch(/rotated|Reconnect/);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("explains a daily-budget 429 with the key label and the pricing link", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(429, { message: "budget" }, { "retry-after": "7200" })));
    const c = new OpenAlexClient({ apiKey: "k", keyLabel: "your personal OpenAlex key" });
    const err = await c.get("/works").catch((e) => e);
    expect(err).toBeInstanceOf(OpenAlexError);
    expect(err.message).toMatch(/^Your personal OpenAlex key has used up its daily OpenAlex budget\./);
    expect(err.message).toContain("2 hours");
    expect(err.message).toContain("https://openalex.org/pricing");
  });
});

describe("a per-second limit (oxjob #3401)", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const refusedTimes = (n: number, status = 429, reason: string | undefined = "broad_boolean_query", wait = "1") => {
    let sent = 0;
    const at: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => { at.push(Date.now()); return ++sent <= n ? jsonResponse(status, { message: "slow down", reason }, { "retry-after": wait }) : jsonResponse(200, { ok: true }); }));
    return at;
  };
  const run = async (n: number, opts = {}, status = 429, reason?: string, wait?: string) => {
    vi.useFakeTimers();
    const at = refusedTimes(n, status, reason, wait);
    const done = new OpenAlexClient({ apiKey: "k", ...opts }).get("/works").then(() => "ok", (e) => e.status);
    await vi.runAllTimersAsync();
    return { answer: await done, at };
  };

  it("tries once more by default, 1.2 s later", async () => {
    const { answer, at } = await run(1);
    expect([answer, at.length, at[1] - at[0]]).toEqual(["ok", 2, 1200]);
    expect(await run(2).then((r) => [r.answer, r.at.length])).toEqual([429, 2]);
  });
  it("with rateRetries, tries that often, each wait with a random part", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const { answer, at } = await run(4, { rateRetries: 4 });
    expect(answer).toBe("ok");
    expect(at.slice(1).map((t, i) => t - at[i])).toEqual([1250, 1500, 1750, 2000]);
    expect(await run(5, { rateRetries: 4 }).then((r) => [r.answer, r.at.length])).toEqual([429, 5]);
  });
  it("a get marked once is never sent again", async () => {
    const at = refusedTimes(1, 429, "requests_per_second");
    expect(await new OpenAlexClient({ apiKey: "k", rateRetries: 3 }).get("/publishers", {}, { once: true }).catch((e) => e.status)).toBe(429);
    expect(at.length).toBe(1);
  });
  it("still spreads the retries when told to wait 3 s, the longest it waits", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const { answer, at } = await run(2, { rateRetries: 3 }, 429, "requests_per_second", "3");
    expect([answer, ...at.slice(1).map((t, i) => t - at[i])]).toEqual(["ok", 3250, 3500]);
  });
  it("rateRetries changes nothing for a server error: one more try", async () => {
    expect(await run(2, { rateRetries: 4 }, 503).then((r) => [r.answer, r.at.length])).toEqual([503, 2]);
  });
  it.each(["requests_per_second", "semantic_search", "broad_boolean_query", "wide_or_filter"])("%s gets every try", async (reason) => {
    expect(await run(4, { rateRetries: 4 }, 429, reason).then((r) => [r.answer, r.at.length])).toEqual(["ok", 5]);
  });
  it("a new account's pace rations on purpose: one more try, whatever rateRetries says (oxjob #1686)", async () => {
    expect(await run(2, { rateRetries: 4 }, 429, "first_dollar").then((r) => [r.answer, r.at.length])).toEqual([429, 2]);
  });
});

describe("refusals that are not the daily budget (oxjob #1686)", () => {
  const LOAD = "Semantic search is under heavy load, so free and anonymous semantic searches are rationed while it recovers. Please retry in 34s. Nothing was charged. Paid plans are not rationed: https://openalex.org/pricing";
  const refusal = async (status: number, body: any, retryAfter: string, params: Record<string, string>) => {
    const fetched = vi.fn(async () => jsonResponse(status, body, { "retry-after": retryAfter }));
    vi.stubGlobal("fetch", fetched);
    const c = new OpenAlexClient({ apiKey: "k", keyLabel: "your personal OpenAlex key", rateRetries: 4 });
    const err = await c.get("/works", params).catch((e) => e);
    return { err, sent: fetched.mock.calls.length };
  };

  it.each([[429, "34"], [503, "60"]])("semantic search under heavy load (%i): what the API said, the keyword way on, no second try", async (status, wait) => {
    const { err, sent } = await refusal(status, { error: "x", message: LOAD, retryAfter: Number(wait) }, wait, { "search.semantic": "soil carbon" });
    expect(sent).toBe(1);
    expect(err).toMatchObject({ status, retryAfterSeconds: Number(wait), transient: false });
    expect(err.message).toContain(LOAD);
    expect(err.message).toContain("as a keyword search");
    expect(err.message).not.toContain("daily OpenAlex budget");
  });
  it("a new account's pace: the API's own message, no keyword hint", async () => {
    const { err, sent } = await refusal(429, { message: "New accounts spend their first $1 slowly: retry in 40 seconds.", reason: "first_dollar" }, "40", { search: "kelp" });
    expect(sent).toBe(1);
    expect(err.message).toBe("New accounts spend their first $1 slowly: retry in 40 seconds.");
  });
  it("daily_budget still says the budget is used up, however short the wait", async () => {
    const { err } = await refusal(429, { message: "Insufficient budget.", reason: "daily_budget" }, "120", { search: "kelp" });
    expect(err.message).toMatch(/^Your personal OpenAlex key has used up its daily OpenAlex budget\./);
  });
});

describe("oql_style (previews the API's new-form echo before its flip, #1555)", () => {
  it("rides on POST / and the check when set; never otherwise", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: any) => { urls.push(String(u)); return jsonResponse(200, { meta: {} }); }));
    const core = new OpenAlexClient({ apiKey: "k", oqlStyle: "core" });
    await core.post({ oql: "get works about kelp" });
    await core.checkOql("get works about kelp");
    await core.checkOql("get works about kelp", "pipeline");
    await core.get("/works", { filter: "x" });
    const plain = new OpenAlexClient({ apiKey: "k" });
    await plain.post({ oql: "x" });
    await plain.checkOql("x");
    expect(urls[0]).toBe("https://api.openalex.org/?oql_style=core");
    expect(urls[1]).toContain("?oql_style=core");
    expect(urls[2]).toContain("?oql_style=pipeline");
    expect(urls[3]).not.toContain("oql_style");
    expect(urls[4]).toBe("https://api.openalex.org/");
    expect(urls[5]).not.toContain("oql_style");
  });
});

describe("the proxy's 504 (oxjob #2003)", () => {
  it("says OpenAlex was slow, never to narrow, when the proxy says api_slow", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(504, { error: "Gateway timeout", reason: "api_slow", message: "This lookup of a single record didn't get an answer within 9 seconds." })));
    const c = new OpenAlexClient({ apiKey: "k", keyLabel: "your personal OpenAlex key" });
    const err = await c.get("/works/W2741809807").catch((e) => e);
    expect(err).toMatchObject({ status: 504, transient: true });
    expect(err.message).toMatch(/slow/);
    expect(err.message).not.toMatch(/Narrow/);
  });

  it("keeps the narrow-it advice for a query timeout", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(504, { error: "Gateway timeout", reason: "query_timeout", message: "a very broad search" })));
    const c = new OpenAlexClient({ apiKey: "k", keyLabel: "your personal OpenAlex key" });
    const err = await c.get("/works").catch((e) => e);
    expect(err.message).toMatch(/Narrow it/);
  });
});

describe("privateRequests (oxjob #3401)", () => {
  const sent = async (privateRequests?: boolean, answers = [jsonResponse(200, { ok: 1 })]) => {
    const fetched = vi.fn(async (_u: any, _init: any) => answers.shift()!);
    vi.stubGlobal("fetch", fetched);
    const c = new OpenAlexClient({ apiKey: "k", privateRequests });
    expect(await c.get("/works", { filter: "title.search:secret words", per_page: 5 })).toEqual({ ok: 1 });
    return { calls: fetched.mock.calls.map(([u, init]) => ({ url: String(u), ...init })), c };
  };

  it("sends the path and query in the body, and nothing of them in the URL", async () => {
    const { calls: [on] } = await sent(true);
    const { calls: [off] } = await sent();
    expect([on.method, on.url]).toEqual(["POST", "https://api.openalex.org/private-request"]);
    expect("https://api.openalex.org" + JSON.parse(on.body).path).toBe(off.url);
    expect(on.headers).toEqual({ ...off.headers, "Content-Type": "application/json" });
  });

  it("is off by default", async () => {
    const { calls: [off] } = await sent();
    expect([off.method, off.url, off.body]).toEqual(["GET", "https://api.openalex.org/works?filter=title.search%3Asecret+words&per_page=5", undefined]);
  });

  it("retries and counts credits as a GET does", async () => {
    const { calls, c } = await sent(true, [jsonResponse(429, {}, { "retry-after": "0.01" }), jsonResponse(200, { ok: 1 }, { "x-ratelimit-credits-used": "10" })]);
    expect(calls.map((x) => x.url)).toEqual(Array(2).fill("https://api.openalex.org/private-request"));
    expect(c.creditsUsed).toBe(10);
  });
});

describe("connectorToken (oxjob #4119)", () => {
  const headerSent = async (call: (c: OpenAlexClient) => Promise<unknown>, connectorToken?: string) => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse(200, { ok: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    await call(new OpenAlexClient({ apiKey: "k", connectorToken }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    return new Headers(fetchMock.mock.calls[0][1].headers).get("X-OpenAlex-Connector-Token");
  };

  it("rides on every API call, GET and POST", async () => {
    expect(await headerSent((c) => c.get("/works"), "t")).toBe("t");
    expect(await headerSent((c) => c.post({ oql: "works" }), "t")).toBe("t");
    expect(await headerSent((c) => c.checkOql("works"), "t")).toBe("t");
  });
  it("is absent when unset", async () => {
    expect(await headerSent((c) => c.get("/works"))).toBeNull();
    expect(await headerSent((c) => c.post({ oql: "works" }), "")).toBeNull();
  });
  it("never goes to the content host", async () => {
    expect(await headerSent((c) => c.getStoredTei("W1"), "t")).toBeNull();
  });
});
