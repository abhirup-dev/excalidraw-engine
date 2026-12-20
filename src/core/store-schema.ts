// Validation for JSON blobs that cross persisted-data boundaries. Trusted SQLite row hot paths stay in store.ts.
import { actorSchema, blockChanges, resultsSchema } from "../protocol/v2.ts";
import { revision } from "../protocol/fields-schema.ts";
import { z } from "zod";
import { diagramBlockSchema as persistedBlock } from "../protocol/blocks.ts";
import { canonicalElementSchema as persistedElement } from "../protocol/elements.ts";

export const snapshotContentSchema = z.object({
  elements: z.array(persistedElement),
  blocks: z.array(persistedBlock),
});

const ackSchema = z.object({
  rev: revision,
  results: resultsSchema,
  elements: z.array(persistedElement).readonly(),
  blocks: blockChanges.readonly().optional(),
});
export const txRecordSchema = z.object({
  board: z.string(),
  rev: revision,
  epoch: z.string(),
  client: z.string(),
  txId: z.string(),
  actor: actorSchema,
  at: z.number().finite(),
  summary: z.record(z.string(), z.unknown()),
  ack: ackSchema,
});

export const txAuditRecordSchema = txRecordSchema.omit({ ack: true });

export function decodeTxRecord(value: unknown) {
  const record = txRecordSchema.parse(value);
  if (record.rev !== record.ack.rev) throw Error("Receipt revision mismatch");
  return record;
}

export function decodeTxAuditRecord(value: unknown) {
  return txAuditRecordSchema.parse(value);
}

export function decodeSnapshotContent(value: unknown) {
  return snapshotContentSchema.parse(value);
}

export function decodePersistedBlock(value: unknown) {
  return persistedBlock.parse(value);
}
