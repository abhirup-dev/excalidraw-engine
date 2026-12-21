import { auditQuery } from "./query-schema.ts";
import type { Server } from "bun";
import { SIDECAR_SERVICE } from "../board/http.ts";
import { BoardError } from "../board/store.ts";
import { isBoardId as isLocalBoardId } from "../protocol/elements.ts";
import { SCHEMA_VERSION } from "../core/schema.ts";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from "../protocol/v2.ts";
import { BUILD } from "../version.ts";
import { agentApi } from "./agent-api.ts";
import { FILE_DOWNLOAD, FILE_UPLOAD } from "./blob-routes.ts";
import type { Registry } from "./boards.ts";
import { peerLookup } from "./identity.ts";
import { boardList, boardPage, viewerAsset, wantsHtml } from "./viewer.ts";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const LOOPBACK_ORIGIN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/;
const BUNDLED_ORIGINS = new Set(["http://localhost", "https://localhost"]);
const PREFLIGHT_VARY = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers";

/** A v2 session or a discussion socket bound to one board. */
export type SocketData = { readonly tailscale?: string } & (
  | { readonly v2: true; readonly scope?: string; readonly discussion?: never }
  | { readonly v2?: never; readonly scope?: never; readonly discussion: string }
);

export interface FetchOptions {
  /** Opt in one sandboxed HTML attachment to a single board for this process. */
  readonly inline?: string | undefined;
  readonly identity?: ReturnType<typeof peerLookup>;
  /** Extra host names this engine answers to (Tailscale IP, MagicDNS name, short name), without port. */
  readonly shareOrigin?: () => string | undefined;
  readonly hosts?: () => Iterable<string>;
  /** The built web viewer; without it, browsers get no viewer pages. */
  readonly viewerDir?: string;
  /** Board file routes (sidecar/blob-routes.ts); without it, /b/<board>/files is not served. */
  readonly blobs?: (req: Request, tailscale?: string) => Promise<Response | null>;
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
const DISCUSSION_SOCKET = /^\/v2\/boards\/([^/]+)\/discussion$/;
const BOARD_API = /^\/v2\/boards\/([^/]+)\/([^/]+)$/;

function bundledPreflight(req: Request, origin: string, method: string, header: string): Response | undefined {
  if (req.headers.get("access-control-request-method") !== method) return;
  const requested = req.headers.get("access-control-request-headers")?.trim().toLowerCase();
  if (requested && requested !== header.toLowerCase()) return;
  const headers = new Headers({
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": method,
    Vary: PREFLIGHT_VARY,
  });
  if (requested) headers.set("Access-Control-Allow-Headers", header);
  return new Response(null, { status: 204, headers });
}

export function sidecarFetch(
  boards: Registry,
  configuredOrigins: string,
  debug: (message: string) => void,
  opts: FetchOptions = {},
) {
  const [scope, secret] = opts.inline?.split(":") ?? [];
  const identity = opts.identity ?? peerLookup();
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

    const { pathname, searchParams } = new URL(req.url);
    const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    const write = WRITE_METHODS.has(req.method);
    // Sandboxed frames have opaque origins. Never whitelist "null" globally.
    const inline = scope && isLocalBoardId(scope) && secret && secret.length >= 32 &&
      searchParams.get("inline") === secret && boards.exists(scope) ? scope : undefined;
    const inlineFile = !!inline && (FILE_DOWNLOAD.exec(pathname) ?? FILE_UPLOAD.exec(pathname))?.[1] === inline;
    const inlineSocket = upgrade && pathname === "/v2" && inline;
    if (searchParams.has("inline") && !inlineSocket && !inlineFile) return reject("Invalid inline access", 403);
    if ((upgrade || write) && !inlineSocket && !inlineFile && !allowedOrigin(req, extraOrigins)) return reject("Origin is not allowed", 403);
    const tailscale = upgrade || write ? await identity(server.requestIP?.(req)?.address) : undefined;
    const peer = tailscale ? { tailscale } : {};
    if (upgrade) {
      const discussion = DISCUSSION_SOCKET.exec(pathname)?.[1];
      if (pathname === "/v2" && server.upgrade(req, { data: { v2: true, ...(inlineSocket && { scope: inlineSocket }), ...peer } })) return;
      if (discussion && isLocalBoardId(discussion) && server.upgrade(req, { data: { discussion, ...peer } })) return;
      return reject("Not a websocket endpoint", 404);
    }

    if (req.method === "GET") {
      if (pathname === "/v2/health")
        return Response.json({
          service: SIDECAR_SERVICE,
          status: "healthy",
          shareOrigin: LOOPBACK_HOSTS.includes(new URL(req.url).hostname) ? opts.shareOrigin?.() : undefined,
          ...BUILD,
          engine: BUILD,
          agentApi: 1, // Shorthand write receipts are independent of the socket protocol.
          protocol: { min: MIN_PROTOCOL_VERSION, max: PROTOCOL_VERSION },
          schema: SCHEMA_VERSION,
          instance: boards.instance,
          pid: process.pid,
          uptime: process.uptime(),
        });
      if (pathname === "/v2/status") return Response.json({ ...BUILD, boards: boards.status() });
      if (pathname === "/v2/metrics")
        return new Response(boards.prometheus(), {
          headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" },
        });
    }
    const resource = /^\/v2\/boards\/([^/]+)(\/restore)?$/.exec(pathname);
    if (pathname === "/v2/boards" && req.method === "GET")
      return Response.json({
        boards: boards.list(searchParams.get("include") === "activity"),
        archived: boards.archived(),
      });
    if (resource?.[1] && (req.method === "POST" || req.method === "DELETE")) {
      if (resource[2] && req.method !== "POST") return reject("Expected POST", 405);
      const action = resource[2] ? "restore" : req.method === "DELETE" ? "archive" : "create";
      try {
        return Response.json(await boards.lifecycle(resource[1], action), { status: action === "create" ? 201 : 200 });
      } catch (e) {
        if (e instanceof BoardError) return reject(e.message, e.status);
        throw e;
      }
    }
    const origin = req.headers.get("origin");
    const bundled = origin !== null && BUNDLED_ORIGINS.has(origin);
    const api = BOARD_API.exec(pathname);
    const snapshot = api?.[2] === "snapshot";
    const download = !!opts.blobs && FILE_DOWNLOAD.test(pathname);
    const upload = !!opts.blobs && FILE_UPLOAD.test(pathname);
    const preflight = req.method === "OPTIONS";
    if (bundled && preflight) {
      let cors: Response | undefined;
      if (snapshot) cors = bundledPreflight(req, origin, "GET", "If-None-Match");
      if (upload) cors = bundledPreflight(req, origin, "POST", "Content-Type");
      if (cors) return cors;
    }

    // Board files take raw image bodies, so they go before the JSON-only rule.
    // The Mac webview runs on a different loopback port. Only expose the image routes.
    const localFiles =
      !bundled &&
      origin !== null &&
      (inlineFile || (LOOPBACK_ORIGIN.test(origin) &&
        LOOPBACK_HOSTS.some((name) => host === `${name}:${server.port}`))) &&
      (download || upload);
    if (localFiles && preflight) {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST",
          "Access-Control-Allow-Headers": "Content-Type",
          Vary: PREFLIGHT_VARY,
        },
      });
    }
    const file = await opts.blobs?.(req, tailscale);
    if (file) {
      file.headers.append("Vary", preflight && (download || upload) ? PREFLIGHT_VARY : "Origin");
      if (localFiles || (bundled && ((download && req.method === "GET") || (upload && req.method === "POST"))))
        file.headers.set("Access-Control-Allow-Origin", origin);
      return file;
    }

    if (write && !hasJsonOrEmptyBody(req)) return reject("Content-Type must be application/json", 415);

    // Browsers: the board list, a board's viewer page, and the viewer's static files.
    if (opts.viewerDir && req.method === "GET") {
      if (pathname === "/" && wantsHtml(req)) return boardList(boards.list(), host, `${BUILD.version} (${BUILD.git})`);
      const embed = /^\/embed\/([^/]+)\/?$/.exec(pathname);
      const page = embed?.[1] ?? BOARD_PAGE.exec(pathname)?.[1];
      if (page && wantsHtml(req)) {
        let id: string;
        try {
          id = decodeURIComponent(page);
        } catch {
          return reject("Board not found", 404);
        }
        if (!isLocalBoardId(id) || !boards.exists(id)) return reject("Board not found", 404);
        if (embed) {
          const mode = searchParams.get("mode") ?? "view";
          if (searchParams.getAll("mode").length > 1 || (mode !== "view" && mode !== "edit")) return reject("Expected view or edit", 400);
          return boardPage(opts.viewerDir, host, undefined, { mode, origins: extraOrigins });
        }
        const origin = LOOPBACK_HOSTS.includes(new URL(req.url).hostname) ? opts.shareOrigin?.() : undefined;
        return boardPage(opts.viewerDir, host, origin && new URL("/b/" + id, origin).href);
      }
      const asset = await viewerAsset(opts.viewerDir, pathname, host, req.headers);
      if (asset) return asset;
    }

    const audit = /^\/v2\/boards\/([^/]+)\/log$/.exec(pathname);
    if (audit?.[1] && req.method === "GET") {
      const board = audit[1],
        q = new URL(req.url).searchParams;
      const parsed = auditQuery.safeParse({ after: q.get("after") ?? undefined, limit: q.get("limit") ?? undefined });
      if (!isLocalBoardId(board) || !parsed.success)
        return reject("Expected a valid board, after >= 0 and limit 1..1000", 400);
      const { after, limit } = parsed.data;
      const entries = boards.audit(board, after, limit);
      return entries ? Response.json({ board, entries }) : reject("Board not found", 404);
    }
    if (api?.[1] && api[2]) {
      // The engine bounds long polls at 60 seconds. Bun's shorter idle timeout drops quiet waits.
      if (req.method === "GET" && api[2] === "wait") server.timeout(req, 65);
      const render = req.method === "POST" && (api[2] === "screenshot" || api[2] === "capture");
      const started = performance.now();
      try {
        const response = await agentApi(boards, req, api[1], api[2], tailscale);
        if (snapshot && (preflight || req.method === "GET")) {
          response.headers.append("Vary", preflight ? PREFLIGHT_VARY : "Origin");
          if (bundled && req.method === "GET") response.headers.set("Access-Control-Allow-Origin", origin);
        }
        return response;
      } finally {
        if (render) {
          boards.metrics.renders++;
          boards.metrics.renderMs += performance.now() - started;
        }
      }
    }

    debug(`rest ${req.method} ${pathname} -> 404`);
    return reject(`Not found: ${pathname}`, 404);
  };
}
