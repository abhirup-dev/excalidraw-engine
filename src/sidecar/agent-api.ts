import { acceptsGzip } from "./encoding.ts";
// HTTP transport for the same board queue and transaction receipts as socket clients.
import { restAuthor } from "../board/http.ts";
import { blockId, type BlockAction, editBlock, failure, readBody, screenshot } from "../board/domain.ts";
import { applyPatch, type Patch, portableElements } from "../board/operations.ts";
import { readView } from "../board/shorthand.ts";
import { type Board, type BoardElement, BoardError, searchElements } from "../board/store.ts";
import { isBoardId as isLocalBoardId } from "../protocol/elements.ts";

import { withoutAgentFile } from "../core/media.ts";
import { opsProblem } from "../protocol/ops.ts";
import { type ClientMessage, clientMessageProblems, MAX_MESSAGE_BYTES } from "../protocol/v2.ts";
import { BUILD } from "../version.ts";
import type { Registry } from "./boards.ts";

type Body = Record<string, unknown>;
function object(value: unknown): Body {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BoardError("Expected a JSON object");
  return value as Body;
}
function name(v: unknown) {
  if (typeof v !== "string" || !v.trim()) throw new BoardError("Expected a nonempty identifier");
  return v;
}
function integer(s: string | null) {
  if (s === null || !/^\d+$/.test(s) || !Number.isSafeInteger(Number(s)))
    throw new BoardError("Expected a nonnegative integer");
  return Number(s);
}
const error = (status: number, code: string, message: string, extra: Body = {}) =>
  Response.json({ code, message, ...extra }, { status });

const BLOCK_ACTIONS: readonly BlockAction[] = ["put", "move", "detach", "remove"];
function blockAction(v: unknown): BlockAction {
  if (v === undefined) return "put";
  if (typeof v === "string" && BLOCK_ACTIONS.includes(v as BlockAction)) return v as BlockAction;
  throw new BoardError("Unknown block operation", 404);
}

const customData = (element?: Body) => element?.customData as Body | undefined;
const hasAgentFile = (data?: Body) => !!data && Object.hasOwn(data, "agentFile");

function patchUpdate(fields: Body, current: BoardElement): Body {
  const data = customData(fields);
  if (hasAgentFile(data)) return { ...fields, customData: { ...customData(current), ...data } };
  if (
    !Object.hasOwn(fields, "customData") &&
    hasAgentFile(customData(current)) &&
    ((typeof fields.type === "string" && fields.type !== current.type) ||
      (Object.hasOwn(fields, "fileId") && fields.fileId !== current.fileId))
  )
    return { ...fields, customData: withoutAgentFile(current).customData };
  return fields;
}

function editPatch(draft: Board, patch: Patch, images: object[]) {
  // Visit only touched IDs, once, after the final update or deletion.
  const previousFiles = new Map<string, unknown>();
  const result = applyPatch(draft, patch, (fields, current) => {
    if (!previousFiles.has(current.id)) previousFiles.set(current.id, customData(current)?.agentFile);
    return patchUpdate(fields, current);
  });
  for (const { id } of result.created) previousFiles.set(id, undefined);
  const bare: BoardElement[] = [];
  for (const [id, previousFile] of previousFiles) {
    const element = draft.elements.get(id);
    if (!element) continue;
    const stripped = withoutAgentFile(element);
    if (stripped === element) continue;
    bare.push(stripped);
    // An inherited attachment is already stored. Stage only the bytes supplied
    // by this patch for images still present after all its operations.
    if (element.type === "image" && customData(element)?.agentFile !== previousFile)
      images.push(...portableElements([element], undefined));
  }
  if (bare.length) draft.adopt(bare);
  return result;
}

/**
 * Applies one shorthand action to the draft. `view` collects what only this edit knows, such as a snapshot's
 * shorthand element count: it is answered when the edit ran (a first execution or a preview), never otherwise.
 * With `shorthand: true`, `patch` and `append` also return the elements they created or updated in
 * shorthand form.
 */
async function edit(draft: Board, action: string, b: Body, images: object[], view: Body): Promise<void> {
  switch (action) {
    case "add": {
      const list = b.elements === undefined ? [b.element] : b.elements;
      if (!Array.isArray(list) || !list.length || (b.elements !== undefined && b.element !== undefined))
        throw new BoardError("Supply either element or a nonempty elements array");
      applyPatch(draft, { create: list.map(object) });
      break;
    }
    case "image":
      applyPatch(draft, { create: [object(b.element)] });
      break;
    case "update":
      applyPatch(draft, { update: [{ id: name(b.target), set: object(b.fields) }] });
      break;
    case "delete":
      applyPatch(draft, { delete: [name(b.target)] });
      break;
    case "patch": {
      const { created, updated } = editPatch(draft, b as Patch, images);
      if (b.shorthand === true) {
        view.created = created.map(readView);
        view.updated = updated.map(readView);
      }
      break;
    }
    case "arrange": {
      if (!Array.isArray(b.moves) || !b.moves.length) throw new BoardError("Expected moves");
      const update = b.moves.map((move) => {
        const { id, x, y } = object(move);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new BoardError("Expected finite coordinates");
        return { id: name(id), x, y };
      });
      applyPatch(draft, { update });
      break;
    }
    case "clear":
      view.cleared = draft.clear();
      break;
    case "append":
    case "replace":
    case "import": {
      const attached = portableElements(b.elements, b.files);
      images.push(...attached.filter((el) => el.type === "image"));
      const created = draft.batch(
        attached.map(withoutAgentFile),
        action !== "append",
        b.blocks ?? (b.herdrDraw === undefined ? undefined : object(b.herdrDraw).blocks),
      );
      if (action === "append" && b.shorthand === true) view.created = created.map(readView);
      break;
    }
    case "snapshot": {
      const snap = draft.saveSnapshot(b.name);
      view.snapshot = { name: snap.name, elementCount: snap.elements.length, createdAt: snap.createdAt };
      break;
    }
    case "restore-snapshot": {
      const snap = draft.snapshot(name(b.name));
      images.push(...snap.elements.filter((el) => el.type === "image"));
      draft.batch(snap.elements.map(withoutAgentFile), true, snap.blocks);
      view.snapshot = { name: snap.name, elementCount: snap.elements.length, createdAt: snap.createdAt };
      break;
    }
    case "block": {
      const target = blockId(name(b.target));
      Object.assign(view, await editBlock(draft, { action: blockAction(b.action), id: target }, b));
      break;
    }
    default:
      throw new BoardError("Unknown operation", 404);
  }
}

export async function agentApi(boards: Registry, req: Request, id: string, action: string, peer?: string) {
  try {
    if (!isLocalBoardId(id)) throw new BoardError("Invalid board ID");
    if (!boards.exists(id)) throw new BoardError("Board not found", 404);
    const row = boards.revision(id)!;
    const meta = { board: id, rev: row.rev, epoch: row.epoch };
    const q = new URL(req.url).searchParams;
    if (req.method === "GET") {
      const board = boards.read(id);
      switch (action) {
        case "status":
          return Response.json({
            ...meta,
            ...boards.info(id),
            ...BUILD,
            role: "owner",
            sessions: boards.sessions(id),
          });
        case "snapshot": {
          const etag = 'W/"' + row.epoch + ":" + row.rev + '"';
          const headers = new Headers({
            "content-type": "application/json",
            "cache-control": "private, no-cache",
            vary: "Accept-Encoding",
            etag,
          });
          if (
            req.headers
              .get("if-none-match")
              ?.split(",")
              .some((value) => value.trim() === etag || value.trim() === "*")
          )
            return new Response(null, { status: 304, headers });
          const payload = JSON.stringify({ ...meta, ...board.agentState() });
          if (acceptsGzip(req.headers)) {
            headers.set("content-encoding", "gzip");
            return new Response(Bun.gzipSync(payload), { headers });
          }
          return new Response(payload, { headers });
        }
        case "export":
          return Response.json({ ...meta, ...board.agentState(undefined, q.get("portable") === "1") });
        case "get":
          return Response.json({ ...meta, element: readView(board.shorthandElement(name(q.get("id")))) });
        case "describe":
          return Response.json({
            ...meta,
            elements: board.shorthandElements().map((el) => readView(board.withImage(el))),
            blocks: board.blocks(),
            lastHumanEdit: boards.lastHumanEdit(id),
            comments: board.comments().filter((c) => !("resolved" in c) || !c.resolved),
          });
        case "changes":
        case "wait": {
          const since = integer(q.get("since"));
          const timeout = integer(q.get("timeout") ?? "30000");
          if (timeout > 60000) throw new BoardError("timeout exceeds 60000 ms");
          if (since < row.gcRev || since > row.rev || (q.has("epoch") && q.get("epoch") !== row.epoch))
            return error(409, "resync_required", "Read a fresh export", meta);
          if (action === "wait") {
            const end = Date.now() + timeout;
            while (Date.now() < end && !req.signal.aborted) {
              const now = boards.revision(id);
              if (!now || now.archived || now.epoch !== row.epoch || now.rev !== since) break;
              await Bun.sleep(Math.min(100, Math.max(0, end - Date.now())));
            }
          }
          const current = boards.revision(id);
          if (!current || current.archived || current.epoch !== row.epoch || since < current.gcRev)
            return error(409, "resync_required", "Read a fresh export");
          return Response.json({
            board: id,
            ...board.agentState(since),
            timedOut: action === "wait" && since === current.rev,
          });
        }
        case "search": {
          const elements = searchElements(board.shorthandElements(), q).map((el) => readView(board.withImage(el)));
          return Response.json({ ...meta, elements, count: elements.length });
        }
        case "blocks":
          return q.has("target")
            ? Response.json({ ...meta, block: board.block(blockId(q.get("target") ?? "")) })
            : Response.json({ ...meta, blocks: board.blocks() });
        case "snapshots": {
          if (q.has("name")) return Response.json({ ...meta, snapshot: board.snapshot(q.get("name") ?? "") });
          const snapshots = board.snapshotList();
          return Response.json({ ...meta, snapshots, count: snapshots.length });
        }
        default:
          return error(404, "not_found", "Unknown board route");
      }
    }
    if (req.method !== "POST") return error(405, "invalid", "Expected POST");
    if (action === "camera" || action === "screenshot") {
      try {
        const o = readBody(await req.text());
        if (action === "camera") return Response.json(await boards.camera(id, o));
        const board = boards.read(id);
        return Response.json({
          success: true,
          ...(await screenshot(
            board.shorthandElements().map((el) => board.withImage(el)),
            o,
          )),
        });
      } catch (e) {
        const { status, message } = failure(e);
        return Response.json({ success: false, error: message }, { status });
      }
    }
    // A portable scene includes base64 raster data. Leave ordinary messages at
    // the protocol limit and bound the wire bytes even for chunked requests.
    const limit = ["import", "replace", "append", "patch"].includes(action) ? 32 * 1024 * 1024 : MAX_MESSAGE_BYTES;
    const tooLarge = () => error(413, "too_large", "Request exceeds " + limit + " bytes");
    if (Number(req.headers.get("content-length")) > limit) return tooLarge();
    const reader = req.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return tooLarge();
      }
      chunks.push(value);
    }
    const b = object(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
    for (const key of ["force", "dryRun", "shorthand"])
      if (b[key] !== undefined && typeof b[key] !== "boolean") throw new BoardError(key + " must be boolean");
    if (
      ["clear", "replace", "import", "restore-snapshot"].includes(action) &&
      (b.ifRev === undefined || b.ifEpoch === undefined) &&
      b.force !== true
    )
      return error(409, "precondition_required", "Supply both ifEpoch and ifRev, or force", meta);
    const tx = { type: "tx", board: id, id: b.id, ops: action === "tx" ? b.ops : [], ifRev: b.ifRev };
    if (action !== "tx") {
      if (name(b.id).length > 128) throw new BoardError("Transaction id exceeds 128 characters");
      if (b.ifRev !== undefined && (!Number.isSafeInteger(b.ifRev) || Number(b.ifRev) < 0))
        throw new BoardError("Expected a nonnegative ifRev");
    }
    const problem = action === "tx" ? (clientMessageProblems(tx)[0] ?? opsProblem(b.ops)) : null;
    if (problem) throw new BoardError(problem);
    if (b.ifEpoch !== undefined && (typeof b.ifEpoch !== "string" || !b.ifEpoch))
      throw new BoardError("Expected a nonempty ifEpoch");
    const view: Body = {};
    // Existing image data is needed only for the shorthand patch response.
    const inlineImages =
      action === "patch" && b.shorthand === true && Array.isArray(b.update)
        ? new Set<string>(b.update.flatMap((item) => (typeof item?.id === "string" ? [item.id] : [])))
        : undefined;
    // Acquire the board queue after the request body has been read.
    const result = await boards.agentTx(
      restAuthor(req, peer),
      tx as Extract<ClientMessage, { type: "tx" }>,
      b.dryRun === true,
      action === "tx" ? undefined : (d, images) => edit(d, action, b, images, view),
      b.ifEpoch ?? row.epoch,
      {
        blocks:
          action === "patch"
            ? Array.isArray(b.create) && b.create.length > 0
            : !["update", "delete", "arrange"].includes(action),
        ...(action === "restore-snapshot" && typeof b.name === "string" ? { snapshot: b.name } : {}),
        ...(inlineImages ? { inlineImages } : {}),
      },
    );
    if (result.type === "nack")
      return error(
        result.code === "precondition_failed" ? 409 : result.code === "not_found" ? 404 : 400,
        result.code,
        result.message,
        {
          rev: result.rev,
          epoch: boards.revision(id)?.epoch,
          changes:
            result.code === "precondition_failed" && b.ifRev !== undefined && (!b.ifEpoch || b.ifEpoch === row.epoch)
              ? boards.read(id).agentState(Number(b.ifRev))
              : undefined,
        },
      );
    if (result.type !== "ack") throw Error("Missing transaction receipt");
    const touched = result.elements.map((e) => e.id);
    const warnings: string[] = [];
    if (b.dryRun) {
      const other = boards
        .read(id)
        .agentState()
        .elements.filter((e) => !touched.includes(e.id));
      for (const e of result.elements)
        if (
          !e.isDeleted &&
          e.type !== "text" &&
          other.some(
            (o) =>
              o.type !== "text" &&
              e.x < o.x + o.width &&
              o.x < e.x + e.width &&
              e.y < o.y + o.height &&
              o.y < e.y + e.height,
          )
        )
          warnings.push(e.id + " overlaps an existing element");
    }
    // `view` is empty unless this request ran the edit: a replayed receipt never reports later state as its result.
    return Response.json({
      ...meta,
      ...result,
      id: b.id,
      touched,
      warnings,
      ...(b.dryRun ? { dryRun: true, rev: boards.revision(id)!.rev } : {}),
      ...view,
    });
  } catch (e) {
    if (e instanceof SyntaxError) return error(400, "invalid", "Expected JSON");
    if (e instanceof BoardError)
      return error(e.status, e.status === 404 ? "not_found" : e.status === 409 ? "conflict" : "invalid", e.message);
    throw e;
  }
}
