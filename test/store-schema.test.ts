import { describe, expect, test } from "bun:test";
import { complete } from "../src/core/ingest.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { decodeSnapshotContent, decodeTxRecord } from "../src/core/store-schema.ts";

const element = complete({ id: "box", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }, 1);
const block = { id: "flow", source: "flowchart LR\nA-->B", x: 0, y: 0, members: ["flow:a"] };

describe("persisted store schemas", () => {
  test("decodes valid snapshots and transaction receipts without changing their content", () => {
    const content = { elements: [element], blocks: [block] };
    expect(decodeSnapshotContent(content)).toEqual(content);

    const receipt = {
      board: "b",
      rev: 1,
      epoch: "epoch",
      client: "cli",
      txId: "tx",
      actor: { kind: "human", name: "Ada" },
      at: 10,
      summary: { ops: { create: 1 }, changed: 1 },
      ack: { rev: 1, results: [], elements: [element], blocks: [{ id: "flow", block }] },
    };
    expect(decodeTxRecord(receipt)).toEqual(receipt);
    expect(() => decodeTxRecord({ ...receipt, ack: {} })).toThrow();
    expect(() => decodeTxRecord({ ...receipt, ack: { ...receipt.ack, rev: 2 } })).toThrow(/revision/);
    expect(() =>
      decodeTxRecord({ ...receipt, ack: { ...receipt.ack, results: [{ id: "a", status: "wrong" }] } }),
    ).toThrow();
  });

  test("rejects malformed snapshot members and receipt payloads", () => {
    expect(() => decodeSnapshotContent({ elements: [{ id: "broken" }], blocks: [] })).toThrow();
    expect(() => decodeSnapshotContent({ elements: [], blocks: [{ ...block, members: [] }] })).toThrow();
    expect(() =>
      decodeTxRecord({
        board: "b",
        rev: 1,
        epoch: "epoch",
        client: "cli",
        txId: "tx",
        actor: { kind: "human" },
        at: 10,
        summary: {},
        ack: { rev: 1, results: [], elements: [{ id: "broken" }] },
      }),
    ).toThrow();
  });

  test("validates compressed snapshots and records at SQLite read boundaries", () => {
    const db = openDatabase(":memory:");
    const store = new SqliteStore(db);
    store.createBoard("b", { now: 1, epoch: "epoch" });
    store.putSnapshot("b", { name: "ok", rev: 0, createdAt: 1, elements: [element], blocks: [block] });
    expect(store.snapshot("b", "ok")?.elements).toEqual([element]);

    const corrupt = Bun.gzipSync(new TextEncoder().encode(JSON.stringify({ elements: [{ id: "bad" }], blocks: [] })));
    db.query("UPDATE snapshots SET content=? WHERE board='b' AND name='ok'").run(corrupt);
    expect(() => store.snapshot("b", "ok")).toThrow();

    store.recordTx({
      board: "b",
      rev: 1,
      epoch: "epoch",
      client: "cli",
      txId: "tx",
      actor: { kind: "human" },
      at: 2,
      summary: {},
      ack: { rev: 1, results: [], elements: [] },
    });
    expect(store.findTx("b", "cli", "tx")?.txId).toBe("tx");
    db.query("UPDATE tx SET ack=? WHERE board='b' AND rev=1").run(JSON.stringify({ elements: [{ id: "bad" }] }));
    expect(() => store.findTx("b", "cli", "tx")).toThrow();

    store.recordTx(
      {
        board: "b",
        rev: 0,
        epoch: "epoch",
        client: "cli",
        txId: "receipt",
        actor: { kind: "human" },
        at: 3,
        summary: {},
        ack: { rev: 0, results: [], elements: [] },
      },
      true,
    );
    expect(store.findTx("b", "cli", "receipt")?.txId).toBe("receipt");
    db.query("UPDATE noop_receipts SET receipt=? WHERE tx_id='receipt'").run(JSON.stringify({ txId: "corrupt" }));
    expect(() => store.findTx("b", "cli", "receipt")).toThrow();
    db.close();
  });
});
