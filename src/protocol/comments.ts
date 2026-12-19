export type Message = {
  author?: { kind?: string; name?: string; tailscale?: string };
  id: string;
  text: string;
  created: number;
  edited?: number;
  links: string[];
};
export type Thread = { id: string; ids: string[]; messages: Message[]; resolved: boolean; created: number };

export type Review = { threads: Thread[]; labels: Record<string, string> };
export function readReview(raw: string | null): Review {
  if (raw === null) return { threads: [], labels: {} };
  const data: Review = JSON.parse(raw);
  const strings = (x: string[]) => Array.isArray(x) && x.every((v) => typeof v === "string");
  if (
    !data.labels ||
    typeof data.labels !== "object" ||
    Array.isArray(data.labels) ||
    !Object.values(data.labels).every((v) => typeof v === "string") ||
    !Array.isArray(data.threads) ||
    !data.threads.every(
      (t) =>
        typeof t.id === "string" &&
        strings(t.ids) &&
        typeof t.resolved === "boolean" &&
        Number.isFinite(t.created) &&
        Array.isArray(t.messages) &&
        t.messages.length &&
        t.messages.every(
          (m) =>
            typeof m.id === "string" && typeof m.text === "string" && Number.isFinite(m.created) && strings(m.links),
        ),
    )
  )
    throw Error("Invalid comment data");
  return data;
}

/** A discussion has its own compare-and-swap version. A put includes all messages
 * in the affected thread so replies and their targets change atomically. */
export type CommentOp =
  | { op: "comment.put"; thread: Thread }
  | { op: "comment.delete"; id: string }
  | { op: "comment.resolve"; id: string; resolved: boolean };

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
  return readReview(JSON.stringify({ threads: [...threads.values()], labels }));
}
