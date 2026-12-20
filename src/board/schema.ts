// Standard Zod 4 structural checks for raw board elements, saved state, diagram blocks and patch payloads.
// Keeps upstream extensions and agent shorthand intact; domain uniqueness and ownership checks stay in the store.
import { z } from "zod";
import { CREATABLE_TYPES } from "../protocol/index.ts";

const CREATABLE_TYPE_SET: ReadonlySet<string> = new Set(CREATABLE_TYPES);
const finiteNumber = z.number().finite();
const nonEmptyString = z.string().min(1);
const creatableType = z.string().refine((type) => CREATABLE_TYPE_SET.has(type));

export const plainObjectSchema = z.looseObject({});
export const unknownArraySchema = z.array(z.unknown());

export const createBoardElementSchema = z.looseObject({
  type: creatableType,
  x: finiteNumber,
  y: finiteNumber,
  width: finiteNumber.optional(),
  height: finiteNumber.optional(),
  id: z.string().optional(),
});

export const updateBoardElementSchema = createBoardElementSchema.partial();

export const savedElementSchema = z.looseObject({
  id: nonEmptyString,
  type: nonEmptyString,
  x: finiteNumber,
  y: finiteNumber,
  width: finiteNumber.nullish(),
  height: finiteNumber.nullish(),
});

export { diagramBlockSchema } from "../protocol/blocks.ts";

export const savedSnapshotSchema = z.object({
  name: nonEmptyString,
  createdAt: z.string(),
  elements: z.unknown(),
  blocks: z.unknown().optional(),
});

export const patchEnvelopeSchema = z.looseObject({
  create: unknownArraySchema.optional(),
  update: unknownArraySchema.optional(),
  delete: unknownArraySchema.optional(),
});

export const patchUpdateEntrySchema = z
  .looseObject({
    id: nonEmptyString,
    set: z.unknown().optional(),
  })
  .superRefine((entry, ctx) => {
    if (entry.set === undefined) return;
    if (Object.keys(entry).some((key) => key !== "id" && key !== "set")) {
      ctx.addIssue({ code: "custom", path: ["set"], message: "Use direct fields or set" });
    }
  });

export const patchDeleteIdSchema = nonEmptyString;
