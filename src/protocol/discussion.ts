import { z } from "zod";
import { epoch, revision } from "./fields-schema.ts";
import { MAX_OPS } from "./ops.ts";

import { commentOpSchema, labelsSchema } from "./comments.ts";

export const commentOpsSchema = z.array(commentOpSchema).max(MAX_OPS).readonly();

export const discussionChangeSchema = z.object({
  version: revision,
  ops: commentOpsSchema,
  labels: labelsSchema,
});

export const discussionMessageSchema = discussionChangeSchema.strict().extend({
  epoch: epoch.exactOptional(),
  requestId: z.string().max(100),
});

export type DiscussionChange = z.infer<typeof discussionChangeSchema>;
export type DiscussionMessage = z.infer<typeof discussionMessageSchema>;

export const discussionReplySchema = z.object({
  review: z.object({ version: revision, epoch, value: z.string().nullable() }),
  accepted: z.string().optional(),
  rejected: z.string().optional(),
  error: z.string().optional(),
  conflict: z.boolean().optional(),
});
