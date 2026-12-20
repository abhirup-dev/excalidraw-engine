import { z } from "zod";
import { cameraOptionsSchema } from "../src/board/render-schema.ts";
import { createBoardElementSchema, plainObjectSchema, updateBoardElementSchema } from "../src/board/schema.ts";
import { epoch, revision, transactionId } from "../src/protocol/fields-schema.ts";
import { opSchema } from "../src/protocol/ops.ts";
import { actions } from "../src/sidecar/action-schema.ts";

export const engineOrigin = z
  .url({ protocol: /^https?$/ })
  .transform((s) => new URL(s))
  .refine((url) => !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash);
const transaction = z.strictObject({
  id: transactionId.optional(),
  ifEpoch: epoch.optional(),
  ifRev: revision.optional(),
  ops: z.array(opSchema).min(1),
});
const scene = actions.scene.extend({
  elements: z.array(plainObjectSchema),
  blocks: z.unknown().optional(),
  files: z.unknown().optional(),
});

export function jsonFields(cmd: string, input: unknown) {
  switch (cmd) {
    case "add":
      return Array.isArray(input)
        ? { elements: z.array(createBoardElementSchema).min(1).parse(input) }
        : { element: createBoardElementSchema.parse(input) };
    case "image":
      return { element: createBoardElementSchema.extend({ type: z.literal("image") }).parse(input) };
    case "arrange":
      return actions.arrange.parse({ moves: input });
    case "apply":
      return transaction.parse(input);
    case "replace":
    case "import": {
      const { elements, blocks, herdrDraw, files } = scene.parse(input);
      return { elements, blocks: blocks ?? herdrDraw?.blocks, files };
    }
    case "camera":
      return cameraOptionsSchema.parse(input);
    case "update":
      return { fields: updateBoardElementSchema.parse(input) };
    default:
      throw Error("Missing JSON contract for " + cmd);
  }
}
