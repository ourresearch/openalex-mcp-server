/**
 * An OpenAI-family model through OpenRouter, behind the Anthropic `messages.create` shape the agent calls (oxjob
 * #3226 arm: GPT-6.1-sol as the query writer; from #3226's silver_run.ts). It adds up OpenRouter's own cost in `spent`
 * and reports zero tokens to the agent, so priceOf never prices GPT tokens as Opus. The caller's abort signal stops a
 * call in flight. Never for a question quoted word for word from a ticket, form or call (those never go to GPT).
 */
export class OpenRouterAsAnthropic {
  spent = 0;
  noCost = 0;   // replies without usage.cost: the row's cost is then a floor
  constructor(private model: string, private apiKey: string, private reasoning = "high") {}
  messages = { create: (body: any, options?: { signal?: AbortSignal }) => this.create(body, options?.signal) };

  private async create(body: any, signal?: AbortSignal): Promise<any> {
    const sys = Array.isArray(body.system) ? body.system.map((b: any) => b.text ?? b).join("\n") : String(body.system ?? "");
    const msgs: any[] = [{ role: "system", content: sys }];
    for (const m of body.messages) {
      if (typeof m.content === "string") { msgs.push({ role: m.role, content: m.content }); continue; }
      if (m.role === "assistant") {
        const text = m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        const calls = m.content.filter((b: any) => b.type === "tool_use").map((b: any) => (
          { id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
        msgs.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      } else {
        for (const b of m.content) if (b.type === "tool_result") {
          const c = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
          msgs.push({ role: "tool", tool_call_id: b.tool_use_id, content: (b.is_error ? "ERROR: " : "") + c });
        }
        const text = m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        if (text) msgs.push({ role: "user", content: text });
      }
    }
    const tools = (body.tools ?? []).map((t: any) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } }));
    let last = "";
    for (let attempt = 1; attempt <= 4; attempt++) {
      const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST", signal,
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json", "X-Title": "oxjob3226 arm" },
        body: JSON.stringify({ model: this.model, messages: msgs, tools, max_tokens: Math.max(body.max_tokens ?? 8000, 16000),
          reasoning: { effort: this.reasoning }, usage: { include: true }, provider: { data_collection: "deny" } }),
      });
      const d: any = await r.json().catch(() => ({}));
      if (r.ok && d.choices?.length) {
        if (d.usage?.cost == null) this.noCost++;
        this.spent += Number(d.usage?.cost ?? 0);
        const msg = d.choices[0].message ?? {};
        const content: any[] = [];
        if (msg.content) content.push({ type: "text", text: msg.content });
        for (const c of msg.tool_calls ?? []) {
          let input: any = {};
          try { input = JSON.parse(c.function?.arguments || "{}"); } catch { input = {}; }
          content.push({ type: "tool_use", id: c.id, name: c.function?.name, input });
        }
        return { content, stop_reason: (msg.tool_calls ?? []).length ? "tool_use" : "end_turn", model: d.model,
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
      }
      last = `HTTP ${r.status}: ${JSON.stringify(d.error ?? d).slice(0, 300)}`;
      if (r.status < 500 && r.status !== 429 && r.status !== 408) break;
      await new Promise((res) => setTimeout(res, 5000 * attempt));
    }
    throw new Error(`OpenRouter: ${last}`);
  }
}

/** Calls for an `openai/...` model go to OpenRouter; every other model (router, help desk) to Anthropic. */
export function mixedClient(anthropic: any, or: OpenRouterAsAnthropic) {
  return { messages: { create: (body: any, options?: any) =>
    (String(body.model).startsWith("openai/") ? or : anthropic).messages.create(body, options) } };
}
