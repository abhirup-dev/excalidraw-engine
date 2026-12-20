import { z } from "zod";
import { diagramBlockSchema } from "../protocol/blocks.ts";
import { canonicalElementSchema } from "../protocol/elements.ts";
import { epoch, revision, transactionId } from "../protocol/fields-schema.ts";
import { blockChanges, boardId, resultsSchema } from "../protocol/v2.ts";
import { SIDECAR_SERVICE } from "./http.ts";
import { plainObjectSchema } from "./schema.ts";

const nonempty = z.string().min(1);

export const healthSchema = z.looseObject({
  service: z.literal(SIDECAR_SERVICE),
  agentApi: revision.min(1),
  protocol: z.looseObject({ min: revision.max(2), max: revision.min(2) }),
});

export const boardListSchema = z.object({
  boards: z.array(z.looseObject({ id: boardId, elements: revision, viewers: revision })),
  archived: z.array(boardId),
});

export const boardStatusSchema = z.looseObject({ board: boardId, epoch, rev: revision });

export const receiptSchema = boardStatusSchema.extend({
  type: z.literal("ack"),
  id: transactionId,
  results: resultsSchema,
  elements: z.array(canonicalElementSchema),
  blocks: blockChanges,
});

// The agent view adds shorthand to elements and can omit canonical element fields.
export const boardElementSchema = z.looseObject({ id: nonempty, type: nonempty });
export const boardElementsSchema = z.array(boardElementSchema);
export const diagramBlocksSchema = z.array(diagramBlockSchema);
export const blockStatusSchema = z.enum(["created", "updated", "moved", "unchanged"]);

export const snapshotInfoSchema = z.object({
  name: nonempty,
  elementCount: revision,
  createdAt: nonempty,
});
export const snapshotListSchema = z.array(snapshotInfoSchema);

export const imageSchema = z.looseObject({
  success: z.literal(true),
  format: z.enum(["png", "svg"]),
  data: nonempty,
  renderer: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  warnings: z.array(z.string()).optional(),
});

export const cameraSchema = z.looseObject({
  success: z.literal(true),
  subscribers: revision,
  shot: plainObjectSchema,
});
