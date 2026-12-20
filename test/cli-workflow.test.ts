import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/sidecar/boards.ts";
import { openDatabase } from "../src/core/schema.ts";
import { Comments } from "../src/core/comments.ts";
import { SqliteStore } from "../src/core/store.ts";
import { prepareElements } from "../src/board/editor-scene.ts";
import { startEngine } from "./support/v2-engine.ts";
import { layoutWarnings } from "../src/board/layout-warnings.ts";

test("layout flags overlaps but not touching boxes or frame containment", () => {
  const box = (id: string, x: number) => ({ id, x, y: 0, width: 40, height: 40, type: "rectangle" });
  expect(layoutWarnings([box("a", 0), box("b", 20), box("c", 60), { ...box("frame", 0), type: "frame" }])).toEqual([
    "a has overlapping bounds",
    "b has overlapping bounds",
  ]);
});

test("board can open a link and reply as the selected agent without overwriting the reviewer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-launch-"));
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const comments = new Comments(store);
  const engine = startEngine(
    new Registry(
      (raw) => prepareElements(raw),
      () => {},
      { store, comments },
    ),
  );
  try {
    const launcher = join(dir, process.platform === "darwin" ? "open" : "xdg-open");
    writeFileSync(launcher, '#!/bin/sh\nprintf "%s" "$1" > "$OPENED"\n', { mode: 0o755 });
    const run = async (...args: string[]) => {
      const child = Bun.spawn(
        [process.execPath, "cli/board.ts", ...args, "--board", "001", "--target", engine.origin, "--json"],
        {
          env: { ...process.env, PATH: dir, OPENED: join(dir, "opened"), AGENT_BOARDS_ACTOR: "Review agent" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const out = await new Response(child.stdout).text();
      expect(await child.exited, out).toBe(0);
      return JSON.parse(out);
    };
    await run("create");
    const byLink = async (...extra: string[]) => {
      const child = Bun.spawn(
        [process.execPath, "cli/board.ts", "status", "--target", engine.origin + "/b/001", "--json", ...extra],
        {
          env: { ...process.env, BOARD: "wrong" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      return { code: await child.exited, text: await new Response(child.stdout).text() };
    };
    expect(JSON.parse((await byLink()).text).board).toBe("001");
    expect((await byLink("--board", "other")).code).not.toBe(0);
    await run("open");
    expect(readFileSync(join(dir, "opened"), "utf8")).toBe(engine.origin + "/b/001");
    const thread = {
      id: "topic",
      created: 1,
      resolved: false,
      ids: [],
      messages: [{ id: "first", created: 1, text: "Check me", links: [] }],
    };
    comments.commit(
      "001",
      { version: 0, labels: {}, ops: [{ op: "comment.put", thread }] },
      { client: "test", actor: { kind: "human" } },
    );
    const listing = async (query: string) =>
      ((await (await fetch(engine.origin + "/v2/boards" + query)).json()) as { boards: unknown[] }).boards[0];
    expect(await listing("")).toEqual({ id: "001", elements: 0, viewers: 0 });
    expect(await listing("?include=activity")).toMatchObject({
      id: "001",
      rev: 1,
      updatedAt: expect.any(Number),
      lastEditedAt: expect.any(Number),
      openComments: 1,
    });
    const initial = await run("comments");
    expect(initial.comments[0].messages).toHaveLength(1);
    await run("reply", "topic", "Done", "--if-epoch", initial.epoch);
    const update = await run("wait", "--since", String(initial.rev), "--epoch", initial.epoch, "--timeout", "200");
    expect(update.comments[0].messages).toMatchObject([
      { text: "Check me" },
      { text: "Done", author: { kind: "agent", name: "Review agent" } },
    ]);
    await run("add", JSON.stringify({ id: "box", type: "rectangle", x: 0, y: 0 }));
    const posted = await run("comment", "box", "Please review", "--if-epoch", initial.epoch);
    const after = await run("comments");
    expect(after.comments.find((t: { id: string }) => t.id === posted.thread)).toMatchObject({
      ids: ["box"], messages: [{ id: posted.message, text: "Please review", author: { name: "Review agent" } }],
    });
    for (const [target, ifEpoch, status] of [["box", "stale", 409], ["missing", initial.epoch, 404]]) {
      const res = await fetch(engine.origin + "/v2/boards/001/comment", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ target, ifEpoch, text: "stale" }),
      });
      expect(res.status).toBe(status);
    }
    expect((await run("comments")).rev).toBe(after.rev);
  } finally {
    engine.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid session metadata still permits CLI discovery and an unavailable launcher suggests a link", async () => {
  const engine = startEngine();
  try {
    for (const args of [["list"], ["open", "--board", "001"]]) {
      const child = Bun.spawn([process.execPath, "cli/board.ts", ...args, "--target", engine.origin, "--json"], {
        env: { ...process.env, PATH: "/nonexistent", AGENT_BOARDS_ACTOR: "   ", CODEX_THREAD_ID: "é".repeat(150) },
        stdout: "pipe",
        stderr: "pipe",
      });
      const text = await new Response(child.stdout).text();
      expect(await child.exited, text).toBe(args[0] === "list" ? 0 : 1);
      if (args[0] === "open") expect(JSON.parse(text).message).toContain("board link");
    }
  } finally {
    engine.stop();
  }
});
