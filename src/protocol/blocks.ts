// Diagram blocks (docs/PLATFORM-PROPOSAL.md section 2.2): Mermaid source compiled into editable elements. The block
// keeps the source, its position and the ids of the elements it generated (each prefixed `<block id>:`).

import { z } from "zod";
export type DiagramBlock = Readonly<z.infer<typeof diagramBlockSchema>>;

export const MAX_BLOCK_SOURCE = 50_000;

export const isBlockId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id);

const sourceError = `non-empty text up to ${MAX_BLOCK_SOURCE} characters`;
export const diagramBlockSchema = z
  .object({
    id: z.string().refine(isBlockId),
    source: z.string({ error: sourceError }).max(MAX_BLOCK_SOURCE, sourceError).regex(/\S/, sourceError),
    x: z.number(),
    y: z.number(),
    members: z.array(z.string()).min(1).readonly(),
  })
  .refine(
    ({ id, members }) => new Set(members).size === members.length && members.every((m) => m.startsWith(id + ":")),
    { path: ["members"], error: "unique ids, each prefixed with the block id and a colon" },
  );

export function blockProblems(value: unknown): string[] {
  const result = diagramBlockSchema.safeParse(value);
  return result.success
    ? []
    : result.error.issues.map(({ path, message }) =>
        path.length ? String(path[0]) + ": " + message : "not an object",
      );
}
