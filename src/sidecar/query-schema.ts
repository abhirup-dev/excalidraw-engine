import { parseRequest } from "./command-schema.ts";
import { z } from "zod";

const nonempty = z.string().refine((value) => !!value.trim(), "Expected a nonempty identifier");
const nonnegativeIntegerText = z
  .string()
  .regex(/^\d+$/, "Expected a nonnegative integer")
  .refine((value) => Number.isSafeInteger(Number(value)), "Expected a nonnegative integer")
  .transform(Number);

export const auditQuery = z.object({
  after: nonnegativeIntegerText.default(0),
  limit: nonnegativeIntegerText.pipe(z.int().min(1).max(1000)).default(100),
});
const bound = z.string().trim().min(1).transform(Number).pipe(z.number()).optional();
export const querySchemas = {
  get: z.object({ id: nonempty }),
  changes: z.object({ since: nonnegativeIntegerText, epoch: z.string().optional() }),
  wait: z.object({
    since: nonnegativeIntegerText,
    timeout: nonnegativeIntegerText.pipe(z.int().max(60000, "exceeds 60000 ms")).default(30000),
    epoch: z.string().optional(),
  }),
  export: z.object({ portable: z.enum(["0", "1"]).optional() }),
  blocks: z.object({ target: z.string().optional() }),
  snapshots: z.object({ name: z.string().optional() }),
  // Search intentionally accepts arbitrary field names and values for exact matching.
  search: z
    .object({
      type: z.string().optional(),
      x_min: bound,
      x_max: bound,
      y_min: bound,
      y_max: bound,
    })
    .passthrough(),
} as const;

export type QueryName = keyof typeof querySchemas;
export type QueryValue<K extends QueryName> = z.infer<(typeof querySchemas)[K]>;

export function parseQuery<K extends QueryName>(name: K, query: URLSearchParams): QueryValue<K> {
  const value: Record<string, string> = Object.create(null);
  query.forEach((entry, key) => {
    if (!Object.hasOwn(value, key)) value[key] = entry;
  });
  return parseRequest(querySchemas[name], value) as QueryValue<K>;
}
