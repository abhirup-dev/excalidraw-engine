import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const run = promisify(execFile);
const loginNameSchema = z.string().min(1).max(256);
const tailnetIpv4Schema = z.ipv4().regex(/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./);
const whoisSchema = z.object({
  UserProfile: z.object({ LoginName: loginNameSchema }).optional(),
});

async function whois(ip: string) {
  const { stdout } = await run("tailscale", ["whois", "--json", ip], { timeout: 1200, maxBuffer: 512 * 1024 });
  const parsed = whoisSchema.safeParse(JSON.parse(stdout));
  return parsed.success ? parsed.data.UserProfile?.LoginName : undefined;
}
/** Only resolve the connected peer, never forwarded headers. Identity is attribution, not authorization. */
export function peerLookup(lookup: (ip: string) => Promise<unknown> = whois) {
  const cache = new Map<string, { until: number; value: Promise<string | undefined> }>();
  return async (address?: string) => {
    const ip = tailnetIpv4Schema.safeParse(address?.replace(/^::ffff:/, ""));
    if (!ip.success) return;
    const now = Date.now(),
      prior = cache.get(ip.data);
    if (prior && prior.until > now) return prior.value;
    if (cache.size >= 512) cache.clear();
    const value = lookup(ip.data)
      .then((name) => {
        const parsed = loginNameSchema.safeParse(name);
        return parsed.success ? parsed.data : undefined;
      })
      .catch(() => undefined);
    cache.set(ip.data, { until: now + 60000, value });
    return value;
  };
}
