import { expect, test } from "bun:test";
import { parse } from "../cli/grammar.ts";
import { contract } from "./support/v2-contract.ts";
import { startEngine } from "./support/v2-engine.ts";

test("V2 contracts match the v0.2.0 baseline", async () => {
  const baseline = await Bun.file(new URL("./fixtures/v2-0.2.0.json", import.meta.url)).json();
  // Explicit CLI additions. HTTP and socket contracts still match the original fixture.
  expect(parse(["block", "put", "demo", "flowchart LR; A-->B"]).pos).toEqual(["put", "demo", "flowchart LR; A-->B"]);
  expect(contract()).toEqual({
    ...baseline,
    cli: {
      ...baseline.cli,
      capture: {
        usage: "board capture [options]",
        flags: [
          "--board <ID>",
          "--format <TYPE>",
          "--frame-id <ID>",
          "--full",
          "--group <ID>",
          "--ids <IDS>",
          "--json",
          "--out <FILE>",
          "--region <X,Y,W,H>",
          "--scale <N>",
          "--strict",
          "--target <URL>",
          "--theme <THEME>",
          "-h, --help",
        ],
      },
      "export-store": { usage: "board export-store [options] <ID> [FILE]", flags: ["--json", "-h, --help"] },
      "restore-backup": { usage: "board restore-backup [options] <FILE>", flags: ["--json", "-h, --help"] },

      mermaid: {
        usage: "board mermaid [options] <FILE>",
        flags: [
          "--elbow",
          "--font-size <N>",
          "--format <TYPE>",
          "--json",
          "--out <FILE>",
          "--padding <N>",
          "--scale <N>",
          "--theme <THEME>",
          "--transparent",
          "-h, --help",
        ],
      },
      render: {
        usage: "board render [options] <FILE>",
        flags: [
          "--all-frames",
          "--format <TYPE>",
          "--frame-id <ID>",
          "--json",
          "--out <FILE>",
          "--padding <N>",
          "--scale <N>",
          "--theme <THEME>",
          "--transparent",
          "-h, --help",
        ],
      },
      link: {
        usage: "board link [options]",
        flags: ["--board <ID>", "--json", "--share", "--target <URL>", "-h, --help"],
      },
      comment: {
        usage: "board comment [options] <ID> <TEXT>",
        flags: ["--board <ID>", "--if-epoch <ID>", "--json", "--target <URL>", "-h, --help"],
      },
      annotate: {
        usage: "board annotate [options] <FILE> <JSON>",
        flags: [
          "--board <ID>",
          "--dry-run",
          "--if-epoch <ID>",
          "--if-rev <N>",
          "--json",
          "--target <URL>",
          "--tx-id <ID>",
          "-h, --help",
        ],
      },
      upload: {
        usage: "board upload [options] <FILE>",
        flags: ["--board <ID>", "--json", "--target <URL>", "-h, --help"],
      },
      block: {
        usage: "board block [options] <OP> [ID] [SOURCE]",
        flags: [
          "--at <X,Y>",
          "--board <ID>",
          "--dry-run",
          "--expect-source <SOURCE>",
          "--full",
          "--if-epoch <ID>",
          "--if-rev <N>",
          "--json",
          "--target <URL>",
          "--tx-id <ID>",
          "-h, --help",
        ],
      },
      screenshot: {
        usage: "board screenshot [options]",
        flags: [
          "--board <ID>",
          "--format <TYPE>",
          "--json",
          "--out <FILE>",
          "--region <X,Y,W,H>",
          "--scale <N>",
          "--target <URL>",
          "--theme <THEME>",
          "-h, --help",
        ],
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
