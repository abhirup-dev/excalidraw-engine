// Server-only WebSocket ingress validation. Keep this module out of client/mobile imports.
import { z } from "zod";
import { epoch, revision, transactionId, wireId } from "./fields-schema.ts";

import type { ClientMessage } from "./v2.ts";
import {
  MAX_CAPS,
  MAX_MESSAGE_BYTES,
  boardId,
  clientInfo,
  historySkipSchema,
  presence,
  messageProblems,
} from "./v2.ts";

const since = z.looseObject({ epoch, rev: revision });

/** Zod 4 schema for client-to-server WebSocket message envelopes. Transaction ops are intentionally opaque here. */
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("hello"),
    protocol: z.int(),
    client: clientInfo,
    token: z.string().max(1000).optional(),
    caps: z.array(z.string().max(64)).max(MAX_CAPS).optional(),
  }),
  z.looseObject({ type: z.literal("sub"), create: z.boolean().optional(), board: boardId, since: since.optional() }),
  z.looseObject({ type: z.literal("unsub"), board: boardId }),
  z.looseObject({
    type: z.literal("tx"),
    board: boardId,
    id: transactionId,
    ops: z.array(z.unknown()).min(1),
    ifRev: revision.optional(),
    undoGroup: wireId.optional(),
  }),
  z.looseObject({ type: z.literal("presence"), board: boardId, ...presence }),
  z.looseObject({ type: z.literal("undo"), board: boardId }),
  z.looseObject({ type: z.literal("redo"), board: boardId }),
  z.looseObject({ type: z.literal("history.skip"), board: boardId, ...historySkipSchema.unwrap().shape }),
  z.looseObject({ type: z.literal("ping"), t: z.number().optional() }),
  z.looseObject({ type: z.literal("pong"), t: z.number().optional() }),
]);

export type Parsed =
  | { readonly ok: true; readonly msg: ClientMessage }
  | { readonly ok: false; readonly code: "bad_message" | "too_large"; readonly message: string };

export function clientMessageProblems(value: unknown): string[] {
  return messageProblems(clientMessageSchema, value);
}

/**
 * Parses and validates one client frame. Byte limits are checked before JSON parsing. Transaction ops are left to
 * engine domain validation so invalid or oversized tx bodies receive per-transaction nacks.
 */
export function parseClientMessage(data: string | ArrayBuffer | Uint8Array): Parsed {
  const bytes =
    typeof data !== "string"
      ? data.byteLength
      : data.length <= MAX_MESSAGE_BYTES / 3
        ? data.length
        : new TextEncoder().encode(data).byteLength;
  if (bytes > MAX_MESSAGE_BYTES)
    return { ok: false, code: "too_large", message: `messages are limited to ${MAX_MESSAGE_BYTES} bytes` };
  let value: unknown;
  try {
    value = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
  } catch {
    return { ok: false, code: "bad_message", message: "not JSON" };
  }
  const problems = clientMessageProblems(value);
  if (problems.length) return { ok: false, code: "bad_message", message: problems.join("; ") };
  return { ok: true, msg: value as ClientMessage };
}
