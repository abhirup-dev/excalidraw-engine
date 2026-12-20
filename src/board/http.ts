import type { Author } from "../protocol/index.ts";

/**
 * Who a REST request writes as: the client id from `X-Client-Id` (the CLI sends one; default "rest") and an agent
 * actor named by `X-Actor-Name` when given.
 */
export function restAuthor(req: Request, tailscale?: string): Author {
  const clean = (v: string | null) => (v && /^[\x20-\x7e]{1,128}$/.test(v) ? v : undefined);
  const client = clean(req.headers.get("x-client-id")) ?? "rest";
  const name = clean(req.headers.get("x-actor-name"));
  return { client, actor: { kind: "agent", ...(name ? { name } : {}), ...(tailscale ? { tailscale } : {}) } };
}

export const SIDECAR_SERVICE = "herdr-draw-sidecar";
