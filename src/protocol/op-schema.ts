// Wire shape checks for operations. Domain validation for elements and blocks stays with their protocol helpers.
import { z } from "zod";
import { blockProblems, isBlockId } from "./blocks.ts";
import { elementProblems, SERVER_FIELDS } from "./elements.ts";

export const clockSchema = z.object({
  version: z.number().int().nonnegative(),
  nonce: z.number().int(),
});

export const PROTECTED_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "type",
  "version",
  "versionNonce",
  "isDeleted",
  ...SERVER_FIELDS,
]);

const idSchema = z.string().min(1);
const idsSchema = z.array(idSchema).min(1);
const setFieldsSchema = z.record(z.string(), z.unknown());

const setSchema = z
  .looseObject({
    op: z.literal("set"),
    id: idSchema,
    fields: setFieldsSchema,
    unset: z.array(idSchema).optional(),
    base: clockSchema.optional(),
    clock: clockSchema.optional(),
  })
  .superRefine((op, ctx) => {
    const fields = op.fields;
    const bad = Object.keys(fields).filter((key) => PROTECTED_FIELDS.has(key));
    if (bad.length) {
      ctx.addIssue({ code: "custom", message: `cannot set ${bad.join(", ")}` });
      return;
    }
    const undef = Object.entries(fields).filter(([, value]) => value === undefined);
    if (undef.length) {
      ctx.addIssue({
        code: "custom",
        message: `${undef.map(([key]) => key).join(", ")} undefined (remove fields with unset)`,
      });
      return;
    }
    const unset = op.unset ?? [];
    const locked = unset.filter((key) => PROTECTED_FIELDS.has(key));
    if (locked.length) {
      ctx.addIssue({ code: "custom", message: `cannot unset ${locked.join(", ")}` });
      return;
    }
    const both = unset.filter((key) => Object.hasOwn(fields, key));
    if (both.length) ctx.addIssue({ code: "custom", message: `${both.join(", ")} both set and unset` });
  });

export const opSchema = z.discriminatedUnion("op", [
  z.looseObject({ op: z.literal("create"), element: z.unknown() }).superRefine((op, ctx) => {
    const problems = elementProblems(op.element);
    if (problems.length) ctx.addIssue({ code: "custom", message: problems.join("; ") });
  }),
  setSchema,
  z.looseObject({ op: z.literal("delete"), ids: idsSchema }),
  z.looseObject({ op: z.literal("restore"), ids: idsSchema }),
  z.looseObject({ op: z.literal("block.put"), block: z.unknown() }).superRefine((op, ctx) => {
    const problems = blockProblems(op.block);
    if (problems.length) ctx.addIssue({ code: "custom", message: problems.join("; ") });
  }),
  z.looseObject({ op: z.literal("block.delete"), id: z.string().refine(isBlockId, { error: "id is not a block id" }) }),
  z.looseObject({ op: z.literal("snapshot.save"), name: z.string().min(1).max(200) }),
]);

/** First Zod issue used by the legacy diagnostic adapter. */
export function opSchemaProblem(value: unknown): string | null {
  const result = opSchema.safeParse(value);
  if (result.success) return null;
  const issue = result.error.issues[0];
  if (issue?.code === "custom" && "message" in issue) return issue.message;
  const field = issue?.path[0];
  const variant = value && typeof value === "object" ? (value as { op?: unknown }).op : undefined;
  if (variant === "set") {
    if (field === "id") return "id expected";
    if (field === "fields") return "fields expected an object";
    if (field === "unset") return "unset expected a list of field names";
    if (field === "base") return "base is not a clock";
    if (field === "clock") return "clock is not a clock";
  }
  if (variant === "delete" || variant === "restore") return "ids expected a non-empty list of strings";
  if (variant === "block.delete") return "id is not a block id";
  if (variant === "snapshot.save") return "name expected (up to 200 characters)";
  return issue?.message ?? "invalid operation";
}
