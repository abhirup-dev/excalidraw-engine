// HTTP transport for the same board queue and transaction receipts as socket clients.
import { handle, restAuthor } from "../board/http.ts";
import { prepareElement, prepareUpdate } from "../board/prepare.ts";
import { readView } from "../board/shorthand.ts";
import { type Board, BoardError } from "../board/store.ts";
import { isLocalBoardId } from "../canvas/protocol.ts";
import { sniffMime } from "../core/blobs.ts";
import { attachFiles, attachment, decodeDataURL, withoutAgentFile } from "../core/media.ts";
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

async function edit(draft: Board, action: string, b: Body, images: object[]) {
  switch (action) {
    case "add":
    case "image":
      draft.create(prepareElement(object(b.element)));
      break;
    case "update": {
      const existing = draft.get(name(b.target));
      draft.update(existing.id, prepareUpdate(object(b.fields), existing.type, existing));
      break;
    }
    case "delete":
      draft.remove(name(b.target));
      break;
    case "arrange": {
      if (!Array.isArray(b.moves) || !b.moves.length) throw new BoardError("Expected moves");
      for (const move of b.moves) {
        const { id, x, y } = object(move);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new BoardError("Expected finite coordinates");
        draft.update(name(id), { x, y });
      }
      break;
    }
    case "clear":
      draft.clear();
      break;
    case "replace":
    case "import": {
      if (!Array.isArray(b.elements)) throw new BoardError("Expected elements");
      const elements = b.elements.map(object);
      for (const el of elements)
        if (el.type === "image" && (typeof el.fileId !== "string" || !el.fileId))
          throw new BoardError("Image requires fileId");
      try {
        const attached = attachFiles(elements, b.files, true);
        for (const el of attached) {
          if (el.type !== "image") continue;
          const file = attachment(el);
          if (!file || sniffMime(decodeDataURL(file.dataURL).bytes) !== file.mimeType)
            throw new BoardError("Invalid raster image: " + String(el.fileId));
          images.push(el);
        }
        draft.batch(
          attached.map(withoutAgentFile),
          true,
          b.blocks ?? (b.herdrDraw === undefined ? undefined : object(b.herdrDraw).blocks),
        );
      } catch (e) {
        throw new BoardError(e instanceof Error ? e.message : String(e));
      }
      break;
    }
    case "snapshot":
      draft.saveSnapshot(b.name);
      break;
    case "restore-snapshot": {
      const snap = draft.snapshot(name(b.name));
      images.push(...snap.elements.filter((el) => el.type === "image"));
      draft.batch(snap.elements.map(withoutAgentFile), true, snap.blocks);
      break;
    }
    case "block": {
      const target = name(b.target);
      const res = await handle(
        { board: () => draft, list: () => [], info: () => ({ id: "draft", elements: 0, viewers: 0 }) },
        new Request("http://localhost/b/draft/api/blocks/" + encodeURIComponent(target), {
          method: "PUT",
          body: JSON.stringify(b),
        }),
      );
      if (!res.ok)
        throw new BoardError(((await res.json()) as { error: string }).error, res.status === 409 ? 409 : 400);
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
    if (!(await boards.open(id))) throw new BoardError("Repair the legacy board before using v2", 409);
    const live = boards.get(id);
    const row = boards.revision(id)!;
    const meta = { board: id, rev: row.rev, epoch: row.epoch };
    const q = new URL(req.url).searchParams;
    if (req.method === "GET") {
      switch (action) {
        case "status":
          return Response.json({
            ...meta,
            ...boards.info(id),
            ...BUILD,
            role: "owner",
            sessions: [...live.v2].map((s) => s.client),
          });
        case "export":
          return Response.json({ ...meta, ...live.agentState(undefined, q.get("portable") === "1") });
        case "get":
          return Response.json({ ...meta, element: readView(live.store.get(name(q.get("id")))) });
        case "describe": {
          const state = live.agentState();

          return Response.json({
            ...meta,
            elements: live.store.list().map(readView),
            blocks: state.blocks,
            lastHumanEdit: boards.lastHumanEdit(id),
            comments: state.comments.filter((c) => !("resolved" in c) || !c.resolved),
          });
        }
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
            ...live.agentState(since),
            timedOut: action === "wait" && since === current.rev,
          });
        }
        default:
          return error(404, "not_found", "Unknown board route");
      }
    }
    if (req.method !== "POST") return error(405, "invalid", "Expected POST");
    if (action === "camera" || action === "screenshot") {
      const path = action === "camera" ? "camera" : "export/image";
      return handle(
        boards,
        new Request(new URL("/b/" + id + "/api/" + path, req.url).href, {
          method: "POST",
          headers: req.headers,
          body: await req.text(),
        }),
        peer,
      );
    }
    const text = await req.text();
    if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) return error(413, "too_large", "Request too large");
    const b = object(JSON.parse(text));
    for (const key of ["force", "dryRun"])
      if (b[key] !== undefined && typeof b[key] !== "boolean") throw new BoardError(key + " must be boolean");
    if (
      ["clear", "replace", "import", "restore-snapshot"].includes(action) &&
      b.ifRev === undefined &&
      b.force !== true
    )
      return error(409, "precondition_required", "Supply ifRev or force", meta);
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
    const result = await live.agentTx(
      restAuthor(req, peer),
      tx as Extract<ClientMessage, { type: "tx" }>,
      b.dryRun === true,
      action === "tx" ? undefined : (d, images) => edit(d, action, b, images),
      b.ifEpoch ?? row.epoch,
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
              ? live.agentState(Number(b.ifRev))
              : undefined,
        },
      );
    if (result.type !== "ack") throw Error("Missing transaction receipt");
    const touched = result.elements.map((e) => e.id);
    const warnings: string[] = [];
    if (b.dryRun) {
      const other = live.agentState().elements.filter((e) => !touched.includes(e.id));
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
    return Response.json({
      ...meta,
      ...result,
      id: b.id,
      touched,
      warnings,
      ...(b.dryRun ? { dryRun: true, rev: boards.revision(id)!.rev } : {}),
    });
  } catch (e) {
    if (e instanceof SyntaxError) return error(400, "invalid", "Expected JSON");
    if (e instanceof BoardError)
      return error(e.status, e.status === 404 ? "not_found" : e.status === 409 ? "conflict" : "invalid", e.message);
    throw e;
  }
}
