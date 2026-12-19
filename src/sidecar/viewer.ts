import type { DiscussionChange } from "../core/comments.ts";
// The web viewer, served by the engine itself: GET / lists boards, GET /b/<board> opens the live viewer for that
// board (browsers only; API clients keep the REST routes under /b/<board>/...), and /b/<board>/socket is the
// viewer's WebSocket. No tokens: the tailnet is the access control (owner direction 2026-12-19).
import { acceptsGzip } from "./encoding.ts";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { readReview } from "../../client/annotations/model";
import { type ClientMessage, parseClientFrame } from "../canvas/protocol.ts";
import { MAX_OPS, MAX_REVIEW } from "../protocol/ops.ts";

const OPS = new Set(["create", "update", "remove", "label"]);

/** True when the request comes from a browser navigation rather than an API client. */
export const wantsHtml = (req: Request): boolean =>
  req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html");

const ASSET = /^(?:viewer\.(?:js|css)|fonts\/[\w./-]+\.woff2|[\w-]+\.woff2)$/;

function headers(host: string, type?: string): Record<string, string> {
  return {
    ...(type ? { "Content-Type": type } : {}),
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      `default-src 'self'; script-src 'self'; connect-src 'self' ws://${host} data: blob:; ` +
      "style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; worker-src 'self' blob:; " +
      "object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  };
}

async function assetStat(path: string) {
  try {
    return await stat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A viewer asset (/viewer.js, /viewer.css, fonts), or null when the path isn't one. */
export async function viewerAsset(
  root: string,
  pathname: string,
  host: string,
  request: Headers,
): Promise<Response | null> {
  const name = pathname.slice(1);
  if (!ASSET.test(name) || name.includes("..")) return null;
  const path = join(root, name);
  const file = Bun.file(path);
  const source = await assetStat(path);
  if (!source?.isFile()) return new Response(null, { status: 404 });
  const bundle = name === "viewer.js" || name === "viewer.css";
  const compressed = bundle && acceptsGzip(request) ? await assetStat(path + ".gz") : undefined;
  const gzip = compressed?.isFile() && compressed.mtimeNs >= source.mtimeNs;
  const meta = gzip && compressed ? compressed : source;
  const etag = 'W/"' + [meta.ino, meta.size, meta.mtimeNs, meta.ctimeNs].join("-") + '"';
  const h = new Headers(headers(host, file.type));
  h.set("Cache-Control", "private, no-cache");
  h.set("ETag", etag);
  if (bundle) h.set("Vary", "Accept-Encoding");
  if (gzip) h.set("Content-Encoding", "gzip");
  if (request.get("if-none-match")?.split(",").some((tag) => tag.trim() === etag || tag.trim() === "*"))
    return new Response(null, { status: 304, headers: h });
  return new Response(gzip ? Bun.file(path + ".gz") : file, { headers: h });
}

/** The viewer page for one board. */
export async function boardPage(root: string, host: string): Promise<Response> {
  const file = Bun.file(join(root, "index.html"));
  if (!(await file.exists()))
    return new Response("The web viewer is not built. Run: (cd mobile && bun run build)\n", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  return new Response(file, { headers: headers(host, "text/html; charset=utf-8") });
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

export function retiredLink(board: string, host: string): Response {
  const path = "/b/" + encodeURIComponent(board);
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Board link changed</title><h1>Board link changed</h1><p>Use the plain tailnet address for this board.</p><a href="${path}">http://${esc(host)}${path}</a>`,
    { headers: headers(host, "text/html; charset=utf-8") },
  );
}

/** The board list page at /. */
export function boardList(
  boards: readonly { id: string; elements: number; viewers: number }[],
  host: string,
  version: string,
): Response {
  const rows = [...boards]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(
      (b) =>
        `<li><a href="/b/${encodeURIComponent(b.id)}">${esc(b.id)}</a> <span>${b.elements} elements${b.viewers ? `, ${b.viewers} viewing` : ""}</span></li>`,
    )
    .join("\n");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Boards</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22%3E%3Crect width=%2216%22 height=%2216%22 rx=%223%22 fill=%22%236965db%22/%3E%3C/svg%3E">
<style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:40rem;margin:2rem auto;padding:0 1rem}
h1{font-size:1.4rem}ul{list-style:none;padding:0}li{padding:.6rem 0;border-bottom:1px solid #8884}
a{font-weight:600;text-decoration:none;color:#6965db}span{color:#888;font-size:.9rem;margin-left:.5rem}footer{color:#888;font-size:.8rem;margin-top:2rem}
</style></head><body>
<h1>Agent Boards on ${esc(host.replace(/:\d+$/, ""))}</h1>
${rows ? `<ul>\n${rows}\n</ul>` : "<p>No boards yet. Create one with <code>excalidraw add --board NAME</code>.</p>"}
<footer>engine ${esc(version)}</footer>
</body></html>
`;
  return new Response(html, { headers: headers(host, "text/html; charset=utf-8") });
}

/** The web editor renders geometry itself; Herdr's precomputed strokes would dwarf the scene on the wire. */
export function stripPaints(data: string): string {
  if (!data.includes('"paints"')) return data;
  try {
    const frame = JSON.parse(data) as { msg?: { type?: string; elements?: unknown[]; upsert?: unknown[] } };
    const msg = frame.msg;
    const items = msg?.type === "scene" ? msg.elements : msg?.type === "patch" ? msg.upsert : null;
    if (!Array.isArray(items)) return data;
    for (const item of items) if (item && typeof item === "object") delete (item as { paints?: unknown }).paints;
    return JSON.stringify(frame);
  } catch {
    return data;
  }
}

export type ViewerMessage =
  | { readonly kind: "ignore" }
  | { readonly kind: "ops"; readonly msg: Extract<ClientMessage, { type: "ops" }> }
  | ({ readonly kind: "review"; readonly requestId?: string; readonly epoch?: string } & DiscussionChange);

/** Parses one message from a viewer socket for `board`. Throws on anything a viewer may not send. */
export function parseViewerMessage(board: string, data: string): ViewerMessage {
  const f = parseClientFrame(data);
  if (f) {
    if (f.board === board && f.msg.type === "subscribe") return { kind: "ignore" }; // the engine subscribed it on open
    if (f.board !== board || f.msg.type !== "ops") throw new Error("viewer frames must be ops for its board");
    const ops = f.msg.ops as unknown;
    if (
      !Array.isArray(ops) ||
      ops.length > MAX_OPS ||
      !ops.every((o) => o && typeof o === "object" && OPS.has((o as { op?: string }).op as string))
    )
      throw new Error("invalid ops");
    return { kind: "ops", msg: f.msg };
  }
  return parseDiscussion(data, true);
}

/** A discussion channel never accepts a scene frame or a link-era handshake. */
export function parseDiscussion(data: string, legacy = false): ViewerMessage {
  const msg = JSON.parse(data) as { token?: unknown; version?: unknown; value?: unknown };
  if (!msg || typeof msg !== "object" || "kind" in msg) throw new Error("Invalid discussion");
  if ("epoch" in msg && (typeof msg.epoch !== "string" || !msg.epoch)) throw Error("Invalid review epoch");
  const history = "epoch" in msg ? { epoch: msg.epoch as string } : {};
  // A link-era client still sends its token first; there is nothing to check.
  if (legacy && "token" in msg && !("value" in msg)) return { kind: "ignore" };
  if (
    "ops" in msg &&
    Array.isArray(msg.ops) &&
    msg.ops.length <= MAX_OPS &&
    data.length <= MAX_REVIEW &&
    typeof msg.version === "number" &&
    Number.isSafeInteger(msg.version) &&
    "labels" in msg &&
    msg.labels &&
    typeof msg.labels === "object" &&
    "requestId" in msg &&
    typeof msg.requestId === "string" &&
    msg.requestId.length <= 100
  ) {
    return {
      kind: "review",
      ...history,
      version: msg.version,
      ops: msg.ops,
      labels: msg.labels as Record<string, string>,
      requestId: msg.requestId,
    };
  }
  if (typeof msg.value !== "string" || msg.value.length > MAX_REVIEW || !Number.isSafeInteger(msg.version))
    throw new Error("invalid review");
  readReview(msg.value);
  return { kind: "review", ...history, version: msg.version as number, value: msg.value };
}
