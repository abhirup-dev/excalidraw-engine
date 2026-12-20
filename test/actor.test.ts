import { test, expect } from "bun:test";
import { peerLookup } from "../src/sidecar/identity.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { V2Server } from "../src/sidecar/v2.ts";
import { prepareElements } from "../src/board/editor-scene.ts";
import { sidecarFetch } from "../src/sidecar/http.ts";
import { rect } from "./support/v2-engine.ts";

test("identity is scoped to the connected tailnet peer, shared across lookups and optional", async () => {
  const calls: string[] = [];
  const lookup = peerLookup(async (ip) => {
    calls.push(ip);
    if (ip === "100.64.0.2") throw Error("absent");
    return "alice@example.test";
  });
  for (const ip of ["localhost", "127.0.0.1", "100.63.0.1", "100.128.0.1", "::1"])
    expect(await lookup(ip)).toBeUndefined();
  expect(await lookup("::ffff:100.64.0.1")).toBe("alice@example.test");
  expect(await lookup("100.64.0.1")).toBe("alice@example.test");
  expect(await lookup("100.64.0.2")).toBeUndefined();
  expect(calls).toEqual(["100.64.0.1", "100.64.0.2"]);
});

test("socket and REST actors reach peer deltas and bounded audit pages without ack payloads", async () => {
  const boards = new Registry((raw) => prepareElements(raw));
  const server = new V2Server(boards, { version: "test", instance: "test" });
  const events: object[] = [];
  const peer = { send: (data: string) => events.push(JSON.parse(data)), close: () => {} };
  const writer = { send: () => 1, close: () => {} };
  const fetch = sidecarFetch(boards, "", () => {}, { identity: peerLookup(async () => "peer@test") });
  const request = async (path: string, options?: RequestInit) =>
    fetch(
      new Request("http://127.0.0.1:3123" + path, {
        ...options,
        headers: { host: "127.0.0.1:3123", "content-type": "application/json", "x-actor-name": "Bot" },
      }),
      { port: 3123, requestIP: () => ({ address: "100.64.0.2" }) } as never,
    );
  try {
    for (const ws of [peer, writer]) {
      server.open(ws, ws === writer ? "user@test" : undefined);
      await server.message(
        ws,
        JSON.stringify({ type: "hello", protocol: 2, client: { id: "client", kind: "web", name: "Ada" } }),
      );
      await server.message(ws, JSON.stringify({ type: "sub", create: true, board: "sample" }));
    }
    await server.message(
      writer,
      JSON.stringify({ type: "tx", board: "sample", id: "create", ops: [{ op: "create", element: rect("box") }] }),
    );
    expect(events.at(-1)).toMatchObject({ tx: { actor: { name: "Ada", kind: "human", tailscale: "user@test" } } });
    expect(
      (
        await request("/v2/boards/sample/update", {
          method: "POST",
          body: '{"id":"move","target":"box","fields":{"x":23}}',
        })
      )?.status,
    ).toBe(200);
    expect(events.at(-1)).toMatchObject({ tx: { actor: { name: "Bot", kind: "agent", tailscale: "peer@test" } } });
    const log = "/v2/boards/sample/log";
    const first = (await (await request(log + "?limit=1"))?.json()) as { entries: object[] };
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0]).toMatchObject({ rev: 1, client: "client", actor: { tailscale: "user@test" } });
    expect(first.entries[0]).not.toHaveProperty("ack");
    expect(await (await request(log + "?after=1"))?.json()).toMatchObject({
      entries: [{ rev: 2, actor: { name: "Bot", tailscale: "peer@test" } }],
    });
    expect((await request(log + "?limit=0"))?.status).toBe(400);
    expect((await request("/v2/boards/missing/log"))?.status).toBe(404);
  } finally {
    server.close(peer);
    server.close(writer);
  }
});
