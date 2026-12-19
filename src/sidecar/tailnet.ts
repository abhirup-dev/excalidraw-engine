// This machine's Tailscale identity, read from the local tailscaled (`tailscale status --json`). Boards are reached
// at http://<MagicDNS name or IP>:<port>/b/<board> with no Tailscale config beyond a running tailscaled.
import { spawnSync } from "node:child_process";

export interface Tailnet {
  /** Tailscale IPv4, e.g. 100.66.99.67. */
  readonly ip: string;
  /** MagicDNS name without the trailing dot, e.g. omarchy.tail5d69e.ts.net (null without MagicDNS). */
  readonly dnsName: string | null;
  /** Short machine name, e.g. omarchy. */
  readonly hostName: string | null;
}

type Run = () => string | null;
const statusJson: Run = () => {
  const r = spawnSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: 3000 });
  return r.status === 0 ? r.stdout : null;
};

/** The running tailnet identity, or null when tailscale is missing, stopped or logged out. */
export function tailnet(run: Run = statusJson): Tailnet | null {
  try {
    const raw = run();
    if (!raw) return null;
    const d = JSON.parse(raw) as {
      BackendState?: string;
      Self?: { TailscaleIPs?: string[]; DNSName?: string; HostName?: string };
    };
    if (d.BackendState !== "Running") return null;
    const ip = d.Self?.TailscaleIPs?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
    if (!ip) return null;
    const dns = d.Self?.DNSName?.replace(/\.$/, "") || null;
    return { ip, dnsName: dns, hostName: dns?.split(".")[0] ?? d.Self?.HostName?.toLowerCase() ?? null };
  } catch {
    return null;
  }
}

/** The address a person on another tailnet machine opens: public_origin if configured, else MagicDNS, else IP. */
export function boardOrigin(port: number, publicOrigin: string | null, net: Tailnet | null): string {
  if (publicOrigin) return publicOrigin;
  if (net) return `http://${net.dnsName ?? net.ip}:${port}`;
  return `http://localhost:${port}`;
}
