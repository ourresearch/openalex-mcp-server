/**
 * A rate limit on dynamic client registration (oxjob #2323 step 3).
 *
 * Registration stays open (MCP clients such as Claude Code register themselves), and every registration writes a
 * 90-day client record to KV. Without a limit one address could fill KV with records or mint clients by the thousand.
 * Real clients register once per connect, so a few a minute from one address is already a lot.
 *
 * The limit (wrangler.jsonc, 30 a minute) leaves room for a shared address: a campus NAT, a hosted gateway that
 * registers per user. Cloudflare's Workers rate-limit binding counts per key per Cloudflare location (approximate,
 * eventually consistent), with a 10- or 60-second window, so this caps a flood, not a precise rate. The key is the client's address: an IPv6 address by its /64,
 * because one host commonly holds a whole /64. A request without an address, or a limiter that fails, is let
 * through: this guards KV, it isn't the security boundary (redirectPolicy.ts and the consent page are).
 */

export interface RegisterLimitEnv {
  /** wrangler.jsonc `ratelimits` binding; absent in tests and local runs without it. */
  REGISTER_LIMITER?: RateLimit;
}

export const REGISTER_PATH = "/oauth/register";

/** The limiter key for this request: "v4:<address>", "v6:<first four groups>", or null without an address. */
export function registerLimitKey(request: Request): string | null {
  const ip = (request.headers.get("CF-Connecting-IP") ?? "").trim();
  if (!ip) return null;
  if (!ip.includes(":")) return `v4:${ip}`;
  const groups = expandIpv6(ip);
  if (!groups) return `v6:${ip.toLowerCase()}`;
  // An IPv4-mapped address (::ffff:a.b.c.d) is that IPv4 address: key it the same way.
  if (groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff") {
    const [hi, lo] = [parseInt(groups[6], 16), parseInt(groups[7], 16)];
    return `v4:${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `v6:${groups.slice(0, 4).join(":")}`;
}

/** The eight 16-bit groups of an IPv6 address, lower case without leading zeros, or null if it isn't one. */
function expandIpv6(ip: string): string[] | null {
  const addr = ip.toLowerCase().split("%")[0];
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const part = (s: string) => (s ? s.split(":") : []);
  let head = part(halves[0]);
  let tail = halves.length === 2 ? part(halves[1]) : [];
  // An embedded IPv4 tail (::ffff:1.2.3.4) is two groups.
  // IPv4 notation is only valid as the last two groups: after "::" when there is a tail, else at the very end.
  const last = halves.length === 1 || tail.length ? (tail.length ? tail : head).at(-1) : undefined;
  if (last && last.includes(".")) {
    const parts = last.split(".");
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
    const o = parts.map(Number);
    if (o.some((n) => n > 255)) return null;
    const v4 = [((o[0] << 8) | o[1]).toString(16), ((o[2] << 8) | o[3]).toString(16)];
    if (tail.length) tail = [...tail.slice(0, -1), ...v4];
    else head = [...head.slice(0, -1), ...v4];
  }
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.replace(/^0+(?=.)/, ""));
}

/** A 429 answer when this request is a registration over the limit, else null (let it through). */
export async function registerRateLimited(request: Request, env: RegisterLimitEnv): Promise<Response | null> {
  if (request.method !== "POST" || !env.REGISTER_LIMITER) return null;
  if (new URL(request.url).pathname !== REGISTER_PATH) return null;
  const key = registerLimitKey(request);
  if (!key) return null;
  let ok = true;
  try {
    ok = (await env.REGISTER_LIMITER.limit({ key })).success;
  } catch (e: any) {
    console.warn(JSON.stringify({ event: "oauth_register_limiter_failed", message: String(e?.message ?? e).slice(0, 200) }));
    return null;
  }
  if (ok) return null;
  console.log(JSON.stringify({ event: "oauth_register_rate_limited", family: key.slice(0, 2) }));
  return new Response(
    JSON.stringify({
      error: "too_many_requests",
      error_description: "Too many client registrations from this address. Try again in a minute.",
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": "60",
        "cache-control": "no-store",
        // A browser-based MCP client registers with fetch: let it read why, and when to try again.
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "retry-after",
      },
    },
  );
}
