import { z } from "zod";
import { MAX_ID_LENGTH } from "../protocol/v2.ts";

// Parse only the envelope. Action fields and upstream element extensions pass through unchanged.
const flag = z.boolean({ error: "must be boolean" }).optional();
export const commandSchema = z.looseObject(
  {
    force: flag,
    dryRun: flag,
    shorthand: flag,
    id: z.string().max(MAX_ID_LENGTH).regex(/\S/, "Expected a nonempty identifier"),
    ifRev: z.int().nonnegative().optional(),
    ifEpoch: z.string().min(1).optional(),
  },
  { error: "Expected a JSON object" },
);
