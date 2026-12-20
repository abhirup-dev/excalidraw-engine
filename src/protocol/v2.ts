// Sync protocol v2 (docs/PROTOCOL-v2.md, docs/PLATFORM-PROPOSAL.md section 2.3): message types, limits, error codes
// and validators for both directions. The engine validates what clients send (`parseClientMessage`); clients
// validate what the engine sends (`serverMessageProblems`). Validators return problems, never throw.
import { blockProblems, type DiagramBlock, isBlockId } from "./blocks.ts";
import { type CanonicalElement, elementProblems, isBoardId } from "./elements.ts";
import { type Actor, OP_STATUSES, type Op, type OpResult, opsProblem, tooManyOps } from "./ops.ts";

export const PROTOCOL_VERSION = 2;
/** The oldest protocol this build speaks. */
export const MIN_PROTOCOL_VERSION = 2;

// Limits (section 2.3).
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const SNAPSHOT_PART_ELEMENTS = 500;
export const AUTH_TIMEOUT_MS = 10_000;
export const PING_INTERVAL_MS = 15_000;
import { MAX_ID_LENGTH } from "./fields.ts";
export { MAX_ID_LENGTH };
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
      /** Why the requested undo or redo failed. The step stays available. */
      readonly error?: string;
    }
  | { readonly type: "ping" | "pong"; readonly t?: number };

export type ClientMessageType = ClientMessage["type"];
export type ServerMessageType = ServerMessage["type"];

// Validation helpers.
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ID_LENGTH;
const isRev = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isText = (v: unknown, max = 1000): v is string => typeof v === "string" && v.length <= max;
const idList = (v: unknown, max: number): boolean => Array.isArray(v) && v.length <= max && v.every(isId);

function boardProblem(m: Rec): string | null {
  return typeof m.board === "string" && isBoardId(m.board) ? null : "board: expected a board id";
}

function point(v: unknown, zoom: boolean): boolean {
  if (!isRec(v) || !isNum(v.x) || !isNum(v.y)) return false;
  return !zoom || (isNum(v.zoom) && (v.zoom as number) > 0);
}

function presenceProblems(m: Rec): string[] {
  const p: string[] = [];
  if (m.cursor !== undefined && m.cursor !== null && !point(m.cursor, false)) p.push("cursor: expected {x, y}");
  if (m.viewport !== undefined && m.viewport !== null && !point(m.viewport, true))
    p.push("viewport: expected {x, y, zoom > 0}");
  for (const k of ["selection", "editing"])
    if (m[k] !== undefined && !idList(m[k], MAX_PRESENCE_IDS)) p.push(`${k}: up to ${MAX_PRESENCE_IDS} element ids`);
  return p;
}

function clientInfoProblems(v: unknown, at: string): string[] {
  if (!isRec(v)) return [`${at}: expected an object`];
  const p: string[] = [];
  if (!isId(v.id)) p.push(`${at}.id: 1-${MAX_ID_LENGTH} characters`);
  if (typeof v.kind !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(v.kind))
    p.push(`${at}.kind: lowercase letters, digits or hyphens (up to 32)`);
  if (v.name !== undefined && !isText(v.name, 200)) p.push(`${at}.name: text up to 200 characters`);
  if (v.version !== undefined && !isText(v.version, 100)) p.push(`${at}.version: text up to 100 characters`);
  return p;
}

const sinceProblems = (v: unknown): string[] =>
  isRec(v) && isId(v.epoch) && isRev(v.rev) ? [] : ["since: expected {epoch, rev}"];

/** Problems with a client-to-server message (empty when valid). */
export function clientMessageProblems(value: unknown): string[] {
  if (!isRec(value)) return ["expected a JSON object"];
  const m = value;
  const board = () => {
    const b = boardProblem(m);
    return b ? [b] : [];
  };
  switch (m.type) {
    case "hello": {
      const p: string[] = [];
      if (!Number.isSafeInteger(m.protocol)) p.push("protocol: expected an integer");
      p.push(...clientInfoProblems(m.client, "client"));
      if (m.token !== undefined && !isText(m.token, 1000)) p.push("token: text up to 1000 characters");
      if (
        m.caps !== undefined &&
        !(Array.isArray(m.caps) && m.caps.length <= MAX_CAPS && m.caps.every((c) => isText(c, 64)))
      )
        p.push(`caps: up to ${MAX_CAPS} names`);
      return p;
    }
    case "sub":
      if (m.create !== undefined && typeof m.create !== "boolean") return ["create: expected boolean"];
      return [...board(), ...(m.since === undefined ? [] : sinceProblems(m.since))];
    case "unsub":
    case "undo":
    case "redo":
      return board();
    case "tx": {
      const p = board();
      if (!isId(m.id)) p.push(`id: 1-${MAX_ID_LENGTH} characters`);
      if (m.ifRev !== undefined && !isRev(m.ifRev)) p.push("ifRev: expected a non-negative integer");
      if (m.undoGroup !== undefined && !isId(m.undoGroup)) p.push(`undoGroup: 1-${MAX_ID_LENGTH} characters`);
      // Only the envelope: invalid ops (or too many) are answered with a nack for this tx id, not a closed socket.
      if (!Array.isArray(m.ops) || m.ops.length === 0) p.push("ops: expected a non-empty array");
      return p;
    }
    case "presence":
      return [...board(), ...presenceProblems(m)];
    case "ping":
    case "pong":
      return m.t === undefined || isNum(m.t) ? [] : ["t: expected a number"];
    default:
      return [`type: unknown message type ${JSON.stringify(m.type)}`];
  }
}

export type Parsed =
  | { readonly ok: true; readonly msg: ClientMessage }
  | { readonly ok: false; readonly code: "bad_message" | "too_large"; readonly message: string };

/**
 * Parses and validates one client frame. Over MAX_MESSAGE_BYTES is `too_large`; anything malformed or invalid is
 * `bad_message`. A tx is checked as an envelope only: its ops are validated when it is applied (`opsProblem`,
 * answered `nack invalid` or `nack too_large` against the tx id).
 */
export function parseClientMessage(data: string | ArrayBuffer | Uint8Array): Parsed {
  // Browser-safe byte count; a string of at most MAX/3 UTF-16 units cannot exceed the limit in UTF-8.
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

function elementsProblems(v: unknown, max = Infinity): string[] {
  if (!Array.isArray(v)) return ["elements: expected an array"];
  if (v.length > max) return [`elements: at most ${max} per message`];
  for (const [i, e] of v.entries()) {
    const p = elementProblems(e);
    if (p.length) return [`elements[${i}]: ${p.join("; ")}`];
  }
  return [];
}

function filesProblems(v: unknown): string[] {
  if (!isRec(v)) return ["files: expected an object"];
  for (const [id, f] of Object.entries(v))
    if (!isRec(f) || !isText(f.hash, 64) || !isText(f.mime, 100) || !isRev(f.size))
      return [`files.${id}: expected {hash, mime, size}`];
  return [];
}

function blockChangesProblems(v: unknown): string[] {
  if (!Array.isArray(v)) return ["blocks: expected an array"];
  for (const [i, c] of v.entries()) {
    if (!isRec(c) || !isBlockId(c.id)) return [`blocks[${i}]: expected {id, block}`];
    if (c.block !== null && blockProblems(c.block).length) return [`blocks[${i}].block: invalid block`];
  }
  return [];
}

function resultsProblems(v: unknown): string[] {
  if (!Array.isArray(v)) return ["results: expected an array"];
  for (const [i, r] of v.entries())
    if (!isRec(r) || typeof r.id !== "string" || !OP_STATUSES.includes(r.status as never))
      return [`results[${i}]: expected {status, id}`];
  return [];
}

/** Every server-to-client message type this protocol version defines. A client ignores types it does not know. */
export const SERVER_MESSAGE_TYPES: readonly string[] = [
  "welcome",
  "error",
  "snapshot",
  "delta",
  "ack",
  "nack",
  "presence",
  "camera",
  "history",
  "ping",
  "pong",
];

/**
 * Problems with a server-to-client message (empty when valid). Clients ignore unknown types (SERVER_MESSAGE_TYPES)
 * and resubscribe, with backoff, after an invalid message of a known type.
 */
export function serverMessageProblems(value: unknown): string[] {
  if (!isRec(value)) return ["expected a JSON object"];
  const m = value;
  const p: string[] = [];
  const board = () => {
    const b = boardProblem(m);
    if (b) p.push(b);
  };
  switch (m.type) {
    case "welcome":
      if (!Number.isSafeInteger(m.protocol)) p.push("protocol: expected an integer");
      if (!isRec(m.server) || !isText(m.server.version, 100) || !isId(m.server.instance))
        p.push("server: expected {version, instance}");
      if (!isId(m.session)) p.push("session: expected an id");
      if (!ROLES.includes(m.role as Role)) p.push(`role: one of ${ROLES.join(", ")}`);
      if (!Array.isArray(m.caps) || !m.caps.every((c) => typeof c === "string")) p.push("caps: expected a list");
      return p;
    case "error":
      if (!ERROR_CODES.includes(m.code as ErrorCode)) p.push("code: unknown error code");
      if (typeof m.message !== "string") p.push("message: expected text");
      if (m.board !== undefined) board();
      return p;
    case "snapshot":
      board();
      if (!isId(m.epoch)) p.push("epoch: expected an id");
      if (!isRev(m.rev)) p.push("rev: expected a non-negative integer");
      if (!Number.isSafeInteger(m.parts) || (m.parts as number) < 1) p.push("parts: expected a positive integer");
      if (!Number.isSafeInteger(m.part) || (m.part as number) < 1 || (m.part as number) > (m.parts as number))
        p.push("part: expected 1..parts");
      p.push(...elementsProblems(m.elements, SNAPSHOT_PART_ELEMENTS));
      if (!Array.isArray(m.blocks) || m.blocks.some((b) => blockProblems(b).length)) p.push("blocks: expected blocks");
      p.push(...filesProblems(m.files));
      if (!Array.isArray(m.comments)) p.push("comments: expected an array");
      return p;
    case "delta":
      board();
      // A live delta moves one revision; a resume delta (tx null) may be empty when nothing changed.
      if (!isRev(m.rev) || !isRev(m.from) || (m.from as number) > (m.rev as number))
        p.push("rev/from: expected integers with from <= rev");
      if (m.tx !== null) {
        const tx = m.tx;
        if (
          !isRec(tx) ||
          !isId(tx.id) ||
          typeof tx.client !== "string" ||
          !isRec(tx.actor) ||
          typeof tx.actor.kind !== "string"
        )
          p.push("tx: expected {id, client, actor} or null");
        else if ((m.from as number) !== (m.rev as number) - 1) p.push("from: a live delta has from = rev - 1");
      }
      p.push(...elementsProblems(m.elements), ...blockChangesProblems(m.blocks), ...filesProblems(m.files));
      if (!Array.isArray(m.comments)) p.push("comments: expected an array");
      return p;
    case "ack":
      board();
      if (!isId(m.id)) p.push("id: expected a tx id");
      if (!isRev(m.rev)) p.push("rev: expected a non-negative integer");
      p.push(...resultsProblems(m.results), ...elementsProblems(m.elements), ...blockChangesProblems(m.blocks));
      if (m.duplicate !== undefined && typeof m.duplicate !== "boolean") p.push("duplicate: expected a boolean");
      return p;
    case "nack":
      board();
      if (!isId(m.id)) p.push("id: expected a tx id");
      if (!NACK_CODES.includes(m.code as NackCode)) p.push("code: unknown nack code");
      if (typeof m.message !== "string") p.push("message: expected text");
      if (typeof m.retryable !== "boolean") p.push("retryable: expected a boolean");
      if (m.rev !== undefined && !isRev(m.rev)) p.push("rev: expected a non-negative integer");
      return p;
    case "presence":
      board();
      if (!isId(m.session)) p.push("session: expected an id");
      p.push(...clientInfoProblems(m.client, "client"), ...presenceProblems(m));
      return p;
    case "camera":
      board();
      return p;
    case "history":
      board();
      if (typeof m.canUndo !== "boolean" || typeof m.canRedo !== "boolean")
        p.push("canUndo/canRedo: expected booleans");
      if (m.conflict !== undefined && !(Array.isArray(m.conflict) && m.conflict.every(isId)))
        p.push("conflict: expected an array of ids");
      if (m.error !== undefined && typeof m.error !== "string") p.push("error: expected text");
      return p;
    case "ping":
    case "pong":
      return m.t === undefined || isNum(m.t) ? [] : ["t: expected a number"];
    default:
      return [`type: unknown message type ${JSON.stringify(m.type)}`];
  }
}

/** Splits a board's elements into snapshot parts of at most SNAPSHOT_PART_ELEMENTS (at least one part). */
export function snapshotParts<T>(elements: readonly T[], size = SNAPSHOT_PART_ELEMENTS): T[][] {
  const parts: T[][] = [];
  for (let i = 0; i < elements.length; i += size) parts.push(elements.slice(i, i + size));
  return parts.length ? parts : [[]];
}
