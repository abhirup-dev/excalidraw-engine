import { stat } from "node:fs/promises";
import { join } from "node:path";
import { type DiscussionMessage, discussionMessageSchema } from "../protocol/discussion.ts";
import { MAX_REVIEW } from "../protocol/ops.ts";
import { acceptsGzip } from "./encoding.ts";

/** True when the request comes from a browser navigation rather than an API client. */
export const wantsHtml = (req: Request): boolean =>
  req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html");

const CHUNK = /^chunk-[0-9a-z]{8}\.js$/;
const ASSET = /^(?:viewer\.(?:js|css)|chunk-[0-9a-z]{8}\.js|fonts\/(?:[\w-]+\/)*[\w-]+\.woff2|[\w-]+\.woff2)$/;

type Embed = { mode: "view" | "edit"; origins: ReadonlySet<string> };

function ancestors(embed?: Embed) {
  if (!embed) return "; frame-ancestors 'none'";
  if (embed.mode === "view") return ""; // Permit local HTML parents as well as websites.
  // Only explicitly trusted web origins can frame a writable editor.
  const trusted = [...embed.origins].filter((value) => {
    const url = URL.parse(value);
    return url && /^https?:$/.test(url.protocol) && !value.includes("*") && value === url.origin;
  });
  return "; frame-ancestors " + ["'self'", ...trusted].join(" ");
}

function headers(host: string, type?: string, embed?: Embed): Record<string, string> {
  return {
    ...(type ? { "Content-Type": type } : {}),
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    ...(!embed && { "X-Frame-Options": "DENY" }),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      `default-src 'self'; script-src 'self'; connect-src 'self' ws://${host} data: blob:; ` +
      "style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; worker-src 'self' blob:; " +
      `object-src 'none'; base-uri 'none'${ancestors(embed)}`,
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
export async function boardPage(root: string, host: string, shareUrl?: string, embed?: Embed): Promise<Response> {
  const file = Bun.file(join(root, "index.html"));
  if (!(await file.exists()))
    return new Response("The web viewer is not built. Run: (cd mobile && bun run build)\n", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  const page = new Response(file, { headers: headers(host, "text/html; charset=utf-8", embed) });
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
    .sort((a, b) => Number(b.viewers > 0) - Number(a.viewers > 0) || a.id.localeCompare(b.id))
    .map((b) => {
      const activity = b.viewers ? `<span class="active">${b.viewers} viewing</span>` : '<span aria-label="No viewers">—</span>';
      return `<li><a href="/b/${encodeURIComponent(b.id)}"><strong>${esc(b.id)}</strong><span>${b.elements}</span>${activity}</a></li>`;
    })
    .join("\n");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Boards</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22%3E%3Crect width=%2216%22 height=%2216%22 rx=%223%22 fill=%22%236965db%22/%3E%3C/svg%3E">
<style>
:root{color-scheme:light dark;--ink:#24252b;--muted:#646671;--line:#e5e5eb;--hover:#f1f1fa;--live:#137457;--accent:#5650c7}
@media(prefers-color-scheme:dark){:root{--ink:#f1f1f4;--muted:#b1b2be;--line:#393a41;--hover:#292933;--live:#78daba;--accent:#b8b5ff}body{background:#1c1c20}}
body{max-width:58rem;margin:0 auto;padding:clamp(16px,4vw,48px) 16px;color:var(--ink);font:14px/1.45 system-ui,sans-serif}
header,footer{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;padding:0 12px}
h1{margin:0;font-size:21px;letter-spacing:-.025em}
header span,footer,.columns{font-size:13px;color:var(--muted);overflow-wrap:anywhere}
ul{list-style:none;padding:0;margin:0}li,.columns{border-bottom:1px solid var(--line)}
a,.columns{display:grid;grid-template-columns:minmax(0,1fr) 5rem 7rem;align-items:center;text-align:right;gap:8px;padding:0 12px;font-variant-numeric:tabular-nums}
.columns{margin-top:20px;padding-block:8px;font-weight:500}
a{min-height:44px;color:var(--muted);text-decoration:none;padding-block:2px}
a:hover,a:focus-visible{background:var(--hover);outline-color:var(--accent)}
strong,.columns span:first-child{text-align:left}strong{font-weight:500;color:var(--ink);overflow-wrap:anywhere}
a:hover strong,a:focus-visible strong{color:var(--accent)}
.active{color:var(--live);font-size:13px}.active:before{content:"";display:inline-block;width:6px;height:6px;background:currentColor;border-radius:50%;margin:0 6px 2px 0}
footer{justify-content:space-between;margin-top:16px}
@media(max-width:540px){a,.columns{grid-template-columns:minmax(0,1fr) 4rem 5.5rem;padding-inline:4px}header,footer{padding-inline:4px}}
</style></head><body>
<header><h1>Agent Boards</h1><span>${esc(host)}</span></header>
<main>${rows ? `<div class="columns"><span>Board</span><span>Elements</span><span>Viewers</span></div>
<ul>
${rows}
</ul>` : "<p>No boards yet. Create one with <code>board create --board NAME</code>.</p>"}</main>
<footer><span>${boards.length} ${boards.length === 1 ? "board" : "boards"}</span><span>Engine ${esc(version)}</span></footer>
</body></html>
`;
  return new Response(html, { headers: headers(host, "text/html; charset=utf-8") });
}

export function parseDiscussion(data: string): DiscussionMessage {
  if (Buffer.byteLength(data, "utf8") > MAX_REVIEW) throw new Error("Invalid discussion");
  return discussionMessageSchema.parse(JSON.parse(data));
}
