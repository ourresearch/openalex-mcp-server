import { describe, it, expect } from "vitest";
import { registerLimitKey, registerRateLimited } from "../src/registerLimit";

// oxjob #2323 step 3: a per-address limit on dynamic client registration.
const req = (ip: string | null, method = "POST", path = "/oauth/register") =>
  new Request(`https://mcp.example.test${path}`, { method, headers: ip ? { "CF-Connecting-IP": ip } : {} });

describe("registerLimitKey", () => {
  it("keys an IPv4 address by itself", () => {
    expect(registerLimitKey(req("198.51.100.7"))).toBe("v4:198.51.100.7");
  });

  it("keys an IPv6 address by its /64, however it is written", () => {
    const k = "v6:2001:db8:aa:1";
    expect(registerLimitKey(req("2001:db8:aa:1::5"))).toBe(k);
    expect(registerLimitKey(req("2001:0db8:00aa:0001:ffff:0:0:9"))).toBe(k);
    expect(registerLimitKey(req("2001:DB8:AA:1:1:2:3:4"))).toBe(k);
    expect(registerLimitKey(req("::1"))).toBe("v6:0:0:0:0");
    expect(registerLimitKey(req("2001:db8::"))).toBe("v6:2001:db8:0:0");
    expect(registerLimitKey(req("::ffff:192.0.2.1"))).toBe("v4:192.0.2.1");
    expect(registerLimitKey(req("::ffff:c000:201"))).toBe("v4:192.0.2.1");
    expect(registerLimitKey(req("64:ff9b::192.0.2.1"))).toBe("v6:64:ff9b:0:0");
  });

  it("falls back to the raw text for something that isn't an address, and to null for none", () => {
    expect(registerLimitKey(req("1:2:3"))).toBe("v6:1:2:3");
    expect(registerLimitKey(req("1::2::3"))).toBe("v6:1::2::3");
    expect(registerLimitKey(req("::ffff:192..2.1"))).toBe("v6:::ffff:192..2.1");
    expect(registerLimitKey(req("1.2.3.4::"))).toBe("v6:1.2.3.4::"); // IPv4 notation only at the end
    expect(registerLimitKey(req("::ffff:192.0.2.0x1"))).toBe("v6:::ffff:192.0.2.0x1");
    expect(registerLimitKey(req(null))).toBeNull();
  });
});

describe("registerRateLimited", () => {
  const limiter = (success: boolean, seen: string[] = []) => ({ limit: async ({ key }: { key: string }) => { seen.push(key); return { success }; } });

  it("limits only POST /oauth/register", async () => {
    const seen: string[] = [];
    const env = { REGISTER_LIMITER: limiter(false, seen) };
    expect(await registerRateLimited(req("198.51.100.7", "GET"), env)).toBeNull();
    expect(await registerRateLimited(req("198.51.100.7", "POST", "/oauth/token"), env)).toBeNull();
    expect(await registerRateLimited(req("198.51.100.7", "POST", "/oauth/register/x"), env)).toBeNull();
    expect(seen).toEqual([]);
    expect((await registerRateLimited(req("198.51.100.7"), env))?.status).toBe(429);
  });

  it("lets a registration through under the limit, without a binding, without an address, or when the limiter fails", async () => {
    expect(await registerRateLimited(req("198.51.100.7"), { REGISTER_LIMITER: limiter(true) as any })).toBeNull();
    expect(await registerRateLimited(req("198.51.100.7"), {})).toBeNull();
    expect(await registerRateLimited(req(null), { REGISTER_LIMITER: limiter(false) as any })).toBeNull();
    const broken = { limit: async () => { throw new Error("binding unavailable"); } };
    expect(await registerRateLimited(req("198.51.100.7"), { REGISTER_LIMITER: broken as any })).toBeNull();
  });

  it("tells a browser client why, in JSON it may read", async () => {
    const res = (await registerRateLimited(req("198.51.100.7"), { REGISTER_LIMITER: limiter(false) as any }))!;
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-expose-headers")).toBe("retry-after");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toMatchObject({ error: "too_many_requests" });
  });
});
