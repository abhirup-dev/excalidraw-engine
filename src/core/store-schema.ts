// Validation for JSON blobs that cross persisted-data boundaries. Trusted SQLite row hot paths stay in store.ts.
import { z } from "zod";
import { diagramBlockSchema as persistedBlock } from "../protocol/blocks.ts";
import { canonicalElementSchema as persistedElement } from "../protocol/elements.ts";

export const snapshotContentSchema = z.object({
  elements: z.array(persistedElement),
  blocks: z.array(persistedBlock),
});

const actorSchema = z.looseObject({ kind: z.string().optional() });
const objectSchema = z.record(z.string(), z.unknown());

// Discussion receipts and board transactions have different payloads.
const ackSchema = z
  .object({
    elements: z.array(persistedElement).optional(),
    blocks: z.array(z.object({ id: z.string(), block: persistedBlock.nullable() })).optional(),
  })
  .passthrough();

export const txRecordSchema = z.object({
  board: z.string(),
  rev: z.number().int().nonnegative(),
  epoch: z.string(),
  client: z.string(),
  txId: z.string(),
  actor: actorSchema,
  at: z.number().finite(),
  summary: objectSchema,
  ack: ackSchema,
});

export const txAuditRecordSchema = txRecordSchema.omit({ ack: true });

export function decodeTxRecord(value: unknown) {
  return txRecordSchema.parse(value);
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
