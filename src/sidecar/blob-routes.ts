// HTTP routes for board files (images), mountable in front of any handler:
//   GET  /b/<board>/files/<fileId>[?v=<hash>]   the bytes, ETag = hash. A fileId can be re-pointed at new bytes, so
//        the bare URL must be revalidated (no-cache); with ?v= naming the current hash the URL is keyed by content
//        and cached immutable.
//   POST /b/<board>/files[?fileId=]  raw image body (Content-Type image/*) or JSON {dataURL[, fileId]}
// The handler answers null for any other path.
import { restAuthor } from "../board/http.ts";
import { type Registry, WriteTooLarge } from "./boards.ts";
import { isBoardId } from "../protocol/index.ts";
import { BlobError, type BlobStore, isFileId } from "../core/blobs.ts";
import { decodeDataURL } from "../core/media.ts";
import { uploadJsonSchema } from "../core/media-schema.ts";

export const FILE_DOWNLOAD = /^\/b\/([^/]+)\/files\/([^/]+)$/;
export const FILE_UPLOAD = /^\/b\/([^/]+)\/files\/?$/;
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "no-cache";

const fail = (error: string, status: number) => Response.json({ success: false, error }, { status });

function decode(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return;
  }
}

/** Reads at most `max` bytes of the body; undefined when it is longer. */
async function readCapped(req: Request, max: number): Promise<Uint8Array | undefined> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return;
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of req.body) {
    total += chunk.byteLength;
    if (total > max) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function blobRoutes(
  blobs: BlobStore,
  boards: Registry,
): (req: Request, tailscale?: string) => Promise<Response | null> {
  const download = (req: Request, board: string, fileId: string): Response => {
    const ref = blobs.file(board, fileId);
    if (!ref) return fail(`No file ${fileId} on board ${board}`, 404);
    const version = new URL(req.url).searchParams.get("v");
    if (version !== null && version !== ref.hash)
      return fail("File changed. Refresh the board for its current hash.", 412);
    const etag = `"${ref.hash}"`;
    const headers = {
      "Content-Type": ref.mime,
      "Cache-Control": version === ref.hash ? IMMUTABLE : REVALIDATE,
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
    };
    if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    const file = Bun.file(blobs.path(ref.hash));
    return new Response(req.method === "HEAD" ? null : file, {
      headers: { ...headers, "Content-Length": String(ref.size) },
    });
  };

  const upload = async (req: Request, board: string, tailscale?: string): Promise<Response> => {
    if (!blobs.hasBoard(board)) return fail(`No board ${board}`, 404);
    const { bytes, mime, fileId } = await readUpload(req, blobs.maxBytes);
    if (fileId !== undefined && !isFileId(fileId)) return fail("Not a valid fileId", 400);
    const ref = await boards.publishFile(board, fileId ?? "", bytes, mime, restAuthor(req, tailscale));
    return Response.json({ success: true, fileId: ref.fileId, hash: ref.hash, size: ref.size, mime: ref.mime });
  };

  const route = (
    req: Request,
    board: string,
    fileId: string | undefined,
    tailscale?: string,
  ): Response | Promise<Response> => {
    if (fileId === undefined)
      return req.method === "POST" ? upload(req, board, tailscale) : fail("Method not allowed", 405);
    if (req.method !== "GET" && req.method !== "HEAD") return fail("Method not allowed", 405);
    const id = decode(fileId);
    if (id === undefined || !isFileId(id)) return fail("Not a valid fileId", 400);
    if (!blobs.hasBoard(board)) return fail(`No board ${board}`, 404);
    return download(req, board, id);
  };

  return async (req, tailscale) => {
    const { pathname } = new URL(req.url);
    const match = FILE_DOWNLOAD.exec(pathname) ?? FILE_UPLOAD.exec(pathname);
    if (!match) return null;
    const board = decode(match[1] as string);
    if (board === undefined || !isBoardId(board)) return fail("Not a valid board id", 400);
    try {
      return await route(req, board, match[2], tailscale);
    } catch (e) {
      if (e instanceof BlobError) return fail(e.message, e.status);
      if (e instanceof WriteTooLarge) return fail(e.message, 413);
      throw e;
    }
  };
}

/** The image an upload carries: a raw image/* body, or JSON {dataURL[, fileId]}. `?fileId=` wins. */
async function readUpload(
  req: Request,
  max: number,
): Promise<{ bytes: Uint8Array; mime: string; fileId: string | undefined }> {
  const type = req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const query = new URL(req.url).searchParams.get("fileId") ?? undefined;
  const tooBig = new BlobError(`File is larger than ${max} bytes`, 413);
  if (type.startsWith("image/")) {
    const bytes = await readCapped(req, max);
    if (!bytes) throw tooBig;
    return { bytes, mime: type, fileId: query };
  }
  if (type !== "application/json") throw new BlobError("Content-Type must be image/* or application/json", 415);
  // base64 is 4/3 the size; leave room for the JSON around it.
  const body = await readCapped(req, Math.ceil((max * 4) / 3) + 4096);
  if (!body) throw tooBig;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new BlobError("Body is not valid JSON", 400);
  }
  const parsed = uploadJsonSchema.safeParse(raw);
  if (!parsed.success) throw new BlobError(parsed.error.issues[0]?.message ?? "Expected {dataURL}", 400);
  const fileId = query ?? parsed.data.fileId;
  return { ...decodeDataURL(parsed.data.dataURL), fileId };
}
