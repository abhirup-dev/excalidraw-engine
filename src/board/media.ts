// Keep each attachment with its element through patches, snapshots and undo.
// Portable Excalidraw files use a single top-level files dictionary instead.
import { type Attachment, attachment } from "../core/media.ts";

type Media = { type?: string; fileId?: string; customData?: Record<string, unknown> };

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
    if (item?.type !== "image" || !item.fileId || attachment(item)) return el;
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
