#!/usr/bin/env bun
import type { Author } from "../protocol/index.ts";
import { join } from "node:path";
// The herdr-draw sidecar: one process per machine owning every board. Agents draw over each board's REST API
// (http://127.0.0.1:<port>/b/<board>/api/..., the excalidraw skill's API, see src/board); the native Herdr canvas
// mod subscribes to one board over the WebSocket on the same port and edits it with undo. Conversion and rough
// paths run here with the Excalidraw SDK (in the mod's slow JS runtime one rectangle takes seconds).
//   bun src/sidecar/main.ts        port, listen addresses, state dir: src/config.ts (config.toml + env)
import type { ServerWebSocket } from "bun";
import { prepareElements } from "../board/editor-scene.ts";
import { SIDECAR_SERVICE } from "../board/http.ts";
import { frame, parseClientFrame, type ServerMessage } from "../canvas/protocol.ts";
import { elementPaints } from "../canvas/shape.ts";
import type { CanvasElement } from "../canvas/types.ts";
import { runtimeConfig, settings } from "../config.ts";
import { blobRoutes } from "./blob-routes.ts";
import { BlobStore } from "../core/blobs.ts";
import { collectAll } from "../core/gc.ts";
import { ExportMirror } from "../core/mirror.ts";
import { openDatabase } from "../core/schema.ts";
import { SqliteStore } from "../core/store.ts";
import { brief, logger } from "../log/log.mjs";
import { Comments } from "../core/comments.ts";
import { BUILD } from "../version.ts";
import type { Remote } from "./boards.ts";
import { Registry } from "./boards.ts";
import { type SocketData, sidecarFetch } from "./http.ts";
import { acquireLock, LockHeld, lockPath, setLockPort } from "./lock.ts";
import { BoardSaver } from "./save.ts";
import { type RawElement, stableSeed, withSeeds } from "./seeds.ts";
import { probeTailnet, probeTailnetSync, type Tailnet } from "./tailnet.ts";
import { V2Server } from "./v2.ts";
import { parseDiscussion, parseViewerMessage, stripPaints, type ViewerMessage } from "./viewer.ts";

type Socket = ServerWebSocket<SocketData>;
export interface Host {
  relay?: Remote;
  cacheImage?(element: import("../canvas/types.ts").CanvasElement): string | undefined;
  follow?(ws: Socket, board: string, on: boolean): void;
  close?(ws: Socket): void;
}
export function startEngine(host: Host = {}, config = runtimeConfig()) {
  const { port } = config;
  const log = logger("sidecar");
  // One engine per state dir; throws LockHeld when another live engine owns it.
  const release = acquireLock(lockPath(config.storeDir), port);
  process.on("exit", release);
  // Unexpected failures land in the log too, not only on the detached process's stderr.
  process.on("uncaughtException", (e) => log(`uncaught: ${e.stack ?? String(e)}`));
  process.on("unhandledRejection", (e) => log(`unhandled rejection: ${String(e)}`));

  const convert = (raw: readonly RawElement[]) => prepareElements(withSeeds(raw));
  const cacheImage = host.cacheImage;
  const decorate = cacheImage
    ? (el: CanvasElement) => (el.type === "image" ? ({ ...el, cacheKey: cacheImage(el) } as CanvasElement) : el)
    : undefined;

  // The canonical store (boards.db, blobs/) is where boards persist. The legacy boards folder is only read, for
  // boards the store does not have yet; the export mirror, when configured, writes .excalidraw copies one way.
  const db = openDatabase(join(config.storeDir, "boards.db"));
  const store = new SqliteStore(db);
  const blobs = new BlobStore(db, join(config.storeDir, "blobs"));
  const mirror = config.exportDir ? new ExportMirror({ store, blobs, dir: config.exportDir, log }) : undefined;
  const saver = new BoardSaver(config.boardsDir, log);
  const comments = new Comments(store, config.linksDb);
  const boards = new Registry(convert, log, host.relay, saver, decorate, {
    store,
    comments,
    blobs,
    mirror,
    storeDir: config.storeDir,
    event: log,
  });
  // Daily (and a minute after start): tombstones past each board's horizon and tx rows past the dedupe window.
  const gc = () => {
    try {
      for (const r of collectAll(store, { txRetentionMs: config.txRetentionMs }))
        log(`gc ${r.board}: ${r.purged.length} tombstones purged (gcRev ${r.gcRev}), ${r.trimmedTx} tx rows trimmed`);
      blobs.collect();
    } catch (e) {
      log(`gc failed: ${String(e)}`);
    }
  };
  setTimeout(gc, 60_000).unref();
  setInterval(gc, 86_400_000).unref();
  setInterval(() => boards.unloadIdle(), 60_000).unref();
  let exiting = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (exiting) return;
      exiting = true;
      // Commit what agents and mods already sent, then write pending mirror files. Bounded, so a hung SDK call
      // cannot keep the process alive.
      const done = Promise.race([boards.settled(), Bun.sleep(5000)])
        .then(() => mirror?.close())
        .catch((e: unknown) => log(`shutdown: ${String(e)}`));
      void done.finally(() => {
        db.close();
        process.exit(signal === "SIGINT" ? 130 : 143);
      });
    });
  }
  // Protocol v2 sessions on /v2 (docs/PROTOCOL-v2.md); `instance` changes on every start.
  const v2 = new V2Server(boards, { version: BUILD.version, instance: boards.instance }, log);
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

  // Who a v1 socket's edits are committed as: one client id per socket.
  const authors = new WeakMap<object, Author>();
  const authorOf = (ws: object, kind: string, tailscale?: string): Author => {
    const known = authors.get(ws);
    if (known) return known;
    const a: Author = {
      client: `v1-${kind}-${crypto.randomUUID()}`,
      actor: { kind: "human", name: kind, ...(tailscale ? { tailscale } : {}) },
    };
    authors.set(ws, a);
    return a;
  };

  function refused(ws: Socket, board: string, operation: string, error: unknown) {
    log(`${board} ${operation} failed: ${String(error)}`);
    if (ws.readyState !== 1) return;
    // Older clients ignore unfamiliar frames. A reconnect also replaces their optimistic scene.
    try {
      ws.send(frame<ServerMessage>(board, { type: "refused", operation, resync: true }));
    } finally {
      ws.close(4409, "Operation refused. Resubscribe for current scene");
    }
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
      boards
        .onClient(ws, board, m, authorOf(ws, "mod", ws.data?.tailscale))
        .catch((err: unknown) => refused(ws, board, m.type, err));
      return;
    }
    // Rough paths for a draft element: no board state involved.
    const e = typeof m.element.seed === "number" ? m.element : { ...m.element, seed: stableSeed(m.element.id) };
    const paints = e.type === "text" ? [] : elementPaints(e);
    ws.send(
      frame<ServerMessage>(board, { type: "preview", req: m.req, id: e.id, width: e.width, height: e.height, paints }),
    );
  }

  // Web viewers: one per socket on /b/<board>/socket, fed through the same registry as mods (paints stripped).
  const viewerProxies = new WeakMap<Socket, { send(data: string): void }>();
  const discussions = new WeakMap<Socket, { epoch: string; live: ReturnType<typeof boards.get> }>();
  function reviewFrame(board: string) {
    const { version, value } = comments.read(board);
    return { version, value, epoch: boards.revision(board)?.epoch };
  }
  async function viewerOpen(ws: Socket, board: string) {
    if (!boards.exists(board)) return ws.close(4404, "Board not found");
    await boards.open(board);
    if (ws.readyState !== 1) return;
    const row = boards.revision(board);
    if (!row || row.archived) return ws.close(4404, "Board unavailable");
    const live = boards.get(board);
    discussions.set(ws, { epoch: row.epoch, live });
    live.reviewers.add(ws);
    ws.send(JSON.stringify({ review: reviewFrame(board) }));
    if (ws.data?.reviewsOnly) return;
    const proxy = {
      paints: false,
      close: (code: number, reason: string) => ws.close(code, reason),
      send(data: string) {
        if (ws.send(stripPaints(data)) === 0) ws.close(4010, "Backpressure");
      },
    };
    viewerProxies.set(ws, proxy);
    boards.onClient(proxy, board, { type: "subscribe" }).catch((err: unknown) => refused(ws, board, "subscribe", err));
  }
  function viewerMessage(ws: Socket, board: string, data: string) {
    const proxy = viewerProxies.get(ws);
    if (!discussions.has(ws)) return;
    let m: ViewerMessage;
    try {
      m = ws.data?.reviewsOnly ? parseDiscussion(data) : parseViewerMessage(board, data);
    } catch (e) {
      log.debug(`viewer ${socketId(ws)} ${board} sent an invalid message: ${String(e)}`);
      ws.close(4000, "Invalid board message");
      return;
    }
    if (m.kind === "ops" && proxy)
      boards
        .onClient(proxy, board, m.msg, authorOf(proxy, "viewer", ws.data?.tailscale))
        .catch((err: unknown) => refused(ws, board, "ops", err));
    else if (m.kind === "review") {
      const discussion = discussions.get(ws);
      if (!discussion || !discussion.live.reviewers.has(ws)) return;
      void discussion.live
        .changeComments(m, authorOf(proxy ?? ws, "viewer", ws.data?.tailscale), m.epoch ?? discussion.epoch)
        .then(({ review, conflict }) => {
          const frame = { review: { version: review.version, value: review.value, epoch: discussion.epoch }, conflict };
          ws.send(JSON.stringify({ ...frame, ...(!conflict && m.requestId ? { accepted: m.requestId } : {}) }));
          if (!conflict)
            for (const peer of discussion.live.reviewers) if (peer !== ws) peer.send(JSON.stringify(frame));
        })
        .catch((error) => {
          log(`${board} discussion refused: ${String(error)}`);
          ws.close(4000, "Invalid discussion");
        });
    }
  }
  function viewerClose(ws: Socket, board: string) {
    const proxy = viewerProxies.get(ws);
    if (proxy) boards.unsubscribe(proxy as unknown as Socket);
    discussions.get(ws)?.live.reviewers.delete(ws);
    discussions.delete(ws);
  }

  // Listeners: every literal address in `listen` (127.0.0.1 by default) plus, for "tailscale", this machine's
  // Tailscale IPv4 (never its IPv6), re-checked every 30 s off the event loop so the engine binds when tailscaled
  // comes up later or the IP changes. Why there is no tailnet listener is logged once per reason.
  const literal = config.listen.filter((a) => a !== "tailscale");
  const wantTailnet = config.listen.includes("tailscale");
  const first = wantTailnet ? probeTailnetSync() : { net: null, reason: null };
  let net: Tailnet | null = first.net;
  let reason = first.reason;
  if (reason) log(`no tailnet listener: ${reason}`);
  const servers = new Map<string, ReturnType<typeof Bun.serve>>();
  const extraHosts = () => {
    const names = [...servers.keys()].filter((a) => a !== "127.0.0.1");
    if (net?.dnsName) names.push(net.dnsName);
    if (net?.hostName) names.push(net.hostName);
    if (config.publicOrigin) names.push(new URL(config.publicOrigin).hostname);
    return names;
  };
  const fetch = sidecarFetch(boards, settings.allowedOrigins, log.debug, {
    hosts: extraHosts,
    viewerDir: config.viewerDir,
    blobs: blobRoutes(blobs, boards),
  });
  let boundPort = port;
  try {
    for (const hostname of literal.length ? literal : ["127.0.0.1"]) {
      const s = serve(hostname, boundPort);
      servers.set(hostname, s);
      boundPort = s.port as number;
    }
    if (net) servers.set(net.ip, serve(net.ip, boundPort));
  } catch (e) {
    for (const s of servers.values()) s.stop(true);
    release();
    throw e;
  }
  if (wantTailnet) {
    let probing = false;
    const recheck = setInterval(async () => {
      if (probing) return;
      probing = true;
      const probe = await probeTailnet().finally(() => {
        probing = false;
      });
      if (probe.reason !== reason) {
        reason = probe.reason;
        if (reason) log(`no tailnet listener: ${reason}`);
      }
      const next = probe.net;
      if (next?.ip === net?.ip) {
        net = next;
        return;
      }
      if (net) {
        servers.get(net.ip)?.stop(true);
        servers.delete(net.ip);
        log(`tailnet address ${net.ip} gone`);
      }
      net = next;
      if (!net) return;
      try {
        servers.set(net.ip, serve(net.ip, boundPort));
        log(`listening on tailnet http://${net.ip}:${boundPort} (${net.dnsName ?? "no MagicDNS"})`);
      } catch (e) {
        log(`could not bind tailnet ${net.ip}:${boundPort}: ${String(e)}`);
        net = null;
      }
    }, 30_000);
    recheck.unref();
  }
  const server = servers.values().next().value as ReturnType<typeof Bun.serve>;
  setLockPort(lockPath(config.storeDir), boundPort);
  log(
    `${SIDECAR_SERVICE} ${BUILD.version} (${BUILD.git}) pid ${process.pid} on ${[...servers.keys()].map((h) => `http://${h}:${boundPort}`).join(", ")} (boards at /b/<board>, mods at ws://127.0.0.1:${boundPort}/)`,
  );
  return server;

  function serve(hostname: string, at: number) {
    return Bun.serve<SocketData>({
      port: at,
      hostname,
      fetch,
      websocket: {
        maxPayloadLength: 16 * 1024 * 1024,
        perMessageDeflate: true,
        open: (ws) => {
          log.debug(
            `ws ${socketId(ws)} open${ws.data?.viewer ? ` (viewer ${ws.data.viewer})` : ws.data?.v2 ? " (v2)" : ""}`,
          );
          if (ws.data?.viewer)
            void viewerOpen(ws, ws.data.viewer).catch(() => ws.close(4010, "Could not open discussion"));
          if (ws.data?.v2) v2.open(ws, ws.data.tailscale);
        },
        message: (ws, data) => {
          if (ws.data?.v2) return void v2.message(ws, typeof data === "string" ? data : new Uint8Array(data));
          return ws.data?.viewer ? viewerMessage(ws, ws.data.viewer, String(data)) : onMessage(ws, String(data));
        },
        drain: (ws) => {
          if (ws.data?.v2) v2.drain(ws);
        },
        close: (ws, code) => {
          log.debug(`ws ${socketId(ws)} closed (${code})`);
          if (ws.data?.v2) return v2.close(ws);
          if (ws.data?.viewer) return viewerClose(ws, ws.data.viewer);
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
