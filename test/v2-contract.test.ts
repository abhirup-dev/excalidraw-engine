import { expect, test } from "bun:test";
import { parse } from "../cli/grammar.ts";
import { contract } from "./support/v2-contract.ts";
import { startEngine } from "./support/v2-engine.ts";

test("V2 contracts match the v0.2.0 baseline", async () => {
  const baseline = await Bun.file(new URL("./fixtures/v2-0.2.0.json", import.meta.url)).json();
  // The upload command uses the existing board files endpoint. Keep every released signature frozen.
  expect(baseline.cli).not.toHaveProperty("upload");
  expect(contract()).toEqual({
    ...baseline,
    cli: {
      ...baseline.cli,
      comment: {
        usage: "board comment [options] <ID> <TEXT>",
        flags: ["--board <ID>", "--if-epoch <ID>", "--json", "--target <URL>", "-h, --help"],
      },
      upload: {
        usage: "board upload [options] <FILE>",
        flags: ["--board <ID>", "--json", "--target <URL>", "-h, --help"],
      },
    },
  });
});

test("the CLI preserves board IDs and the stdin sentinel", () => {
  expect(parse(["--board", "001", "add", "-"])).toMatchObject({ cmd: "add", pos: ["-"], opts: { board: "001" } });
});

test("V2 discovery and agent receipts match the released client contract", async () => {
  const engine = startEngine();
  try {
    const base = engine.origin + "/v2";
    const health = await fetch(base + "/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      service: "herdr-draw-sidecar",
      agentApi: 1,
      protocol: { min: 2, max: 2 },
    });
    const board = base + "/boards/001";
    const post = (url: string, body: object) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client-Id": "contract-test" },
        body: JSON.stringify(body),
      });
    expect((await post(board, {})).status).toBe(201);
    const status = (await (await fetch(board + "/status")).json()) as { epoch: string };
    expect(status).toMatchObject({ board: "001", epoch: expect.any(String), rev: 0 });
    const write = {
      id: "insert",
      ifEpoch: status.epoch,
      ifRev: 0,
      element: { id: "card", type: "rectangle", x: 20, y: 20, width: 120, height: 60 },
    };
    const receipt = { type: "ack", id: write.id, board: "001", epoch: status.epoch, rev: 1, touched: ["card"] };
    const response = await post(board + "/add", write);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(receipt);
    expect(await (await post(board + "/add", write)).json()).toMatchObject({ ...receipt, duplicate: true });
    const snapshot = await fetch(board + "/snapshot");
    expect(await snapshot.json()).toMatchObject({
      board: "001",
      epoch: status.epoch,
      rev: 1,
      elements: [{ id: "card", type: "rectangle", x: 20, y: 20 }],
    });
  } finally {
    engine.stop();
  }
});
