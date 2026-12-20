import { applyPatch } from "./operations.ts";
// The board REST API, one per board under /b/<board>/: the routes and answers of mcp-excalidraw-server 2.1.2
// that the excalidraw skill's CLI uses (element CRUD, batch, search, clear, snapshots, headless screenshots,
// health). A plain (boards, Request) -> Response function, so tests need no port.
import { BUILD } from "../version.ts";
import { isLocalBoardId } from "../canvas/protocol.ts";
import type { Author } from "../protocol/index.ts";
import { blockId, editBlock, failure, readBody, screenshot, snapshotList, type BlockAction } from "./domain.ts";
import { readView } from "./shorthand.ts";
import { type Board, type BoardChange, type BoardElement, BoardError } from "./store.ts";

export interface BoardInfo {
  readonly id: string;
  readonly elements: number;
  readonly viewers: number;
}

/** What the routes need from the process that owns the boards. */
export interface Boards {
  exists?(id: string): boolean;
  lifecycle?(id: string, action: "create" | "archive" | "restore"): Promise<unknown>;
  archived?(): string[];
  /** The board, opened on first use. */
  board(id: string): Board;
  /** Finishes opening the board (a legacy board's first-open import) before a request reads or writes it. */
  open?(id: string): Promise<unknown>;
  camera?(id: string, body: Record<string, unknown>): Promise<unknown>;
  info(id: string): BoardInfo;
  list(): BoardInfo[];
  audit?(board: string, after: number, limit: number): unknown[] | null;
  importFailures?(): { board: string; reason: string }[];
  /** Runs a change of the board model and commits it as `who`; resolves after the commit, rejects with its error. */
  write?<T>(id: string, job: (b: Board) => T | Promise<T>, who: Author): Promise<T>;
  change?(id: string, job: () => Promise<BoardChange | undefined>, who: Author): Promise<void>;
  reset?<T>(id: string, job: () => T, who: Author): Promise<T>;
}

/**
 * Who a REST request writes as: the client id from `X-Client-Id` (the CLI sends one; default "rest") and an agent
 * actor named by `X-Actor-Name` when given.
 */
export function restAuthor(req: Request, tailscale?: string): Author {
  const clean = (v: string | null) => (v && /^[\x20-\x7e]{1,128}$/.test(v) ? v : undefined);
  const client = clean(req.headers.get("x-client-id")) ?? "rest";
  const name = clean(req.headers.get("x-actor-name"));
  return { client, actor: { kind: "agent", ...(name ? { name } : {}), ...(tailscale ? { tailscale } : {}) } };
}

/** Identity the upstream CLI checks on /health before it writes anything. */
const UPSTREAM_SERVICE = "mcp-excalidraw-canvas";
export const SIDECAR_SERVICE = "herdr-draw-sidecar";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (error: string, status = 400) => json({ success: false, error }, status);

async function body(req: Request): Promise<Record<string, unknown>> {
  return readBody(await req.text());
}

export async function handle(boards: Boards, req: Request, tailscale?: string): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/health")
    return json({
      status: "healthy",
      service: SIDECAR_SERVICE,
      ...BUILD,
      pid: process.pid,
      boards: boards.list(),
      importFailures: boards.importFailures?.() ?? [],
    });
  if (url.pathname === "/boards") return json({ success: true, boards: boards.list() });
  const m = url.pathname.match(/^\/b\/([^/]+)(\/.*)$/);
  const id = m?.[1] ? decodeURIComponent(m[1]) : "";
  if (!m?.[2] || !isLocalBoardId(id)) return fail(`Not found: ${url.pathname}`, 404);
  try {
    return await route(boards, id, req, m[2], url.searchParams, tailscale);
  } catch (e) {
    const { status, message } = failure(e);
    return fail(message, status);
  }
}

async function route(
  boards: Boards,
  id: string,
  req: Request,
  path: string,
  q: URLSearchParams,
  tailscale?: string,
): Promise<Response> {
  if ((await boards.open?.(id)) === false && req.method !== "GET")
    return fail("Legacy board is read-only. Run excalidraw import --repair " + id, 409);
  const b = boards.board(id);
  const key = `${req.method} ${path}`;
  const who = restAuthor(req, tailscale);
  const write: Write = (job) => boards.write?.(id, job, who) ?? Promise.resolve(job(b));
  if (key === "POST /api/camera" && boards.camera) return json(await boards.camera(id, await body(req)));
  if (key === "GET /health") {
    const info = boards.info(id);
    return json({
      status: "healthy",
      service: UPSTREAM_SERVICE,
      ...BUILD,
      board: id,
      timestamp: new Date().toISOString(),
      elements_count: b.elements.size,
      websocket_clients: info.viewers,
      renderers: { node: true, browser: 0 },
      pid: process.pid,
    });
  }
  if (path.startsWith("/api/elements"))
    return elements(b, req, path.slice("/api/elements".length), {
      q,
      write,
      reset: (job) => boards.reset?.(id, job, who) ?? Promise.resolve(job()),
    });
  if (path.startsWith("/api/snapshots")) return snapshots(b, req, path.slice("/api/snapshots".length), write);
  if (key === "GET /api/scene") return json({ elements: b.list().map(readView), blocks: [...b.blocks.values()] });
  if (key === "GET /api/blocks") return json({ blocks: [...b.blocks.values()] });
  const blockPath = /^\/api\/blocks\/([^/]+)(\/detach)?$/.exec(path);
  if (blockPath?.[1])
    return block(
      b,
      req,
      { id: blockId(decodeURIComponent(blockPath[1])), detach: !!blockPath[2] },
      (job) => boards.change?.(id, job as () => Promise<BoardChange | undefined>, who) ?? job(),
    );
  if (key === "POST /api/export/image")
    return json({ success: true, ...(await screenshot(b.list(), await body(req))) });
  return fail(`Not found: ${req.method} ${path}`, 404);
}

/** Runs a change of the board model; resolves once it is committed. */
type Write = <T>(job: (b: Board) => T | Promise<T>) => Promise<T>;

async function elements(
  b: Board,
  req: Request,
  rest: string,
  { q, write, reset }: { q: URLSearchParams; write: Write; reset: <T>(job: () => T) => Promise<T> },
): Promise<Response> {
  const all = (els: BoardElement[]) => json({ success: true, elements: els.map(readView), count: els.length });
  const one = (element: BoardElement) => json({ success: true, element: readView(element) });
  const key = `${req.method} ${rest}`;
  if (key === "GET ") return all(b.list());
  if (key === "POST ") {
    const input = await body(req);
    return one(await write((d) => d.create(input)));
  }
  if (key === "GET /search") return all(b.search(q));
  if (key === "POST /patch") {
    const patch = await body(req);
    const result = await write((d) => applyPatch(d, patch));
    return json({ success: true, created: result.created.map(readView), updated: result.updated.map(readView) });
  }
  if (key === "POST /batch") {
    const { elements: els, replace = false, blocks } = await body(req);
    if (typeof replace !== "boolean") throw new BoardError("replace must be a boolean");
    return all(
      replace ? await reset(() => b.batch(els, true, blocks)) : await write((d) => d.batch(els, false, blocks)),
    );
  }
  if (key === "DELETE /clear") {
    const count = await reset(() => b.clear());
    return json({ success: true, message: `Cleared ${count} elements`, count });
  }
  const id = rest.match(/^\/([^/]+)$/)?.[1];
  if (!id) return fail(`Not found: ${req.method} /api/elements${rest}`, 404);
  const elId = decodeURIComponent(id);
  if (req.method === "GET") return one(b.get(elId));
  if (req.method === "PUT") {
    const input = await body(req);
    return one(await write((d) => d.update(elId, input)));
  }
  if (req.method === "DELETE") {
    await write((d) => d.remove(elId));
    return json({ success: true, message: `Element ${elId} deleted successfully` });
  }
  return fail(`Not found: ${req.method} /api/elements${rest}`, 404);
}

const BLOCK_METHODS: Record<string, BlockAction | undefined> = {
  PUT: "put",
  PATCH: "move",
  DELETE: "remove",
};

/** A diagram block: read it, or run the edit the method names, as one undoable change. */
async function block(
  b: Board,
  req: Request,
  { id, detach }: { id: string; detach: boolean },
  apply: (job: () => Promise<unknown>) => Promise<unknown>,
): Promise<Response> {
  if (!detach && req.method === "GET") return json({ block: b.block(id) });
  const action: BlockAction | undefined = detach
    ? req.method === "POST"
      ? "detach"
      : undefined
    : BLOCK_METHODS[req.method];
  if (!action) return fail("Unknown block operation", 404);
  const { block: next, status, detached } = await editBlock(b, { action, id }, await body(req), apply);
  return json(next ? { success: true, block: next, ...(status ? { status } : {}) } : { success: true, id, detached });
}

async function snapshots(b: Board, req: Request, rest: string, write: Write): Promise<Response> {
  if (req.method === "POST" && !rest) {
    const { name } = await body(req);
    const s = await write((d) => d.saveSnapshot(name));
    return json({ success: true, name: s.name, elementCount: s.elements.length, createdAt: s.createdAt });
  }
  if (req.method === "GET" && !rest) {
    const list = snapshotList(b);
    return json({ success: true, snapshots: list, count: list.length });
  }
  const name = rest.match(/^\/(.+)$/)?.[1];
  if (req.method === "GET" && name) return json({ success: true, snapshot: b.snapshot(decodeURIComponent(name)) });
  return fail(`Not found: ${req.method} /api/snapshots${rest}`, 404);
}
