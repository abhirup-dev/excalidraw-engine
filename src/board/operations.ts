// Transport-independent shorthand edits. The caller owns the draft and commit boundary.
import { sniffMime } from "../core/blobs.ts";
import { attachFiles, attachment, decodeDataURL } from "../core/media.ts";
import { prepareElement, prepareUpdate } from "./prepare.ts";
import {
  patchDeleteIdSchema,
  patchEnvelopeSchema,
  patchUpdateEntrySchema,
  plainObjectSchema,
  unknownArraySchema,
} from "./schema.ts";
import { BoardError, type Board } from "./store.ts";

type Fields = Record<string, unknown>;
export interface Patch {
  create?: Fields[];
  update?: Fields[];
  delete?: string[];
}
function fields(v: unknown): Fields {
  const result = plainObjectSchema.safeParse(v);
  if (!result.success) throw new BoardError("Expected an object");
  return result.data;
}
export function applyPatch(
  draft: Board,
  patch: Patch,
  updateFields?: (fields: Fields, current: ReturnType<Board["get"]>) => Fields,
) {
  const envelope = patchEnvelopeSchema.safeParse(patch);
  if (!envelope.success) {
    const field = envelope.error.issues[0]?.path[0];
    throw new BoardError(field ? "Expected an array of operations" : "Expected an object");
  }
  const { create: creates, update: updates, delete: deletes } = patch;
  const created = creates?.length ? draft.batch(creates.map((e) => prepareElement(fields(e)))) : [];
  const updated = (updates ?? []).map((entry) => {
    const entryFields = fields(entry);
    const parsed = patchUpdateEntrySchema.safeParse(entryFields);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new BoardError(issue?.path[0] === "set" ? issue.message : 'Every update entry needs an "id"');
    }
    const { id, set, ...rest } = parsed.data;
    const current = draft.get(id);
    const prepared = prepareUpdate(set === undefined ? rest : fields(set), current.type, current);
    return draft.update(id, updateFields ? updateFields(prepared, current) : prepared);
  });
  for (const id of deletes ?? []) {
    if (!patchDeleteIdSchema.safeParse(id).success) throw new BoardError("Expected a nonempty identifier");
    draft.remove(id);
  }
  return { created, updated };
}

export function portableElements(elements: unknown, files: unknown) {
  const array = unknownArraySchema.safeParse(elements);
  if (!array.success) throw new BoardError("Expected elements");
  try {
    const attached = attachFiles(array.data.map(fields), files, true);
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
