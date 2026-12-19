#!/usr/bin/env bun
// The herdr-draw sidecar: one process per machine owning every board. Agents draw over each board's REST API
// (http://127.0.0.1:<port>/b/<board>/api/..., the excalidraw skill's API, see src/board); the native Herdr canvas
// mod subscribes to one board over the WebSocket on the same port and edits it with undo. Conversion and rough
// paths run here with the Excalidraw SDK (in the mod's slow JS runtime one rectangle takes seconds).
//   bun src/sidecar/main.ts        env: CANVAS_SIDECAR_PORT (default 3077)
import type { ServerWebSocket } from "bun";
import { prepareEditorScene } from "../board/editor-scene.ts";
import { SIDECAR_SERVICE } from "../board/http.ts";
import { BUILD } from "../version.ts";
import { frame, parseClientFrame, type ServerMessage, SIDECAR_PORT } from "../canvas/protocol.ts";
import { elementPaints } from "../canvas/shape.ts";
import { brief, logger } from "../log/log.mjs";
import type { Remote } from "./boards.ts";
import { Registry } from "./boards.ts";
import { type RawElement, stableSeed, withSeeds } from "./diff.ts";
import { sidecarFetch } from "./http.ts";
import { acquireLock, LockHeld, lockPath } from "./lock.ts";
import { BoardSaver, boardsDir } from "./save.ts";

type Socket = ServerWebSocket<unknown>;
export interface Host {
  relay?: Remote;
  cacheImage?(element: import("../canvas/types.ts").CanvasElement): string | undefined;
  follow?(ws: Socket, board: string, on: boolean): void;
  close?(ws: Socket): void;
}
export function startEngine(host: Host = {}) {
  const port = Number(process.env.CANVAS_SIDECAR_PORT ?? SIDECAR_PORT);
  const log = logger("sidecar");
  // One engine per state dir; throws LockHeld when another live engine owns it.
  const release = acquireLock(lockPath(boardsDir()), port);
  process.on("exit", release);
  // Unexpected failures land in the log too, not only on the detached process's stderr.
  process.on("uncaughtException", (e) => log(`uncaught: ${e.stack ?? String(e)}`));
  process.on("unhandledRejection", (e) => log(`unhandled rejection: ${String(e)}`));

  const convert = async (raw: readonly RawElement[]) => {
    const scene = await prepareEditorScene(withSeeds(raw));
    return scene.map((el) => (el.type === "image" && host.cacheImage ? { ...el, cacheKey: host.cacheImage(el) } : el));
  };

  const saver = new BoardSaver(boardsDir(), log);
  const boards = new Registry(convert, log, host.relay, saver);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      saver.flush();
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }
  const socketIds = new WeakMap<Socket, number>();
  let nextSocket = 1;
  /** A short id per websocket, so one mod's frames can be followed in the log. */
  function socketId(ws: Socket): number {
    const known = socketIds.get(ws);
    if (known !== undefined) return known;
    const id = nextSocket++;
    socketIds.set(ws, id);
    return id;
  }

  function onMessage(ws: Socket, data: string): void {
    const f = parseClientFrame(data);
    if (!f) {
      log.debug(`ws dropped a frame it can't parse: ${brief(data, 200)}`);
      return;
    }
    const { board, msg: m } = f;
    if (m.type !== "preview")
      log.debug(
        `ws ${socketId(ws)} ${board} <- ${m.type}${m.type === "ops" ? ` (${m.ops.length} ops: ${brief(m.ops.map((o) => o.op))})` : ""}`,
      );
    if (m.type === "subscribe" || m.type === "unsubscribe") host.follow?.(ws, board, m.type === "subscribe");
    if (m.type !== "preview") {
      boards.onClient(ws, board, m).catch((err: unknown) => log(`${board} ${m.type} failed: ${String(err)}`));
      return;
    }
    // Rough paths for a draft element: no board state involved.
    const e = typeof m.element.seed === "number" ? m.element : { ...m.element, seed: stableSeed(m.element.id) };
    const paints = e.type === "text" ? [] : elementPaints(e);
    ws.send(
      frame<ServerMessage>(board, { type: "preview", req: m.req, id: e.id, width: e.width, height: e.height, paints }),
    );
  }

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = serve();
  } catch (e) {
    release();
    throw e;
  }
  log(
    `${SIDECAR_SERVICE} ${BUILD.version} (${BUILD.git}) pid ${process.pid} on http://127.0.0.1:${server.port} (boards at /b/<board>/api, mods at ws://127.0.0.1:${server.port}/)`,
  );
  return server;

  function serve() {
    return Bun.serve({
      port,
      hostname: "127.0.0.1",
      fetch: sidecarFetch(boards, process.env.HERDR_DRAW_ALLOWED_ORIGINS ?? "", log.debug),
      websocket: {
        open: (ws) => log.debug(`ws ${socketId(ws)} open`),
        message: (ws, data) => onMessage(ws, String(data)),
        close: (ws, code) => {
          log.debug(`ws ${socketId(ws)} closed (${code})`);
          host.close?.(ws);
          boards.unsubscribe(ws);
        },
      },
    });
  }
}
if (import.meta.main)
  try {
    startEngine();
  } catch (e) {
    console.error(e instanceof LockHeld ? e.message : String(e));
    process.exit(e instanceof LockHeld ? 3 : 1);
  }
