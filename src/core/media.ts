// Images in the canonical store: elements carry only `fileId`; bytes live in the blob store (core/blobs.ts).
// detachMedia moves today's inline form (customData.agentFile, or a portable file's top-level `files` entry) into
// blobs. fileEntry / attachMedia rebuild the inline form for the v1 wire and for .excalidraw export.
import { BLOB_MIMES, BlobError, type BlobStore, type FileRef } from "./blobs.ts";

type Media = { readonly type?: unknown; readonly fileId?: unknown; readonly customData?: Record<string, unknown> };

/** An image's file carried inline on its element (`customData.agentFile`), as the v1 wire and saved boards hold it. */
export interface Attachment {
  id: string;
  dataURL: string;
  mimeType: string;
  created: number;
}
export function attachment(element: Media): Attachment | undefined {
  const file = element.customData?.agentFile as Attachment | undefined;
  if (
    element.type !== "image" ||
    !file ||
    !element.fileId ||
    file.id !== element.fileId ||
    typeof file.dataURL !== "string"
  )
    return;
  if (
    !/^image\/(png|jpeg|webp|gif)$/.test(file.mimeType) ||
    !file.dataURL.startsWith("data:" + file.mimeType + ";base64,")
  )
    return;
  return file;
}

const DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]*)$/;

/** The bytes and type of a base64 image data URL, or a BlobError. */
export function decodeDataURL(dataURL: string): { bytes: Uint8Array<ArrayBuffer>; mime: string } {
  const m = DATA_URL.exec(dataURL);
  if (!m) throw new BlobError("Not a base64 image data URL", 400);
  const mime = m[1] as string;
  if (!BLOB_MIMES.includes(mime)) throw new BlobError(`Unsupported image type ${mime}`, 415);
  return { bytes: new Uint8Array(Buffer.from(m[2] as string, "base64")), mime };
}

export const encodeDataURL = (bytes: Uint8Array, mime: string): string =>
  `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;

/** Ids of the elements an op would store with inline image data (`customData.agentFile`). */
export function inlineImageIds(op: { op: string; element?: unknown; id?: unknown; fields?: unknown }): string[] {
  const carries = (v: unknown) => {
    const custom = (v as { customData?: unknown } | null | undefined)?.customData;
    return !!custom && typeof custom === "object" && Object.hasOwn(custom, "agentFile");
  };
  if (op.op === "create" && carries(op.element)) return [String((op.element as { id?: unknown }).id)];
  if (op.op === "set" && carries(op.fields)) return [String(op.id)];
  return [];
}

/** The element without `customData.agentFile` (customData dropped when nothing else was in it). */
export function withoutAgentFile<T extends object>(el: T): T {
  const custom = (el as Media).customData;
  if (!custom || !Object.hasOwn(custom, "agentFile")) return el;
  const { agentFile: _file, ...rest } = custom;
  if (Object.keys(rest).length) return { ...el, customData: rest };
  const { customData: _custom, ...bare } = el as T & Media;
  return bare as T;
}

export interface DetachOptions {
  /** A portable .excalidraw's top-level `files` dictionary, consulted when the element has no inline attachment. */
  readonly files?: unknown;
  /** Throw when an image element's data is missing or unsupported and the board has no such file yet. */
  readonly strict?: boolean;
}

/**
 * Moves an image element's inline data into the blob store and references it from `board`. Returns the element
 * without `customData.agentFile` (other customData and `fileId` kept). Non-image elements come back unchanged.
 */
export function detachMedia<T extends object>(
  element: T,
  blobs: BlobStore,
  board: string,
  opts: DetachOptions = {},
): T {
  const item = element as Media;
  if (item.type !== "image" || typeof item.fileId !== "string" || !item.fileId) return withoutAgentFile(element);
  const fileId = item.fileId;
  const file =
    attachment(element) ??
    (opts.files && typeof opts.files === "object" && Object.hasOwn(opts.files, fileId)
      ? attachment({
          type: "image",
          fileId,
          customData: { agentFile: (opts.files as Record<string, unknown>)[fileId] },
        })
      : undefined);
  if (file) {
    const { bytes, mime } = decodeDataURL(file.dataURL);
    const blob = blobs.put(bytes, mime);
    const current = blobs.file(board, fileId);
    if (current?.hash !== blob.hash)
      blobs.attach(board, fileId, blob.hash, Number.isFinite(file.created) ? file.created : Date.now());
  } else if (opts.strict && !blobs.file(board, fileId)) {
    throw new BlobError(`Missing or unsupported raster attachment: ${fileId}`, 400);
  }
  return withoutAgentFile(element);
}

// Cache only immutable encoded content. The mapping is checked on every read.
const encoded = new WeakMap<BlobStore, Map<string, string>>();
const maxEncoded = 16 * 1024 * 1024;

/** The legacy inline entry `{id, dataURL, mimeType, created}` for a board's file, or undefined. */
export function fileEntry(blobs: BlobStore, board: string, fileId: string, snapshot?: string): Attachment | undefined {
  const ref: FileRef | null =
    snapshot === undefined ? blobs.file(board, fileId) : blobs.snapshotFile(board, snapshot, fileId);
  if (!ref) return;
  const cache = encoded.get(blobs) ?? new Map<string, string>();
  encoded.set(blobs, cache);
  let dataURL = cache.get(ref.hash);
  if (!dataURL) {
    const bytes = blobs.get(ref.hash);
    if (!bytes) return;
    dataURL = encodeDataURL(bytes, ref.mime);
    if (dataURL.length <= maxEncoded) {
      let size = dataURL.length;
      for (const value of cache.values()) size += value.length;
      for (const [key, value] of cache) {
        if (size <= maxEncoded && cache.size < 256) break;
        cache.delete(key);
        size -= value.length;
      }
      cache.set(ref.hash, dataURL);
    }
  }
  return { id: fileId, dataURL, mimeType: ref.mime, created: ref.createdAt };
}

/** The element with `customData.agentFile` rebuilt from the blob store (unchanged when there is no such file). */
export function attachMedia<T extends object>(element: T, blobs: BlobStore, board: string, snapshot?: string): T {
  const item = element as Media;
  if (item.type !== "image" || typeof item.fileId !== "string" || !item.fileId) return element;
  const file = fileEntry(blobs, board, item.fileId, snapshot);
  return file ? { ...element, customData: { ...item.customData, agentFile: file } } : element;
}

/** The portable `files` dictionary for a board's image elements (for .excalidraw export). */
export function filesOf(elements: readonly object[], blobs: BlobStore, board: string): Record<string, Attachment> {
  const out: Record<string, Attachment> = {};
  for (const el of elements) {
    const id = (el as Media).fileId;
    if ((el as Media).type !== "image" || typeof id !== "string" || Object.hasOwn(out, id)) continue;
    const file = fileEntry(blobs, board, id);
    if (file) out[id] = file;
  }
  return out;
}

// Legacy scene and portable file adapters.
export function collectFiles(elements: readonly object[]): Record<string, Attachment> {
  return Object.fromEntries(
    elements.flatMap((el) => {
      const file = attachment(el);
      return file ? [[file.id, file]] : [];
    }),
  );
}
export function attachFiles<T extends object>(elements: readonly T[], files: unknown, strict = false): T[] {
  return elements.map((el) => {
    const item = el as Media;
    if (item?.type !== "image" || typeof item.fileId !== "string" || !item.fileId || attachment(item)) return el;
    const file =
      files && typeof files === "object" && Object.hasOwn(files, item.fileId)
        ? (files as Record<string, unknown>)[item.fileId]
        : undefined;
    const next = { ...el, customData: { ...item.customData, agentFile: file } };
    if (attachment(next)) return next;
    if (strict) throw Error("Missing or unsupported raster attachment: " + item.fileId);
    return el;
  });
}
export function portable(el: object) {
  const item = el as Media;
  if (!attachment(item)) return el;
  const { agentFile: _file, ...customData } = item.customData!;
  return { ...el, customData };
}

/** fileId -> inline attachment, from the raw elements and the scene's `files` (fallback for detachMedia). */
export function inlineFilesOf(raw: Iterable<object>, files?: object): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(files ?? {}) };
  for (const el of raw) {
    const m = el as Media;
    const file = m.customData?.agentFile;
    if (m.type === "image" && typeof m.fileId === "string" && file && typeof file === "object") out[m.fileId] = file;
  }
  return out;
}
