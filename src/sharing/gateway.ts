import { loadConfig } from "../config";
import { openStore } from "./store";
import { publicOrigin } from "./public-origin";
import { parseClientFrame, isLocalBoardId } from "../canvas/protocol";
import { readReview } from "../../client/annotations/model";
import { join } from "node:path";
type Session = { board: string; token?: string; up?: WebSocket; timer?: ReturnType<typeof setTimeout> };
type Options = { root?: string; sweepMs?: number; authMs?: number };
const OPS = new Set(["create", "update", "remove", "label"]);
const MAX_OPS = 2000,
  MAX_REVIEW = 500000,
  MAX_AUTH = 1024;
function validOps(ops: unknown) {
  return (
    Array.isArray(ops) &&
    ops.length <= MAX_OPS &&
    ops.every((o) => o && typeof o === "object" && OPS.has((o as { op?: string }).op as string))
  );
}
export function gateway(
  store = openStore(),
  port = loadConfig().gatewayPort,
  engine = `ws://127.0.0.1:${loadConfig().port}/`,
  opts: Options = {},
) {
  const origin = publicOrigin();
  const root = opts.root ?? join(import.meta.dir, "../../mobile/dist");
  const live = new Set<import("bun").ServerWebSocket<Session>>();
  const server = Bun.serve<Session>({
    hostname: "127.0.0.1",
    port,
    async fetch(req, s) {
      const { pathname } = new URL(req.url);
      const local = "http://127.0.0.1:" + s.port;
      const allowed = [local, origin, "https://localhost"];
      const host = req.headers.get("host");
      const associationRequest = pathname === "/.well-known/assetlinks.json" && host === new URL(origin).hostname;
      if (!associationRequest && host !== new URL(local).host && host !== new URL(origin).host)
        return new Response(null, { status: 403 });
      if (pathname === "/Agent-Boards.apk" && process.env.AGENT_BOARDS_APK && ["GET", "HEAD"].includes(req.method)) {
        const apk = Bun.file(process.env.AGENT_BOARDS_APK);
        if (!(await apk.exists())) return new Response(null, { status: 404 });
        return new Response(apk, {
          headers: {
            "Content-Type": "application/vnd.android.package-archive",
            "Content-Disposition": 'attachment; filename="Agent-Boards.apk"',
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
          },
        });
      }
      if (req.method !== "GET") return new Response(null, { status: 405 });
      if (pathname === "/.well-known/assetlinks.json") {
        const association = Bun.file(join(root, "../.well-known/assetlinks.json"));
        if (!(await association.exists())) return new Response(null, { status: 404 });
        return new Response(association, { headers: { "Content-Type": "application/json" } });
      }
      if (pathname.startsWith("/socket/")) {
        const board = pathname.slice(8);
        if (
          isLocalBoardId(board) &&
          allowed.includes(req.headers.get("origin")!) &&
          s.upgrade(req, { data: { board } })
        )
          return;
        return new Response(null, { status: 403 });
      }
      const name =
        pathname === "/" || (pathname.startsWith("/boards/") && isLocalBoardId(pathname.slice(8)))
          ? "index.html"
          : pathname.slice(1);
      if (
        !/^(?:index\.html|viewer\.(?:js|css)|fonts\/[\w./-]+\.woff2|[\w-]+\.woff2)$/.test(name) ||
        name.includes("..")
      )
        return new Response(null, { status: 404 });
      const file = Bun.file(join(root, name));
      if (!(await file.exists())) return new Response(null, { status: 404 });
      return new Response(file, {
        headers: {
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; connect-src 'self' " +
            origin.replace("https:", "wss:") +
            " ws://127.0.0.1:" +
            s.port +
            " data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    },
    websocket: {
      maxPayloadLength: 16 * 1024 * 1024,
      closeOnBackpressureLimit: true,
      open(ws) {
        // A socket that never authenticates must not linger.
        ws.data.timer = setTimeout(() => {
          if (!ws.data.token) ws.close(4003, "Authentication timeout");
        }, opts.authMs ?? 10000);
      },
      message(ws, data) {
        const state = ws.data,
          { board } = state;
        try {
          if (typeof data !== "string") throw Error();
          if (!state.token) {
            if (data.length > MAX_AUTH) throw Error();
            const auth = JSON.parse(data);
            if (typeof auth?.token !== "string" || !store.allowed(board, auth.token))
              return ws.close(4003, "Link expired or revoked");
            state.token = auth.token;
            clearTimeout(state.timer);
            live.add(ws);
            ws.subscribe(board);
            ws.send(JSON.stringify({ review: store.read(board) }));
            let up: WebSocket;
            try {
              up = state.up = new WebSocket(engine);
            } catch {
              return ws.close(4010, "Engine unavailable");
            }
            up.onopen = () => {
              if (ws.readyState !== 1) return up.close();
              up.send(JSON.stringify({ kind: "board", board, msg: { type: "subscribe" } }));
            };
            up.onmessage = (e) => {
              // Only this board's frames cross the gateway.
              try {
                if (typeof e.data !== "string") return;
                const frame = JSON.parse(e.data);
                if (frame.board !== board) return;
                // The web editor renders geometry itself. Herdr's precomputed
                // strokes can dwarf the scene, especially with many rectangles.
                const msg = frame.msg;
                const items = msg?.type === "scene" ? msg.elements : msg?.type === "patch" ? msg.upsert : null;
                let changed = false;
                if (Array.isArray(items)) {
                  for (const item of items) {
                    if (item && Object.hasOwn(item, "paints")) {
                      delete item.paints;
                      changed = true;
                    }
                  }
                }
                if (ws.send(changed ? JSON.stringify(frame) : e.data) === 0) ws.close(4010, "Backpressure");
              } catch {
                return;
              }
            };
            up.onerror = up.onclose = () => ws.close(4010, "Engine disconnected");
            return;
          }
          if (!store.allowed(board, state.token)) return ws.close(4003, "Link expired or revoked");
          const f = parseClientFrame(data);
          if (f) {
            if (f.board !== board || f.msg.type !== "ops" || !validOps(f.msg.ops)) throw Error();
            if (state.up?.readyState !== 1) return ws.close(4010, "Engine unavailable");
            state.up.send(data);
          } else {
            const { version, value } = JSON.parse(data);
            if (typeof value !== "string" || value.length > MAX_REVIEW || !Number.isSafeInteger(version))
              throw Error();
            readReview(value);
            const ok = store.write(board, version, value);
            const reply = JSON.stringify({ review: store.read(board), conflict: !ok });
            ws.send(reply);
            if (ok) ws.publish(board, reply);
          }
        } catch {
          ws.close(4000, "Invalid board message");
        }
      },
      close(ws) {
        live.delete(ws);
        clearTimeout(ws.data.timer);
        ws.data.up?.close();
      },
    },
  });
  // Links can be revoked (by share.ts, another process) or expire while a socket is idle.
  const sweep = setInterval(() => {
    for (const ws of live)
      if (!store.allowed(ws.data.board, ws.data.token!)) ws.close(4003, "Link expired or revoked");
  }, opts.sweepMs ?? 2000);
  sweep.unref();
  const stop = server.stop.bind(server);
  server.stop = (force?: boolean) => {
    clearInterval(sweep);
    return stop(force);
  };
  return server;
}
if (import.meta.main) console.log("Mobile gateway", gateway().url);
