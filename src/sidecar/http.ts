import type { Server } from "bun";
import { type Boards, handle } from "../board/http.ts";
import { isLocalBoardId } from "../canvas/protocol.ts";
import { BUILD } from "../version.ts";
import { boardList, boardPage, viewerAsset, wantsHtml } from "./viewer.ts";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const LOOPBACK_ORIGIN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/;

/** What a websocket carries: a v1 mod/agent socket on /, a v2 session on /v2, or a web viewer bound to one board. */
export type SocketData = { readonly viewer?: string; readonly reviewsOnly?: boolean; readonly v2?: true } | undefined;

export interface FetchOptions {
  /** Extra host names this engine answers to (Tailscale IP, MagicDNS name, short name), without port. */
  readonly hosts?: () => Iterable<string>;
  /** The built web viewer; without it, browsers get no viewer pages. */
  readonly viewerDir?: string;
  /** Board file routes (sidecar/blob-routes.ts); without it, /b/<board>/files is not served. */
  readonly blobs?: (req: Request) => Promise<Response | null>;
}

function allowedOrigin(req: Request, extraOrigins: ReadonlySet<string>): boolean {
  const origin = req.headers.get("origin");
  if (origin === null || LOOPBACK_ORIGIN.test(origin)) return true;
  if (!/^https?:\/\//.test(origin)) return false;
  // Same origin, over http or https (behind a TLS proxy): a page this engine served (the Host was already checked
  // against our own names).
  const host = req.headers.get("host")?.toLowerCase();
  if (host && origin.replace(/^https?:\/\//, "").toLowerCase() === host) return true;
  return extraOrigins.has(origin);
}

function hasJsonOrEmptyBody(req: Request): boolean {
  if (req.body === null) return true;
  const mediaType = req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

const reject = (error: string, status: number) => Response.json({ success: false, error }, { status });
const BOARD_PAGE = /^\/b\/([^/]+)\/?$/;
const VIEWER_SOCKET = /^\/b\/([^/]+)\/socket$/;

export function sidecarFetch(
  boards: Boards,
  configuredOrigins: string,
  debug: (message: string) => void,
  opts: FetchOptions = {},
) {
  const extraOrigins = new Set(configuredOrigins.split(",").map((origin) => origin.trim()));
  const known = (host: string | undefined, port: number | undefined) => {
    if (!host) return false;
    if (LOOPBACK_HOSTS.some((name) => host === `${name}:${port}`)) return true;
    for (const name of opts.hosts?.() ?? []) if (host === `${name.toLowerCase()}:${port}`) return true;
    return false;
  };
  return async (req: Request, server: Server<SocketData>): Promise<Response | undefined> => {
    const host = req.headers.get("host")?.toLowerCase();
    if (!host || !known(host, server.port)) return reject("Host is not allowed", 403);

    const { pathname } = new URL(req.url);
    const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    const write = WRITE_METHODS.has(req.method);
    if ((upgrade || write) && !allowedOrigin(req, extraOrigins)) return reject("Origin is not allowed", 403);
    if (upgrade) {
      const viewer = VIEWER_SOCKET.exec(pathname)?.[1];
      if (pathname === "/" && server.upgrade(req, { data: undefined })) return;
      if (pathname === "/v2" && server.upgrade(req, { data: { v2: true } })) return;
      if (
        viewer &&
        isLocalBoardId(viewer) &&
        server.upgrade(req, { data: { viewer, reviewsOnly: new URL(req.url).searchParams.has("reviews") } })
      )
        return;
      return reject("Not a websocket endpoint", 400);
    }

    // Board files take raw image bodies, so they go before the JSON-only rule.
    const file = await opts.blobs?.(req);
    if (file) return file;

    if (write && !hasJsonOrEmptyBody(req)) return reject("Content-Type must be application/json", 415);

    // Browsers: the board list, a board's viewer page, and the viewer's static files.
    if (opts.viewerDir && req.method === "GET") {
      if (pathname === "/" && wantsHtml(req)) return boardList(boards.list(), host, `${BUILD.version} (${BUILD.git})`);
      const page = BOARD_PAGE.exec(pathname)?.[1];
      if (page && isLocalBoardId(decodeURIComponent(page)) && wantsHtml(req)) return boardPage(opts.viewerDir, host);
      const asset = await viewerAsset(opts.viewerDir, pathname, host);
      if (asset) return asset;
    }
    if (pathname === "/" && req.method === "GET") return Response.json({ success: true, boards: boards.list() });

    const t = performance.now();
    const res = await handle(boards, req);
    if (!["/health", "/"].includes(pathname))
      debug(`rest ${req.method} ${pathname} -> ${res.status} (${(performance.now() - t).toFixed(0)} ms)`);
    return res;
  };
}
