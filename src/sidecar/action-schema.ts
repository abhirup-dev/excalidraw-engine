import { z } from "zod";
import { plainObjectSchema } from "../board/schema.ts";

// The command envelope is checked before queuing. Decode the action only if the
// edit actually runs, so a replay returns its receipt without redoing work.
const target = z.string().regex(/\S/, "Expected a nonempty identifier");
const coordinate = z.number({ error: "Expected finite coordinates" });
const move = z.object({ id: target, x: coordinate, y: coordinate });
const list = z.array(plainObjectSchema).min(1);

export const actions = {
  add: z
    .object({ element: plainObjectSchema.optional(), elements: list.optional() })
    .refine(
      (b) => (b.element === undefined) !== (b.elements === undefined),
      "Supply either element or a nonempty elements array",
    ),
  image: z.object({ element: plainObjectSchema }),
  update: z.object({ target, fields: plainObjectSchema }),
  delete: z.object({ target }),
  arrange: z.object({ moves: z.array(move, { error: "Expected moves" }).min(1, "Expected moves") }),
  restore: z.object({ name: target }),
  block: z.object({ target, action: z.enum(["put", "move", "detach", "remove"]).default("put") }),
  scene: z.object({ herdrDraw: z.object({ blocks: z.unknown().optional() }).optional() }),
};
