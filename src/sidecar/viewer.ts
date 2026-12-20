import { stat } from "node:fs/promises";
import { join } from "node:path";
import { type DiscussionMessage, discussionMessageSchema } from "../core/comments-schema.ts";
import { MAX_REVIEW } from "../protocol/ops.ts";
import { acceptsGzip } from "./encoding.ts";

/** True when the request comes from a browser navigation rather than an API client. */
export const wantsHtml = (req: Request): boolean =>
  req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html");

const CHUNK = /^chunk-[0-9a-z]{8}\.js$/;
const ASSET = /^(?:viewer\.(?:js|css)|chunk-[0-9a-z]{8}\.js|fonts\/(?:[\w-]+\/)*[\w-]+\.woff2|[\w-]+\.woff2)$/;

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

/** A viewer asset (/viewer.js, /viewer.css, /chunk-<hash>.js, fonts), or null when the path isn't one. */
export async function viewerAsset(
  root: string,
  pathname: string,
  host: string,
  request: Headers,
): Promise<Response | null> {
  if (!pathname.startsWith("/")) return null;
  const name = pathname.slice(1);
  if (!ASSET.test(name) || name.includes("..")) return null;
  const path = join(root, name);
  const file = Bun.file(path);
  const source = await assetStat(path);
  if (!source?.isFile()) return new Response(null, { status: 404 });
  const isChunk = CHUNK.test(name);
  const bundle = name === "viewer.js" || name === "viewer.css" || isChunk;
  const compressed = bundle && acceptsGzip(request) ? await assetStat(path + ".gz") : undefined;
  const gzip = compressed?.isFile() && compressed.mtimeNs >= source.mtimeNs;
  const meta = gzip && compressed ? compressed : source;
  const etag = 'W/"' + [meta.ino, meta.size, meta.mtimeNs, meta.ctimeNs].join("-") + '"';
  const h = new Headers(headers(host, file.type));
  h.set("Cache-Control", isChunk ? "public, max-age=31536000, immutable" : "private, no-cache");
  h.set("ETag", etag);
  if (bundle) h.set("Vary", "Accept-Encoding");
  if (gzip) h.set("Content-Encoding", "gzip");
  if (
    request
      .get("if-none-match")
      ?.split(",")
      .some((tag) => tag.trim() === etag || tag.trim() === "*")
  )
    return new Response(null, { status: 304, headers: h });
  return new Response(gzip ? Bun.file(path + ".gz") : file, { headers: h });
}

/** The viewer page for one board. */
export async function boardPage(root: string, host: string, shareUrl?: string): Promise<Response> {
  const file = Bun.file(join(root, "index.html"));
  if (!(await file.exists()))
    return new Response("The web viewer is not built. Run: (cd mobile && bun run build)\n", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  const page = new Response(file, { headers: headers(host, "text/html; charset=utf-8") });
  if (!shareUrl) return page;
  return new HTMLRewriter().on("head", {
    element(head) { head.append(`<link rel="canonical" href="${esc(shareUrl)}">`, { html: true }); },
  }).transform(page);
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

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
${rows ? `<ul>\n${rows}\n</ul>` : "<p>No boards yet. Create one with <code>excalidraw board create --board NAME</code>.</p>"}
<footer>engine ${esc(version)}</footer>
</body></html>
`;
  return new Response(html, { headers: headers(host, "text/html; charset=utf-8") });
}

export function parseDiscussion(data: string): DiscussionMessage {
  if (Buffer.byteLength(data, "utf8") > MAX_REVIEW) throw new Error("Invalid discussion");
  return discussionMessageSchema.parse(JSON.parse(data));
}
