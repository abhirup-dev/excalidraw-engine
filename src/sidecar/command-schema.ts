import { z } from "zod";
import { epoch, revision, transactionId } from "../protocol/fields-schema.ts";

// Parse only the envelope. Action fields and upstream element extensions pass through unchanged.
const flag = z.boolean({ error: "must be boolean" }).optional();
export const commandSchema = z.looseObject(
  {
    force: flag,
    dryRun: flag,
    shorthand: flag,
    id: transactionId,
    ifRev: revision.optional(),
    ifEpoch: epoch.optional(),
  },
  { error: "Expected a JSON object" },
);

export type CommandBody = z.infer<typeof commandSchema>;
