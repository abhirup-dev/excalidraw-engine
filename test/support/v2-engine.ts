// An in-process engine for v2 tests: a Registry (in-memory store unless one is given) behind Bun.serve with the
// sidecar's HTTP routes and the /v2 socket (compressed, as the engine serves it), on a random 127.0.0.1 port.
import { prepareElements } from "../../src/board/editor-scene.ts";
import { complete } from "../../src/core/ingest.ts";
import type { CanonicalElement } from "../../src/protocol/index.ts";
import { Registry } from "../../src/sidecar/boards.ts";
import { type SocketData, sidecarFetch } from "../../src/sidecar/http.ts";
import { V2Server } from "../../src/sidecar/v2.ts";

export function startEngine(boards = new Registry((raw) => prepareElements(raw))) {
  const v2 = new V2Server(boards, { version: "test", instance: "instance-1" });
  const server = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: sidecarFetch(boards, "", () => {}),
    websocket: {
      perMessageDeflate: true,
      open: (ws) => (ws.data?.v2 ? v2.open(ws) : undefined),
      message: (ws, d) =>
        ws.data?.v2 ? void v2.message(ws, typeof d === "string" ? d : new Uint8Array(d)) : undefined,
      drain: (ws) => (ws.data?.v2 ? v2.drain(ws) : undefined),
      close: (ws) => (ws.data?.v2 ? v2.close(ws) : undefined),
    },
  });
  return {
    boards,
    v2,
    server,
    origin: server.url.origin,
    url: `ws://127.0.0.1:${server.port}/v2`,
    stop: () => server.stop(true),
  };
}

/** Polls `read` until it returns something truthy. */
export async function until<T>(read: () => T | undefined | false | null, what: string, ms = 8000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    const v = read();
    if (v) return v;
    if (performance.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

/** A complete rectangle element. */
export const rect = (id: string, x = 0) =>
  complete({ id, type: "rectangle", x, y: 0, width: 20, height: 20 }, 1) as unknown as CanonicalElement;

export async function boardRequest(origin: string, board: string, action: string, body?: object) {
  return fetch(
    origin + "/v2/boards/" + board + "/" + action,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: crypto.randomUUID(), ...body }),
        },
  );
}
