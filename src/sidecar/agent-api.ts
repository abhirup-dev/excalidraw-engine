import { z } from "zod";
import { acceptsGzip } from "./encoding.ts";
// HTTP transport for the same board queue and transaction receipts as socket clients.
import { restAuthor } from "../board/http.ts";
import { blockId, editBlock, failure, readBody, screenshot } from "../board/domain.ts";
import { applyPatch, type Patch, portableElements } from "../board/operations.ts";
import { capture } from "../board/capture.ts";
import { captureOptionsSchema } from "../board/capture-schema.ts";
import { layoutWarnings } from "../board/layout-warnings.ts";
import { readView } from "../board/shorthand.ts";
import { type Board, type BoardElement, BoardError, searchElements } from "../board/store.ts";
import { isBoardId as isLocalBoardId } from "../protocol/elements.ts";

import { DiscussionTooLarge } from "../core/comments.ts";
import { withoutAgentFile } from "../core/media.ts";
import { epoch } from "../protocol/fields-schema.ts";
import { type Op, opsProblem } from "../protocol/ops.ts";
import { MAX_MESSAGE_BYTES } from "../protocol/v2.ts";
import { BUILD } from "../version.ts";
import { actions } from "./action-schema.ts";
import { commandSchema, parseRequest, invalidRequest } from "./command-schema.ts";
import { parseQuery } from "./query-schema.ts";
import { type Registry, WriteTooLarge } from "./boards.ts";

type Body = Record<string, unknown>;
const replySchema = z.strictObject({
  thread: z.string().min(1),
  text: z.string().regex(/\S/, "Expected nonempty message text"),
  ifEpoch: epoch,
});
const commentSchema = replySchema.omit({ thread: true }).extend({ target: z.string().min(1) });
const nackStatus: Record<string, number> = { precondition_failed: 409, not_found: 404, too_large: 413 };
const error = (status: number, code: string, message: string, extra: Body = {}) =>
  Response.json({ code, message, ...extra }, { status });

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
      const { element, elements } = parseRequest(actions.add, b);
      applyPatch(draft, { create: elements ?? [element!] });
      break;
    }
    case "image":
      applyPatch(draft, { create: [parseRequest(actions.image, b).element] });
      break;
    case "update": {
      const { target, fields } = parseRequest(actions.update, b);
      applyPatch(draft, { update: [{ id: target, set: fields }] });
      break;
    }
    case "delete":
      applyPatch(draft, { delete: [parseRequest(actions.delete, b).target] });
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
      applyPatch(draft, { update: parseRequest(actions.arrange, b).moves });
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
        b.blocks ?? parseRequest(actions.scene, b).herdrDraw?.blocks,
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
      const snap = draft.snapshot(parseRequest(actions.restore, b).name);
      images.push(...snap.elements.filter((el) => el.type === "image"));
      draft.batch(snap.elements.map(withoutAgentFile), true, snap.blocks);
      view.snapshot = { name: snap.name, elementCount: snap.elements.length, createdAt: snap.createdAt };
      break;
    }
    case "block": {
      const parsed = actions.block.safeParse(b);
      if (!parsed.success) {
        if (parsed.error.issues[0]?.path[0] === "action") throw new BoardError("Unknown block operation", 404);
        throw invalidRequest(parsed.error);
      }
      Object.assign(view, await editBlock(draft, { action: parsed.data.action, id: blockId(parsed.data.target) }, b));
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
        case "export": {
          const query = parseQuery("export", q);
          return Response.json({ ...meta, ...board.agentState(undefined, query.portable === "1") });
        }
        case "get": {
          const { id: target } = parseQuery("get", q);
          return Response.json({ ...meta, element: readView(board.shorthandElement(target)) });
        }
        case "describe": {
          const elements = board.shorthandElements();
          return Response.json({
            ...meta,
            elements: elements.map(readView),
            canonicalCount: boards.info(id).elements,
            warnings: layoutWarnings(elements),
            blocks: board.blocks(),
            lastHumanEdit: boards.lastHumanEdit(id),
            comments: board.comments().filter((c) => !("resolved" in c) || !c.resolved),
          });
        }
        case "comments":
          return Response.json({ ...meta, comments: board.comments() });
        case "changes":
        case "wait": {
          const query = action === "wait" ? parseQuery("wait", q) : { ...parseQuery("changes", q), timeout: 30000 };
          const { since, timeout } = query;
          if (since < row.gcRev || since > row.rev || (query.epoch !== undefined && query.epoch !== row.epoch))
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
          parseQuery("search", q);
          const elements = searchElements(board.shorthandElements(), q).map((el) => readView(board.withImage(el)));
          return Response.json({ ...meta, elements, count: elements.length });
        }
        case "blocks": {
          const { target } = parseQuery("blocks", q);
          return target !== undefined
            ? Response.json({ ...meta, block: board.block(blockId(target)) })
            : Response.json({ ...meta, blocks: board.blocks() });
        }
        case "snapshots": {
          const { name: snapshotName } = parseQuery("snapshots", q);
          if (snapshotName !== undefined) return Response.json({ ...meta, snapshot: board.snapshot(snapshotName) });
          const snapshots = board.snapshotList();
          return Response.json({ ...meta, snapshots, count: snapshots.length });
        }
        default:
          return error(404, "not_found", "Unknown board route");
      }
    }
    if (req.method !== "POST") return error(405, "invalid", "Expected POST");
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
    const text = Buffer.concat(chunks, size).toString("utf8");
    if (action === "camera" || action === "capture" || action === "screenshot") {
      try {
        if (action === "capture") {
          const options = parseRequest(captureOptionsSchema, JSON.parse(text));
          // Read revision after the request body, before yielding to the renderer.
          const current = boards.revision(id);
          if (!current) throw new BoardError("Board not found", 404);
          const board = boards.read(id);
          const report = await capture(board.captureElements(), options, (e) => board.withImage(e));
          return Response.json({ board: id, rev: current.rev, epoch: current.epoch, ...report });
        }
        const o = readBody(text);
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
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return error(400, "invalid", "Expected JSON");
    }
    if (action === "reply" || action === "comment") {
      const input = action === "reply" ? parseRequest(replySchema, raw) : parseRequest(commentSchema, raw);
      const result = await boards.postComment(id, input, restAuthor(req, peer));
      if ("code" in result)
        return error(409, result.code, result.message, { board: id, epoch: result.epoch, rev: result.rev });
      return Response.json(result);
    }
    const candidate = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Body) : undefined;
    if (
      ["clear", "replace", "import", "restore-snapshot"].includes(action) &&
      (!candidate || candidate.ifRev === undefined || candidate.ifEpoch === undefined) &&
      candidate?.force !== true
    )
      return error(409, "precondition_required", "Supply both ifEpoch and ifRev, or force", meta);
    const b = parseRequest(commandSchema, raw);
    if (b.ifRev !== undefined && b.ifEpoch === undefined)
      return error(409, "precondition_required", "Supply ifEpoch with ifRev", meta);
    const ops = action === "tx" ? b.ops : [];
    if (action === "tx") {
      const problem = opsProblem(ops);
      if (problem) throw new BoardError(problem);
    }
    const view: Body = {};
    // Existing image data is needed only for the shorthand patch response.
    const inlineImages =
      action === "patch" && b.shorthand === true && Array.isArray(b.update)
        ? new Set<string>(b.update.flatMap((item) => (typeof item?.id === "string" ? [item.id] : [])))
        : undefined;
    // Acquire the board queue after the request body has been read.
    const result = await boards.agentTx(
      restAuthor(req, peer),
      {
        type: "tx",
        board: id,
        id: b.id,
        ops: ops as readonly Op[],
        ...(b.ifRev === undefined ? {} : { ifRev: b.ifRev }),
      },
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
    if (result.type === "nack") {
      const epoch = boards.revision(id)?.epoch;
      return error(nackStatus[result.code] ?? 400, result.code, result.message, {
        rev: result.rev,
        epoch,
        changes:
          result.code === "precondition_failed" && b.ifRev !== undefined && b.ifEpoch === epoch
            ? boards.read(id).agentState(b.ifRev)
            : undefined,
      });
    }
    if (result.type !== "ack") throw Error("Missing transaction receipt");
    const touched = result.elements.map((e) => e.id);
    const warnings: string[] = [];
    if (b.dryRun) {
      const other = boards
        .read(id)
        .agentState()
        .elements.filter((e) => !touched.includes(e.id));
      for (const e of result.elements) {
        if (e.isDeleted || e.type === "text") continue;
        const collision = other.find(
          (o) =>
            o.type !== "text" &&
            !(o.type === "image" && customData(e)?.annotationOf === o.id) &&
            !(e.type === "image" && customData(o)?.annotationOf === e.id) &&
            e.x < o.x + o.width &&
            o.x < e.x + e.width &&
            e.y < o.y + o.height &&
            o.y < e.y + e.height,
        );
        if (collision) warnings.push(e.id + " overlaps " + collision.type + " " + collision.id);
      }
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
    if (e instanceof DiscussionTooLarge || e instanceof WriteTooLarge) return error(413, "too_large", e.message);
    if (e instanceof BoardError)
      return error(e.status, e.status === 404 ? "not_found" : e.status === 409 ? "conflict" : "invalid", e.message);
    throw e;
  }
}
