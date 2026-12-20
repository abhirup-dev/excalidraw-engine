import { expect, test } from "bun:test";
import { z } from "zod";
import { BoardClient, boardList } from "../src/board/client.ts";

const health = { service: "herdr-draw-sidecar", agentApi: 1, protocol: { min: 2, max: 2 } };
const board = "design";
const status = { board, epoch: "epoch", rev: 3 };
const postedId = z.object({ id: z.string() });
const ack = { type: "ack", ...status, results: [], elements: [], blocks: [] };

function serve(respond: (request: Request) => unknown | Promise<unknown>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const data = new URL(request.url).pathname === "/v2/health" ? health : await respond(request);
      return Response.json(data);
    },
  });
  const origin = server.url.origin;
  return { server, origin, client: new BoardClient(`${origin}/b/${board}`) };
}

test("the board client preserves shorthand and unknown Excalidraw fields", async () => {
  const element = {
    id: "card".repeat(40),
    type: "future-shape",
    label: { text: "Title" },
    customData: { nested: [1, 2] },
  };
  const { server, client } = serve(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/get")) return { element };
    if (pathname.endsWith("/describe")) return { elements: [element], blocks: [] };
    const { id } = postedId.parse(await request.json());
    return { ...ack, id, created: [element], updated: [] };
  });
  try {
    expect(await client.get(element.id)).toEqual(element);
    expect(await client.scene()).toEqual({ elements: [element], blocks: [] });
    expect(await client.patch({})).toEqual({ created: [element], updated: [] });
  } finally {
    server.stop(true);
  }
});

test("the board client rejects invalid typed response fields with action-specific errors", async () => {
  const { server, client, origin } = serve((request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/snapshots")) return { snapshots: [{ name: "saved", elementCount: -1, createdAt: "date" }] };
    if (pathname.endsWith("/search")) return { elements: [{ id: "broken" }] };
    return { boards: [{ id: "bad board", elements: 0, viewers: 0 }], archived: [] };
  });
  try {
    await expect(client.snapshots()).rejects.toThrow("Invalid v2 snapshots response: missing or invalid snapshots");
    await expect(client.search()).rejects.toThrow("Invalid v2 search response: missing or invalid elements");
    await expect(boardList(origin)).rejects.toThrow("Invalid v2 board list response: missing or invalid board IDs");
  } finally {
    server.stop(true);
  }
});

test("the board client checks the board and transaction IDs independently of receipt shape", async () => {
  let replyBoard = "another";
  let replyId: string | undefined;
  const { server, client } = serve(async (request) => {
    if (request.method === "GET") return { ...status, board: replyBoard };
    const { id } = postedId.parse(await request.json());
    return { ...ack, board: replyBoard, id: replyId ?? id };
  });
  try {
    await expect(client.status()).rejects.toThrow("Invalid v2 status response: missing or invalid board, epoch or rev");
    const receiptError = "Invalid v2 append response: missing or invalid transaction acknowledgement";
    await expect(client.append([])).rejects.toThrow(receiptError);
    replyBoard = board;
    replyId = "wrong-transaction";
    await expect(client.append([])).rejects.toThrow(receiptError);
    replyId = undefined;
    expect(await client.append([])).toMatchObject(ack);
  } finally {
    server.stop(true);
  }
});
