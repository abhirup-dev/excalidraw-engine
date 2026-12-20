import { BoardError } from "../board/store.ts";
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

// Only request failures are client errors. A bad stored receipt or snapshot is a server failure.
export function invalidRequest(error: z.ZodError) {
  const issue = error.issues[0];
  return new BoardError(issue ? [...issue.path, issue.message].join(" ") : "Invalid request");
}

export function parseRequest<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw invalidRequest(parsed.error);
  return parsed.data;
}
