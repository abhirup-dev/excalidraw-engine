import { z } from "zod";
import { diagramBlockSchema } from "../protocol/blocks.ts";
import { revision } from "../protocol/fields-schema.ts";
import type { Patch } from "./operations.ts";
import {
  blockStatusSchema,
  boardElementSchema,
  boardElementsSchema,
  boardListSchema,
  boardStatusSchema,
  cameraSchema,
  diagramBlocksSchema,
  healthSchema,
  imageSchema,
  receiptSchema,
  snapshotInfoSchema,
  snapshotListSchema,
} from "./response-schema.ts";
import { plainObjectSchema } from "./schema.ts";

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

type Body = Record<string, unknown>;
type Position = { x: number; y: number };

const invalid = (action: string, field: string) =>
  new Error(`Invalid v2 ${action} response: missing or invalid ${field}`);
const text = z.string();
const unsupported = () => new Error("The running sidecar does not support the v2 board API.");

function parseResponse<T>(schema: z.ZodType<T>, value: unknown, action: string, field: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw invalid(action, field);
  return result.data;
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
  const parsed = plainObjectSchema.safeParse(value);
  if (!res.ok) {
    const data = parsed.data;
    const message = text.safeParse(data?.message ?? data?.error).data;
    throw new BoardHttpError(
      (message ?? `HTTP ${res.status} ${res.statusText}`) + (res.status >= 500 ? uncertain : ""),
      res.status,
      text.safeParse(data?.code).data,
    );
  }
  if (!parsed.success) throw new BoardHttpError(`Expected a JSON object from ${url}.${uncertain}`, res.status);
  return parsed.data;
}

export async function engineHealth(origin: string, signal?: AbortSignal) {
  const data = await request(`${origin}/v2/health`, undefined, signal).catch((e: unknown) => {
    if (e instanceof BoardHttpError && e.status === 404) throw unsupported();
    throw e;
  });
  const result = healthSchema.safeParse(data);
  if (result.success) return result.data;
  if (result.error.issues.some(({ path }) => path[0] === "service"))
    throw new Error(`A different service is using port ${new URL(origin).port}`);
  throw unsupported();
}

export async function boardList(origin: string) {
  const data = await request(`${origin}/v2/boards`);
  const result = boardListSchema.safeParse(data);
  if (result.success) return result.data;
  const issues = result.error.issues;
  const envelopeIssue = issues.find(({ path }) => path.length === 1);
  if (envelopeIssue) throw invalid("board list", String(envelopeIssue.path[0]));
  const field = issues[0]?.path.at(-1);
  throw invalid("board list", field === "elements" || field === "viewers" ? "boards" : "board IDs");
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

  private async readStatus() {
    const data = await request(`${this.resource}/status`);
    const status = parseResponse(boardStatusSchema, data, "status", "board, epoch or rev");
    if (status.board !== this.board) throw invalid("status", "board, epoch or rev");
    return status;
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
    const receipt = parseResponse(receiptSchema, data, action, "transaction acknowledgement");
    if (receipt.board !== this.board || receipt.id !== id) throw invalid(action, "transaction acknowledgement");
    return receipt;
  }

  async patch(patch: Patch) {
    const data = await this.write("patch", { ...patch, shorthand: true });
    return {
      created: parseResponse(boardElementsSchema, data.created, "patch", "created"),
      updated: parseResponse(boardElementsSchema, data.updated, "patch", "updated"),
    };
  }

  elements = () => this.search();

  async scene() {
    const data = await this.read("describe");
    return {
      elements: parseResponse(boardElementsSchema, data.elements, "describe", "elements"),
      blocks: parseResponse(diagramBlocksSchema, data.blocks, "describe", "blocks"),
    };
  }

  async search(q?: URLSearchParams) {
    return parseResponse(boardElementsSchema, (await this.read("search", q)).elements, "search", "elements");
  }

  async get(id: string) {
    const data = await this.read("get", new URLSearchParams({ id }));
    const element = parseResponse(boardElementSchema, data.element, "get", "element");
    if (element.id !== id) throw invalid("get", "element");
    return element;
  }

  async blocks() {
    return parseResponse(diagramBlocksSchema, (await this.read("blocks")).blocks, "blocks", "blocks");
  }

  async getBlock(target: string) {
    const { block } = await this.read("blocks", new URLSearchParams({ target }));
    return parseBlock(block, target);
  }

  async putBlock(target: string, source: string, options?: Partial<Position> & { expectedSource?: string }) {
    const { block, status } = await this.write("block", { action: "put", target, source, ...options });
    const parsedStatus = parseResponse(blockStatusSchema, status, "block", "status");
    return { success: true, block: parseBlock(block, target), status: parsedStatus };
  }

  async moveBlock(target: string, position: Position) {
    const { block } = await this.write("block", { action: "move", target, ...position });
    return { success: true, block: parseBlock(block, target) };
  }

  async removeBlock(target: string, action: "detach" | "remove") {
    const data = await this.write("block", { action, target });
    const detached = parseResponse(z.literal(action === "detach"), data.detached, "block", "detached");
    return { success: true, id: target, detached };
  }

  async batch(elements: unknown[]) {
    const { created } = await this.write("append", { elements, shorthand: true });
    return parseResponse(boardElementsSchema, created, "append", "created");
  }

  append = (elements: unknown[], blocks?: unknown) => this.write("append", { elements, blocks });
  replace = (elements: unknown[], blocks?: unknown) => this.write("replace", { elements, blocks }, true);

  async clear() {
    const { cleared } = await this.write("clear", {}, true);
    return parseResponse(revision, cleared, "clear", "cleared");
  }

  async snapshots() {
    return parseResponse(snapshotListSchema, (await this.read("snapshots")).snapshots, "snapshots", "snapshots");
  }

  async snapshot(name: string, action: "snapshot" | "restore-snapshot") {
    const { snapshot } = await this.write(action, { name }, action === "restore-snapshot");
    return parseResponse(snapshotInfoSchema, snapshot, action, "snapshot metadata");
  }

  async image(options: Body) {
    const { data } = await this.post("screenshot", options);
    const image = parseResponse(imageSchema, data, "screenshot", "image");
    if (image.format !== options.format) throw invalid("screenshot", "image");
    return image;
  }

  async camera(options: Body) {
    const { data } = await this.post("camera", options);
    return parseResponse(cameraSchema, data, "camera", "shot");
  }
}

function parseBlock(value: unknown, id: string) {
  const block = parseResponse(diagramBlockSchema, value, "block", "block");
  if (block.id !== id) throw invalid("block", "block");
  return block;
}
