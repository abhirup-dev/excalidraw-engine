// Transport-independent shorthand edits. The caller owns the draft and commit boundary.
import { sniffMime } from "../core/blobs.ts";
import { attachFiles, attachment, decodeDataURL } from "../core/media.ts";
import { prepareElement, prepareUpdate } from "./prepare.ts";
import { BoardError, type Board } from "./store.ts";

type Fields = Record<string, unknown>;
export interface Patch {
  create?: Fields[];
  update?: Fields[];
  delete?: string[];
}
function fields(v: unknown): Fields {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new BoardError("Expected an object");
  return v as Fields;
}
export function applyPatch(
  draft: Board,
  patch: Patch,
  updateFields?: (fields: Fields, current: ReturnType<Board["get"]>) => Fields,
) {
  for (const part of [patch.create, patch.update, patch.delete])
    if (part !== undefined && !Array.isArray(part)) throw new BoardError("Expected an array of operations");
  const created = patch.create?.length ? draft.batch(patch.create.map((e) => prepareElement(fields(e)))) : [];
  const updated = (patch.update ?? []).map((entry) => {
    const { id, set, ...rest } = fields(entry);
    if (typeof id !== "string" || !id) throw new BoardError('Every update entry needs an "id"');
    if (set !== undefined && Object.keys(rest).length) throw new BoardError("Use direct fields or set");
    const current = draft.get(id);
    const prepared = prepareUpdate(set === undefined ? rest : fields(set), current.type, current);
    return draft.update(id, updateFields ? updateFields(prepared, current) : prepared);
  });
  for (const id of patch.delete ?? []) {
    if (typeof id !== "string" || !id) throw new BoardError("Expected a nonempty identifier");
    draft.remove(id);
  }
  return { created, updated };
}

export function portableElements(elements: unknown, files: unknown) {
  if (!Array.isArray(elements)) throw new BoardError("Expected elements");
  try {
    const attached = attachFiles(elements.map(fields), files, true);
    for (const el of attached) {
      if (el.type !== "image") continue;
      const file = attachment(el);
      if (!file || sniffMime(decodeDataURL(file.dataURL).bytes) !== file.mimeType)
        throw new BoardError("Invalid raster image: " + String(el.fileId));
    }
    return attached;
  } catch (e) {
    throw new BoardError(e instanceof Error ? e.message : String(e));
  }
}
