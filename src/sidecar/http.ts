import type { Server } from "bun";
import { type Boards, handle } from "../board/http.ts";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const LOOPBACK_ORIGIN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/;

function allowedOrigin(origin: string | null, extraOrigins: ReadonlySet<string>): boolean {
  if (origin === null || LOOPBACK_ORIGIN.test(origin)) return true;
  return /^https?:\/\//.test(origin) && extraOrigins.has(origin);
}

function hasJsonOrEmptyBody(req: Request): boolean {
  if (req.body === null) return true;
  const mediaType = req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

const reject = (error: string, status: number) => Response.json({ success: false, error }, { status });

export function sidecarFetch(boards: Boards, configuredOrigins: string, debug: (message: string) => void) {
  const extraOrigins = new Set(configuredOrigins.split(",").map((origin) => origin.trim()));
  return async (req: Request, server: Server<undefined>): Promise<Response | undefined> => {
    const host = req.headers.get("host")?.toLowerCase();
    if (!LOOPBACK_HOSTS.some((name) => host === `${name}:${server.port}`)) return reject("Host is not allowed", 403);

    const { pathname } = new URL(req.url);
    const upgrade = pathname === "/" && req.headers.get("upgrade")?.toLowerCase() === "websocket";
    const write = WRITE_METHODS.has(req.method);
    if ((upgrade || write) && !allowedOrigin(req.headers.get("origin"), extraOrigins))
      return reject("Origin is not allowed", 403);
    if (upgrade && server.upgrade(req)) return;

    if (write && !hasJsonOrEmptyBody(req)) return reject("Content-Type must be application/json", 415);

    const t = performance.now();
    const res = await handle(boards, req);
    if (!["/health", "/"].includes(pathname))
      debug(`rest ${req.method} ${pathname} -> ${res.status} (${(performance.now() - t).toFixed(0)} ms)`);
    return res;
  };
}
