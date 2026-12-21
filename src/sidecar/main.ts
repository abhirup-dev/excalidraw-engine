#!/usr/bin/env bun
import { join } from "node:path";
// One engine per machine. Agents edit boards through /v2/boards and clients sync through /v2.
//   bun src/sidecar/main.ts        port, listen addresses, state dir: src/config.ts (config.toml + env)
import type { ServerWebSocket } from "bun";
import { prepareElements } from "../board/editor-scene.ts";
import { SIDECAR_SERVICE } from "../board/http.ts";
import { runtimeConfig, settings } from "../config.ts";
import { BlobStore } from "../core/blobs.ts";
import { Comments } from "../core/comments.ts";
import { collectAll } from "../core/gc.ts";
import { ExportMirror } from "../core/mirror.ts";
import { openDatabase } from "../core/schema.ts";
import { SqliteStore } from "../core/store.ts";
import { logger } from "../log/log.mjs";
import type { Author } from "../protocol/index.ts";
import { BUILD } from "../version.ts";
import { blobRoutes } from "./blob-routes.ts";
import { Registry, WriteTooLarge } from "./boards.ts";
import { type SocketData, sidecarFetch } from "./http.ts";
import { acquireLock, LockHeld, lockPath, setLockPort } from "./lock.ts";
import { type RawElement, withSeeds } from "./seeds.ts";
import { boardOrigin, probeTailnet, probeTailnetSync, type Tailnet } from "./tailnet.ts";
import { V2Server } from "./v2.ts";
import { parseDiscussion } from "./viewer.ts";

type Socket = ServerWebSocket<SocketData>;
export function startEngine(config = runtimeConfig()) {
  const { port } = config;
  const log = logger("sidecar");
  // One engine per state dir; throws LockHeld when another live engine owns it.
  const release = acquireLock(lockPath(config.storeDir), port);
  process.on("exit", release);
  // Unexpected failures land in the log too, not only on the detached process's stderr.
  process.on("uncaughtException", (e) => log(`uncaught: ${e.stack ?? String(e)}`));
  process.on("unhandledRejection", (e) => log(`unhandled rejection: ${String(e)}`));

  const convert = (raw: readonly RawElement[]) => prepareElements(withSeeds(raw));
  // Boards persist in SQLite and the blob store. The configured mirror writes .excalidraw copies one way.
  const db = openDatabase(join(config.storeDir, "boards.db"));
  const store = new SqliteStore(db);
  const blobs = new BlobStore(db, join(config.storeDir, "blobs"));
  const mirror = config.exportDir ? new ExportMirror({ store, blobs, dir: config.exportDir, log }) : undefined;
  const comments = new Comments(store);
  const boards = new Registry(convert, log, {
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
  setInterval(() => boards.expireUndo(), 60_000).unref();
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

  const discussions = new WeakMap<
    Socket,
    { epoch: string; live: ReturnType<typeof boards.reviewerSubscribe>; author: Author }
  >();
  function discussionOpen(ws: Socket, board: string) {
    const row = boards.revision(board);
    if (!row || row.archived) return ws.close(4404, "Board unavailable");
    const { tailscale } = ws.data;
    const author: Author = {
      client: `discussion-${crypto.randomUUID()}`,
      actor: { kind: "human", name: "viewer", ...(tailscale ? { tailscale } : {}) },
    };
    const { version, value } = comments.read(board);
    if (ws.send(JSON.stringify({ review: { version, value, epoch: row.epoch } })) === 0)
      return ws.close(4010, "Could not open discussion");
    const live = boards.reviewerSubscribe(board, ws);
    discussions.set(ws, { epoch: row.epoch, live, author });
  }
  function discussionMessage(ws: Socket, board: string, data: string) {
    const discussion = discussions.get(ws);
    if (!discussion?.live.reviewers.has(ws)) return;
    let msg: ReturnType<typeof parseDiscussion>;
    try {
      msg = parseDiscussion(data);
    } catch (e) {
      log.debug(`discussion ${socketId(ws)} ${board} sent an invalid message: ${String(e)}`);
      ws.close(4000, "Invalid board message");
      return;
    }
    void discussion.live
      .changeComments(msg, discussion.author, msg.epoch ?? discussion.epoch, ws)
      .then(({ review, conflict }) => {
        const frame = { review: { version: review.version, value: review.value, epoch: discussion.epoch }, conflict };
        ws.send(JSON.stringify({ ...frame, ...(!conflict && msg.requestId ? { accepted: msg.requestId } : {}) }));
      })
      .catch((error) => {
        if (error instanceof WriteTooLarge) {
          const { version, value } = comments.read(board);
          ws.send(
            JSON.stringify({
              review: { version, value, epoch: discussion.epoch },
              rejected: msg.requestId,
              error: error.message,
            }),
          );
          return;
        }
        log(`${board} discussion refused: ${String(error)}`);
        ws.close(4000, "Invalid discussion");
      });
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
    inline: process.env.AGENT_BOARDS_INLINE,
    hosts: extraHosts,
    shareOrigin: () => config.publicOrigin ?? (net && servers.has(net.ip) ? boardOrigin(boundPort, null, net) : undefined),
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
    `${SIDECAR_SERVICE} ${BUILD.version} (${BUILD.git}) pid ${process.pid} on ${[...servers.keys()].map((h) => `http://${h}:${boundPort}`).join(", ")} (boards at /b/<board>, sessions at ws://127.0.0.1:${boundPort}/v2)`,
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
          const { discussion, tailscale } = ws.data;
          log.debug(`ws ${socketId(ws)} open (${discussion ? `discussion ${discussion}` : "v2"})`);
          if (discussion) {
            try {
              discussionOpen(ws, discussion);
            } catch (error) {
              log(`${discussion} discussion open failed: ${String(error)}`);
              ws.close(4010, "Could not open discussion");
            }
          } else {
            v2.open(ws, tailscale, ws.data.scope);
          }
        },
        message: (ws, data) => {
          if (ws.data.discussion) return discussionMessage(ws, ws.data.discussion, String(data));
          void v2.message(ws, typeof data === "string" ? data : new Uint8Array(data));
        },
        drain: (ws) => {
          if (ws.data.v2) v2.drain(ws);
        },
        close: (ws, code) => {
          log.debug(`ws ${socketId(ws)} closed (${code})`);
          if (ws.data.v2) return v2.close(ws);
          if (ws.data.discussion) boards.reviewerUnsubscribe(ws.data.discussion, ws);
          discussions.delete(ws);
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
