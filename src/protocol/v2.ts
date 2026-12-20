// Sync protocol v2 (docs/PROTOCOL-v2.md, docs/PLATFORM-PROPOSAL.md section 2.3): message types, limits, error codes
// and validators for both directions. The engine validates client messages in socket-schema.ts; clients validate
// what the engine sends (`serverMessageProblems`).
import { authorSchema, messageSchema, threadSchema } from "./comments.ts";
import { z } from "zod";
import { revision, epoch, wireId } from "./fields-schema.ts";
import { diagramBlockSchema, type DiagramBlock, isBlockId } from "./blocks.ts";
import { type CanonicalElement, canonicalElementSchema, isBoardId } from "./elements.ts";
import { type Actor, OP_STATUSES, type Op, type OpResult } from "./ops.ts";

export const PROTOCOL_VERSION = 2;
/** The oldest protocol this build speaks. */
export const MIN_PROTOCOL_VERSION = 2;

// Limits (section 2.3).
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const SNAPSHOT_PART_ELEMENTS = 500;
export const AUTH_TIMEOUT_MS = 10_000;
export const PING_INTERVAL_MS = 15_000;
export { MAX_ID_LENGTH } from "./fields.ts";
export const MAX_CAPS = 32;
export const MAX_PRESENCE_IDS = 1000;

/** Optional features a client can ask for in `hello`. Unknown caps are ignored, not rejected. */
export const CAPS = ["paints", "server-undo", "presence"] as const;
export type Cap = (typeof CAPS)[number];

export type Role = "owner" | "edit" | "comment" | "view";
export const ROLES: readonly Role[] = ["owner", "edit", "comment", "view"];

/** Connection-level errors (`error` messages). The server closes the socket after sending one. */
export type ErrorCode =
  | "protocol_unsupported"
  | "bad_message"
  | "too_large"
  | "hello_required"
  | "unauthorized"
  | "not_found"
  | "invalid_board"
  | "not_subscribed"
  | "backpressure"
  | "internal";
export const ERROR_CODES: readonly ErrorCode[] = [
  "protocol_unsupported",
  "bad_message",
  "too_large",
  "hello_required",
  "unauthorized",
  "not_found",
  "invalid_board",
  "not_subscribed",
  "backpressure",
  "internal",
];

/**
 * Why a transaction was refused (nothing applied). `invalid`, `too_large`, `forbidden` and `not_found` are final;
 * `precondition_failed` (ifRev mismatch) needs the client to rebase; `unavailable` and `internal` may be retried.
 */
export type NackCode =
  | "invalid"
  | "precondition_failed"
  | "not_found"
  | "too_large"
  | "forbidden"
  | "unavailable"
  | "internal";
export const NACK_CODES: readonly NackCode[] = [
  "invalid",
  "precondition_failed",
  "not_found",
  "too_large",
  "forbidden",
  "unavailable",
  "internal",
];
export const RETRYABLE_NACKS: ReadonlySet<NackCode> = new Set(["unavailable", "internal"]);

export interface ClientInfo {
  /** Stable per install (an outbox survives restarts under it). */
  readonly id: string;
  /** e.g. web, herdr, android, mac, cli, agent. */
  readonly kind: string;
  readonly name?: string;
  readonly version?: string;
}

/** Where a subscriber's copy stands: resume from here when the epoch still matches. */
export interface Since {
  readonly epoch: string;
  readonly rev: number;
}

/** An image file a board references (bytes are fetched from /b/<board>/files/<fileId>, never sent inline). */
export interface FileInfo {
  readonly hash: string;
  readonly mime: string;
  readonly size: number;
}

/** A block change in a delta or ack: the block, or null when it was deleted. */
export interface BlockChange {
  readonly id: string;
  readonly block: DiagramBlock | null;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Viewport extends Point {
  readonly zoom: number;
}

/** What a client shares about itself on a board. Not stored, no revision. */
export interface PresenceState {
  readonly cursor?: Point | null;
  readonly selection?: readonly string[];
  readonly editing?: readonly string[];
  readonly viewport?: Viewport | null;
}

export const historySkipSchema = z.object({ direction: z.enum(["undo", "redo"]), guard: wireId }).readonly();
export type HistorySkip = z.infer<typeof historySkipSchema>;

// Client to server.
export type ClientMessage =
  | {
      readonly type: "hello";
      readonly protocol: number;
      readonly client: ClientInfo;
      readonly token?: string;
      readonly caps?: readonly string[];
    }
  | { readonly type: "sub"; readonly create?: boolean; readonly board: string; readonly since?: Since }
  | { readonly type: "unsub"; readonly board: string }
  | {
      readonly type: "tx";
      readonly board: string;
      readonly id: string;
      readonly ops: readonly Op[];
      readonly ifRev?: number;
      /** Transactions with the same group undo together (server-undo clients). */
      readonly undoGroup?: string;
    }
  | ({ readonly type: "presence"; readonly board: string } & PresenceState)
  | { readonly type: "undo" | "redo"; readonly board: string }
  | ({ readonly type: "history.skip"; readonly board: string } & HistorySkip)
  | { readonly type: "ping" | "pong"; readonly t?: number };

// Server to client.
export type ServerMessage =
  | {
      readonly type: "welcome";
      readonly protocol: number;
      readonly server: { readonly version: string; readonly instance: string };
      readonly session: string;
      readonly role: Role;
      readonly caps: readonly string[];
    }
  | {
      readonly type: "error";
      readonly code: ErrorCode;
      readonly message: string;
      /** For protocol_unsupported: the versions this server speaks. */
      readonly min?: number;
      readonly max?: number;
      /** The board the error is about, when it is about one. */
      readonly board?: string;
    }
  | {
      readonly type: "snapshot";
      readonly board: string;
      readonly epoch: string;
      readonly rev: number;
      /** 1-based; the client applies the snapshot once part === parts arrived. */
      readonly part: number;
      readonly parts: number;
      readonly elements: readonly CanonicalElement[];
      readonly blocks: readonly DiagramBlock[];
      readonly files: Readonly<Record<string, FileInfo>>;
      readonly comments: readonly unknown[];
    }
  | {
      readonly type: "delta";
      readonly board: string;
      readonly rev: number;
      /**
       * The revision this delta applies on top of. A live delta has from = rev - 1 and names its transaction; a
       * resume delta (sub with since) combines everything after `since.rev` and has tx null.
       */
      readonly from: number;
      readonly tx: { readonly id: string; readonly client: string; readonly actor: Actor } | null;
      readonly elements: readonly CanonicalElement[];
      readonly blocks: readonly BlockChange[];
      readonly files: Readonly<Record<string, FileInfo>>;
      readonly comments: readonly unknown[];
    }
  | {
      readonly type: "ack";
      readonly board: string;
      readonly id: string;
      readonly rev: number;
      readonly results: readonly OpResult[];
      /** The final state of every element the transaction changed. */
      readonly elements: readonly CanonicalElement[];
      readonly blocks: readonly BlockChange[];
      /** A resend of a committed transaction: the stored ack, nothing applied again. */
      readonly duplicate?: boolean;
    }
  | {
      readonly type: "nack";
      readonly board: string;
      readonly id: string;
      readonly code: NackCode;
      readonly message: string;
      readonly retryable: boolean;
      /** The board's current revision, when known (precondition_failed always has it). */
      readonly rev?: number;
    }
  | ({
      readonly type: "presence";
      readonly board: string;
      readonly session: string;
      readonly client: ClientInfo;
      /** The session left the board; drop its presence. */
      readonly left?: boolean;
    } & PresenceState)
  | { readonly type: "camera"; readonly board: string; readonly [key: string]: unknown }
  | {
      readonly type: "history";
      readonly board: string;
      readonly canUndo: boolean;
      readonly canRedo: boolean;
      /** Ids this undo or redo deleted although another client had changed them since. */
      readonly conflict?: readonly string[];
      /** Why the history request failed. The step stays available. */
      readonly error?: string;
      /** A guard for explicitly skipping the oversized step just refused. */
      readonly skip?: HistorySkip;
    }
  | { readonly type: "ping" | "pong"; readonly t?: number };

export type ClientMessageType = ClientMessage["type"];
export type ServerMessageType = ServerMessage["type"];

export const boardId = z.string().refine(isBoardId, "Expected a board id");
const finite = z.number();
const point = z.looseObject({ x: finite, y: finite });
const viewport = z.looseObject({ x: finite, y: finite, zoom: finite.gt(0) });
export const clientInfo = z.looseObject({
  id: wireId,
  kind: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  name: z.string().max(200).optional(),
  version: z.string().max(100).optional(),
});
export const presence = {
  cursor: point.nullable().optional(),
  selection: z.array(wireId).max(MAX_PRESENCE_IDS).optional(),
  editing: z.array(wireId).max(MAX_PRESENCE_IDS).optional(),
  viewport: viewport.nullable().optional(),
};

const files = z.record(z.string(), z.object({ hash: z.string().max(64), mime: z.string().max(100), size: revision }));
export const blockChanges = z.array(
  z.object({ id: z.string().refine(isBlockId), block: diagramBlockSchema.nullable() }),
);
const elements = z.array(canonicalElementSchema);
// Readers tolerate additive server fields. Comment writes keep their strict schemas.
const serverMessage = z.object({ ...messageSchema.shape, author: z.object(authorSchema.shape).exactOptional() });
const serverThread = z.object({ ...threadSchema.shape, messages: z.array(serverMessage).min(1) });
const comments = z.array(z.union([serverThread, z.object({ id: z.string().min(1), deleted: z.literal(true) })]));
export const actorSchema = z.object({
  kind: z.string(),
  name: z.string().exactOptional(),
  tailscale: z.string().exactOptional(),
});
const tx = z.object({ id: wireId, client: z.string(), actor: actorSchema }).nullable();
const snapshot = z
  .object({
    type: z.literal("snapshot"),
    board: boardId,
    epoch,
    rev: revision,
    part: z.int().positive(),
    parts: z.int().positive(),
    elements: elements.max(SNAPSHOT_PART_ELEMENTS, `at most ${SNAPSHOT_PART_ELEMENTS} per message`),
    blocks: z.array(diagramBlockSchema),
    files,
    comments,
  })
  .refine((m) => m.part <= m.parts, { path: ["part"], error: "expected 1..parts" });
const delta = z
  .object({
    type: z.literal("delta"),
    board: boardId,
    rev: revision,
    from: revision,
    tx,
    elements,
    blocks: blockChanges,
    files,
    comments,
  })
  .refine((m) => m.from <= m.rev, { path: ["from"], error: "expected from <= rev" })
  .refine((m) => m.tx === null || m.from === m.rev - 1, { path: ["from"], error: "a live delta has from = rev - 1" });

export const resultsSchema = z
  .array(
    z.object({
      id: z.string(),
      status: z.enum(OP_STATUSES),
      overwrote: z.array(z.string()).readonly().exactOptional(),
    }),
  )
  .readonly();
export const serverMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    protocol: z.int(),
    server: z.object({ version: z.string().max(100), instance: wireId }),
    session: wireId,
    role: z.enum(ROLES),
    caps: z.array(z.string()),
  }),
  z.object({
    type: z.literal("error"),
    code: z.enum(ERROR_CODES),
    message: z.string(),
    board: boardId.optional(),
    min: z.int().optional(),
    max: z.int().optional(),
  }),
  snapshot,
  delta,
  z.object({
    type: z.literal("ack"),
    board: boardId,
    id: wireId,
    rev: revision,
    elements,
    blocks: blockChanges,
    results: resultsSchema,
    duplicate: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("nack"),
    board: boardId,
    id: wireId,
    code: z.enum(NACK_CODES),
    message: z.string(),
    retryable: z.boolean(),
    rev: revision.optional(),
  }),
  z.object({
    type: z.literal("presence"),
    board: boardId,
    session: wireId,
    client: clientInfo,
    left: z.boolean().optional(),
    ...presence,
  }),
  z.looseObject({ type: z.literal("camera"), board: boardId }),
  z.object({
    type: z.literal("history"),
    board: boardId,
    canUndo: z.boolean(),
    canRedo: z.boolean(),
    conflict: z.array(wireId).optional(),
    error: z.string().optional(),
    skip: historySkipSchema.optional(),
  }),
  z.object({ type: z.literal("ping"), t: finite.optional() }),
  z.object({ type: z.literal("pong"), t: finite.optional() }),
]);

export const SERVER_MESSAGE_TYPES: readonly string[] = serverMessageSchema.options.map((m) => m.shape.type.value);

/** The caller keeps the original message including extensions. */
export function messageProblems(schema: z.ZodType, value: unknown): string[] {
  const result = schema.safeParse(value);
  if (result.success) return [];
  return result.error.issues.map((issue) => {
    if (issue.code === "invalid_union" && issue.path[0] === "type")
      return "type: unknown message type " + JSON.stringify((value as { type?: unknown }).type);
    const path = issue.path
      .map((k, i) => (typeof k === "number" ? "[" + k + "]" : (i ? "." : "") + String(k)))
      .join("");
    return path ? path + ": " + issue.message : "expected a JSON object";
  });
}
export const serverMessageProblems = (value: unknown) => messageProblems(serverMessageSchema, value);

/** Splits a board's elements into snapshot parts of at most SNAPSHOT_PART_ELEMENTS (at least one part). */
export function snapshotParts<T>(elements: readonly T[], size = SNAPSHOT_PART_ELEMENTS): T[][] {
  const parts: T[][] = [];
  for (let i = 0; i < elements.length; i += size) parts.push(elements.slice(i, i + size));
  return parts.length ? parts : [[]];
}
