import { describe, expect, test } from "bun:test";
import { complete } from "../src/core/ingest.ts";
import { clockSchema, opProblem, opSchema, opsProblem } from "../src/protocol/ops.ts";

const element = complete({ id: "box", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }, 1);
const block = { id: "flow", source: "flowchart LR\nA-->B", x: 0, y: 0, members: ["flow:a"] };

describe("operation schemas", () => {
  test("accepts each operation variant and retains additional wire fields", () => {
    const operations = [
      { op: "create", element },
      {
        op: "set",
        id: "box",
        fields: { x: 2 },
        unset: [],
        base: { version: 1, nonce: -2 },
        clock: { version: 2, nonce: 3 },
      },
      { op: "delete", ids: ["box"] },
      { op: "restore", ids: ["box"] },
      { op: "block.put", block },
      { op: "block.delete", id: "flow" },
      { op: "snapshot.save", name: "before" },
    ];
    for (const operation of operations)
      expect(opSchema.safeParse(operation).success, JSON.stringify(operation)).toBe(true);
    expect(opSchema.parse({ op: "delete", ids: ["x"], future: true })).toMatchObject({ future: true });
  });

  test("validates clocks with integer version and nonce and a non-negative version", () => {
    for (const clock of [
      { version: 0, nonce: -1 },
      { version: 1, nonce: 0 },
    ])
      expect(clockSchema.safeParse(clock).success).toBe(true);
    for (const clock of [
      { version: -1, nonce: 1 },
      { version: 1.5, nonce: 1 },
      { version: 1, nonce: 1.5 },
    ])
      expect(clockSchema.safeParse(clock).success).toBe(false);
    expect(opProblem({ op: "set", id: "x", fields: {}, base: { version: "1", nonce: 1 } })).toBe(
      "op set: base is not a clock",
    );
  });

  test("preserves operation diagnostic wording and semantic protections", () => {
    const invalid: [unknown, RegExp][] = [
      [{ op: "create", element: { id: "x" } }, /^op create: type: expected a non-empty string;/],
      [{ op: "set", id: "x", fields: { version: 2 } }, /^op set: cannot set version$/],
      [{ op: "set", id: "x", fields: { x: undefined } }, /^op set: x undefined \(remove fields with unset\)$/],
      [{ op: "set", id: "x", fields: { x: 1 }, unset: ["x"] }, /^op set: x both set and unset$/],
      [{ op: "set", id: "x", fields: {}, unset: ["id"] }, /^op set: cannot unset id$/],
      [{ op: "delete", ids: [] }, /^op delete: ids expected a non-empty list of strings$/],
      [{ op: "block.put", block: { id: "flow" } }, /^op block.put: source: non-empty text up to 50000 characters;/],
      [{ op: "block.delete", id: "bad id" }, /^op block.delete: id is not a block id$/],
      [{ op: "snapshot.save", name: "" }, /^op snapshot.save: name expected \(up to 200 characters\)$/],
      [{ op: "move" }, /^op: unknown op "move"$/],
    ];
    for (const [operation, expected] of invalid) expect(opProblem(operation)).toMatch(expected);
  });

  test("retains the ops list envelope error and index prefix", () => {
    expect(opsProblem([])).toBe("ops: expected a non-empty array");
    expect(opsProblem([{ op: "set", id: "x", fields: { type: "ellipse" } }])).toBe("ops[0] set: cannot set type");
  });
});
