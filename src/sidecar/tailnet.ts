// This machine's Tailscale identity, read from the local tailscaled (`tailscale status --json`). Boards are reached
// at http://<MagicDNS name or IP>:<port>/b/<board> with no Tailscale config beyond a running tailscaled.
import { spawnSync } from "node:child_process";
import { z } from "zod";

export interface Tailnet {
  /** Tailscale IPv4, e.g. 100.66.99.67. */
  readonly ip: string;
  /** MagicDNS name without the trailing dot, e.g. host.example.ts.net (null without MagicDNS). */
  readonly dnsName: string | null;
  /** Short machine name, e.g. host. */
  readonly hostName: string | null;
}

/** Raw `tailscale status --json`, or null when it failed; throws TailscaleMissing when there is no binary. */
type Run = () => string | null;
type RunAsync = () => Promise<string | null>;

/** No `tailscale` binary on PATH. */
export class TailscaleMissing extends Error {
  override readonly name = "TailscaleMissing";
  constructor() {
    super("tailscale is not installed (no `tailscale` on PATH)");
  }
}

const STATUS = ["tailscale", "status", "--json"];
const TIMEOUT_MS = 3000;

const statusJson: Run = () => {
  const r = spawnSync(STATUS[0] as string, STATUS.slice(1), { encoding: "utf8", timeout: TIMEOUT_MS });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new TailscaleMissing();
  return r.status === 0 ? r.stdout : null;
};

/** The same, without blocking the event loop (the engine's periodic re-check). */
const statusJsonAsync: RunAsync = async () => {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(STATUS, { stdout: "pipe", stderr: "ignore" });
  } catch {
    throw new TailscaleMissing();
  }
  const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
  try {
    const [out, code] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited]);
    return code === 0 ? out : null;
  } finally {
    clearTimeout(timer);
  }
};

/** What a probe found: this machine's tailnet identity, or why there is none (for a log line). */
export interface TailnetProbe {
  readonly net: Tailnet | null;
  readonly reason: string | null;
}

const ipv4Schema = z.ipv4();
const tailscaleStatusSchema = z.object({
  BackendState: z.string().nullish(),
  Self: z
    .object({
      TailscaleIPs: z.array(z.string()).nullish(),
      DNSName: z.string().nullish(),
      HostName: z.string().nullish(),
    })
    .nullish(),
});

/**
 * Reads `tailscale status --json`. Only the IPv4 address is used: the engine binds 127.0.0.1 and the Tailscale IPv4,
 * never the Tailscale IPv6 (an owner decision; MagicDNS names resolve to the IPv4 too).
 */
function read(raw: string | null): TailnetProbe {
  if (!raw) return { net: null, reason: "tailscale status failed (is tailscaled running?)" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { net: null, reason: "tailscale status printed something other than JSON" };
  }
  const status = tailscaleStatusSchema.safeParse(parsed);
  if (!status.success) return { net: null, reason: "tailscale status returned unexpected JSON" };
  const d = status.data;
  if (d.BackendState !== "Running") return { net: null, reason: `tailscale is ${d.BackendState ?? "not running"}` };
  const ip = d.Self?.TailscaleIPs?.find((a) => ipv4Schema.safeParse(a).success);
  if (!ip) return { net: null, reason: "this machine has no Tailscale IPv4 address" };
  const dns = d.Self?.DNSName?.replace(/\.$/, "") || null;
  return {
    net: { ip, dnsName: dns, hostName: dns?.split(".")[0] ?? d.Self?.HostName?.toLowerCase() ?? null },
    reason: null,
  };
}

const failed = (e: unknown): TailnetProbe => ({
  net: null,
  reason: e instanceof TailscaleMissing ? e.message : `tailscale status failed: ${String(e)}`,
});

/** The running tailnet identity and why there is none (blocks for up to 3 s: startup and the CLI only). */
export function probeTailnetSync(run: Run = statusJson): TailnetProbe {
  try {
    return read(run());
  } catch (e) {
    return failed(e);
  }
}

/** The same, off the event loop. */
export async function probeTailnet(run: RunAsync = statusJsonAsync): Promise<TailnetProbe> {
  try {
    return read(await run());
  } catch (e) {
    return failed(e);
  }
}

/** The running tailnet identity, or null when tailscale is missing, stopped or logged out. */
export function tailnet(run: Run = statusJson): Tailnet | null {
  return probeTailnetSync(run).net;
}

/** The address a person on another tailnet machine opens: public_origin if configured, else MagicDNS, else IP. */
export function boardOrigin(port: number, publicOrigin: string | null, net: Tailnet | null): string {
  if (publicOrigin) return publicOrigin;
  if (net) return `http://${net.dnsName ?? net.ip}:${port}`;
  return `http://localhost:${port}`;
}
