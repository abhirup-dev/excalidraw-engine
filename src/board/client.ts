import type { Patch } from "./operations.ts";
import type { BoardElement, DiagramBlock } from "./store.ts";

/** The board did not answer (exit code 3). */
export class UnreachableError extends Error {}

export class BoardHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

interface Image {
  readonly format: "png" | "svg";
  readonly data: string;
  readonly renderer?: string;
  readonly width?: number;
  readonly height?: number;
  readonly warnings?: string[];
}

interface SnapshotInfo {
  readonly name: string;
  readonly elementCount: number;
  readonly createdAt: string;
}

type Body = Record<string, unknown>;
type Position = { x: number; y: number };
const record = (value: unknown): value is Body => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

const invalid = (action: string, field: string) =>
  new Error(`Invalid v2 ${action} response: missing or invalid ${field}`);
const unsupported = () => new Error("The running sidecar does not support the v2 board API. Upgrade the engine.");

function array<T>(value: unknown, action: string, field: string): T[] {
  if (!Array.isArray(value)) throw invalid(action, field);
  return value as T[];
}

async function request(url: string, body?: Body, signal?: AbortSignal): Promise<Body> {
  const uncertain = body === undefined ? "" : " Outcome unknown. Inspect the board before retrying.";
  let res: Response;
  try {
    res = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      redirect: "manual",
      ...(signal ? { signal } : {}),
      headers: { "content-type": "application/json", "x-client-id": "cli" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (e) {
    throw new UnreachableError(`Board at ${url} is unreachable (${e instanceof Error ? e.message : e})${uncertain}`);
  }
  const value: unknown = await res.json().catch(() => null);
  const data = record(value) ? value : undefined;
  if (!res.ok) {
    const message = data?.message ?? data?.error;
    throw new BoardHttpError(
      (typeof message === "string" ? message : `HTTP ${res.status} ${res.statusText}`) +
        (res.status >= 500 ? uncertain : ""),
      res.status,
      typeof data?.code === "string" ? data.code : undefined,
    );
  }
  if (!data) throw new BoardHttpError(`Expected a JSON object from ${url}.${uncertain}`, res.status);
  return data;
}

export async function engineHealth(origin: string, signal?: AbortSignal) {
  const data = await request(`${origin}/v2/health`, undefined, signal).catch((e: unknown) => {
    if (e instanceof BoardHttpError && e.status === 404) throw unsupported();
    throw e;
  });
  if (data.service !== "herdr-draw-sidecar")
    throw new Error(`A different service is using port ${new URL(origin).port}`);
  if (
    !count(data.agentApi) ||
    data.agentApi < 1 ||
    !record(data.protocol) ||
    !count(data.protocol.min) ||
    !count(data.protocol.max) ||
    data.protocol.min > 2 ||
    data.protocol.max < 2
  )
    throw unsupported();
  return data;
}

export async function boardList(origin: string) {
  const data = await request(`${origin}/v2/boards`);
  const boards = array<Body>(data.boards, "board list", "boards");
  const archived = array<string>(data.archived, "board list", "archived");
  if (!boards.every((board) => record(board) && nonempty(board.id)) || !archived.every(nonempty))
    throw invalid("board list", "board IDs");
  return { boards, archived };
}

export class BoardClient {
  private readonly origin: string;
  private readonly board: string;
  private readonly resource: string;
  private checkedEngine?: ReturnType<typeof engineHealth>;

  constructor(
    url: string,
    private readonly autoCreate = false,
  ) {
    const { origin, pathname } = new URL(url);
    const board = /^\/b\/([^/]+)\/?$/.exec(pathname)?.[1];
    if (!board) throw new Error("Expected a board URL ending in /b/ID");
    this.origin = origin;
    this.board = decodeURIComponent(board);
    this.resource = `${origin}/v2/boards/${encodeURIComponent(this.board)}`;
  }

  engine() {
    this.checkedEngine ??= engineHealth(this.origin);
    return this.checkedEngine;
  }

  private async readStatus(): Promise<Body & { board: string; epoch: string; rev: number }> {
    const data = await request(`${this.resource}/status`);
    const { board, epoch, rev } = data;
    if (board !== this.board || !nonempty(epoch) || !count(rev)) throw invalid("status", "board, epoch or rev");
    return { ...data, board, epoch, rev };
  }

  async ensureBoard() {
    await this.engine();
    try {
      await this.readStatus();
    } catch (e) {
      if (!(e instanceof BoardHttpError) || e.status !== 404 || e.code !== "not_found") throw e;
      const { boards, archived } = await boardList(this.origin);
      if (archived.includes(this.board)) throw new BoardHttpError("Board archived", 404);
      if (!boards.some(({ id }) => id === this.board)) {
        try {
          await request(this.resource, { id: crypto.randomUUID() });
        } catch (conflict) {
          // Another creator may have won. Continue only if a live board now exists.
          if (!(conflict instanceof BoardHttpError) || conflict.status !== 409) throw conflict;
        }
      }
      await this.readStatus();
    }
  }

  private async read(action: string, query?: URLSearchParams) {
    await this.engine();
    return request(`${this.resource}/${action}${query?.size ? `?${query}` : ""}`);
  }

  async status() {
    await this.engine();
    return this.readStatus();
  }

  private async post(action: string, body: Body, guarded = false) {
    await this.engine();
    const creates =
      (action === "patch" && Array.isArray(body.create) && body.create.length > 0) ||
      action === "append" ||
      action === "replace" ||
      (action === "block" && body.action === "put");
    if (this.autoCreate && creates) await this.ensureBoard();
    const status = guarded ? await this.readStatus() : undefined;
    const guard = status ? { ifEpoch: status.epoch, ifRev: status.rev } : {};
    const id = crypto.randomUUID();
    const data = await request(`${this.resource}/${action}`, { ...body, ...guard, id });
    return { data, id };
  }

  private async write(action: string, body: Body = {}, guarded = false) {
    const { data, id } = await this.post(action, body, guarded);
    if (
      data.type !== "ack" ||
      data.board !== this.board ||
      data.id !== id ||
      !nonempty(data.epoch) ||
      !count(data.rev) ||
      !Array.isArray(data.results) ||
      !Array.isArray(data.elements) ||
      !Array.isArray(data.blocks)
    )
      throw invalid(action, "transaction acknowledgement");
    return data;
  }

  async patch(patch: Patch) {
    const data = await this.write("patch", { ...patch, shorthand: true });
    return {
      created: array<BoardElement>(data.created, "patch", "created"),
      updated: array<BoardElement>(data.updated, "patch", "updated"),
    };
  }

  elements = () => this.search();

  async scene() {
    const data = await this.read("describe");
    return {
      elements: array<BoardElement>(data.elements, "describe", "elements"),
      blocks: array<DiagramBlock>(data.blocks, "describe", "blocks"),
    };
  }

  async search(q?: URLSearchParams) {
    return array<BoardElement>((await this.read("search", q)).elements, "search", "elements");
  }

  async get(id: string) {
    const { element } = await this.read("get", new URLSearchParams({ id }));
    if (!record(element) || element.id !== id) throw invalid("get", "element");
    return element as BoardElement;
  }

  async blocks() {
    return array<DiagramBlock>((await this.read("blocks")).blocks, "blocks", "blocks");
  }

  async getBlock(target: string) {
    const { block } = await this.read("blocks", new URLSearchParams({ target }));
    return parseBlock(block, target);
  }

  async putBlock(target: string, source: string, options?: Partial<Position> & { expectedSource?: string }) {
    const { block, status } = await this.write("block", { action: "put", target, source, ...options });
    if (status !== "created" && status !== "updated" && status !== "moved" && status !== "unchanged")
      throw invalid("block", "status");
    return { success: true, block: parseBlock(block, target), status };
  }

  async moveBlock(target: string, position: Position) {
    const { block } = await this.write("block", { action: "move", target, ...position });
    return { success: true, block: parseBlock(block, target) };
  }

  async removeBlock(target: string, action: "detach" | "remove") {
    const { detached } = await this.write("block", { action, target });
    if (detached !== (action === "detach")) throw invalid("block", "detached");
    return { success: true, id: target, detached };
  }

  async batch(elements: unknown[]) {
    const { created } = await this.write("append", { elements, shorthand: true });
    return array<BoardElement>(created, "append", "created");
  }

  append = (elements: unknown[], blocks?: unknown) => this.write("append", { elements, blocks });
  replace = (elements: unknown[], blocks?: unknown) => this.write("replace", { elements, blocks }, true);

  async clear() {
    const { cleared } = await this.write("clear", {}, true);
    if (!count(cleared)) throw invalid("clear", "cleared");
    return cleared;
  }

  async snapshots() {
    return array<SnapshotInfo>((await this.read("snapshots")).snapshots, "snapshots", "snapshots");
  }

  async snapshot(name: string, action: "snapshot" | "restore-snapshot") {
    const { snapshot } = await this.write(action, { name }, action === "restore-snapshot");
    if (!record(snapshot) || !nonempty(snapshot.name) || !count(snapshot.elementCount) || !nonempty(snapshot.createdAt))
      throw invalid(action, "snapshot metadata");
    return { name: snapshot.name, elementCount: snapshot.elementCount, createdAt: snapshot.createdAt };
  }

  async image(options: Body) {
    const { data } = await this.post("screenshot", options);
    if (data.success !== true || data.format !== options.format || !nonempty(data.data))
      throw invalid("screenshot", "image");
    return data as unknown as Image;
  }

  async camera(options: Body) {
    const { data } = await this.post("camera", options);
    if (data.success !== true || !count(data.subscribers) || !record(data.shot)) throw invalid("camera", "shot");
    return data;
  }
}

function parseBlock(block: unknown, id: string) {
  if (!record(block) || block.id !== id || typeof block.source !== "string" || !Array.isArray(block.members))
    throw invalid("block", "block");
  return block as unknown as DiagramBlock;
}
