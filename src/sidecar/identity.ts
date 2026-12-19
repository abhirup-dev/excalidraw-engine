import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isIPv4 } from "node:net";

const run = promisify(execFile);
async function whois(ip: string) {
  const { stdout } = await run("tailscale", ["whois", "--json", ip], { timeout: 1200, maxBuffer: 512 * 1024 });
  return JSON.parse(stdout)?.UserProfile?.LoginName;
}
/** Only resolve the connected peer, never forwarded headers. Identity is attribution, not authorization. */
export function peerLookup(lookup: (ip: string) => Promise<unknown> = whois) {
  const cache = new Map<string, { until: number; value: Promise<string | undefined> }>();
  return async (address?: string) => {
    const ip = address?.replace(/^::ffff:/, "");
    if (!ip || !isIPv4(ip) || !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return;
    const now = Date.now(),
      prior = cache.get(ip);
    if (prior && prior.until > now) return prior.value;
    if (cache.size >= 512) cache.clear();
    const value = lookup(ip)
      .then((name) => (typeof name === "string" && name.length > 0 && name.length <= 256 ? name : undefined))
      .catch(() => undefined);
    cache.set(ip, { until: now + 60000, value });
    return value;
  };
}
