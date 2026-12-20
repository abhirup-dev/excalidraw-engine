import { z } from "zod";

export const authorSchema = z.strictObject({
  kind: z.string().exactOptional(),
  name: z.string().exactOptional(),
  tailscale: z.string().exactOptional(),
});

export const messageSchema = z.strictObject({
  author: authorSchema.exactOptional(),
  id: z.string().min(1),
  text: z.string(),
  created: z.number().finite(),
  edited: z.number().finite().exactOptional(),
  links: z.array(z.string()),
});

export const threadSchema = z.strictObject({
  id: z.string().min(1),
  ids: z.array(z.string()),
  messages: z.array(messageSchema).min(1),
  resolved: z.boolean(),
  created: z.number().finite(),
});

export const labelsSchema = z.record(z.string(), z.string());

export const commentOpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("comment.put"), thread: threadSchema }),
  z.strictObject({ op: z.literal("comment.delete"), id: z.string().min(1) }),
  z.strictObject({ op: z.literal("comment.resolve"), id: z.string().min(1), resolved: z.boolean() }),
]);

export const reviewSchema = z.object({ threads: z.array(threadSchema), labels: labelsSchema });
export type Message = z.infer<typeof messageSchema>;
export type Thread = z.infer<typeof threadSchema>;
export type Review = z.infer<typeof reviewSchema>;
export type CommentOp = z.infer<typeof commentOpSchema>;

export function readReview(raw: string | null): Review {
  if (raw === null) return { threads: [], labels: {} };
  const parsed = reviewSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw Error("Invalid comment data");
  return parsed.data;
}

export function commentDiff(before: Review, after: Review): CommentOp[] {
  const previous = new Map(before.threads.map((t) => [t.id, t]));
  const ops: CommentOp[] = [];
  for (const thread of after.threads) {
    const old = previous.get(thread.id);
    previous.delete(thread.id);
    if (old && JSON.stringify({ ...old, resolved: thread.resolved }) === JSON.stringify(thread)) {
      if (old.resolved !== thread.resolved)
        ops.push({ op: "comment.resolve", id: thread.id, resolved: thread.resolved });
    } else ops.push({ op: "comment.put", thread });
  }
  for (const id of previous.keys()) ops.push({ op: "comment.delete", id });
  return ops;
}

export function applyComments(before: Review, ops: readonly CommentOp[], labels: Review["labels"]): Review {
  const threads = new Map(before.threads.map((t) => [t.id, t]));
  for (const change of ops) {
    switch (change.op) {
      case "comment.put":
        threads.set(change.thread.id, change.thread);
        break;
      case "comment.delete":
        if (!threads.delete(change.id)) throw Error("Unknown thread");
        break;
      case "comment.resolve": {
        const thread = threads.get(change.id);
        if (!thread) throw Error("Unknown thread");
        threads.set(change.id, { ...thread, resolved: change.resolved });
        break;
      }
      default:
        throw Error("Unknown comment operation");
    }
  }
  return { threads: [...threads.values()], labels };
}
