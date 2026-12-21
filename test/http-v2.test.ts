import { afterAll, expect, test } from "bun:test";
import { rect, startEngine } from "./support/v2-engine.ts";

const engine = startEngine();
afterAll(engine.stop);
const root = engine.url.replace("ws:", "http:") + "/boards/";
async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(
    root + path,
    body === undefined
      ? {}
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  );
  return { status: response.status, ...((await response.json()) as Record<string, unknown>) };
}
test("HTTP and sockets share the revision, transaction replay and dry-run boundary", async () => {
  await call("api", {});
  const { epoch, rev } = await call("api/status");
  const tx = { id: "one", ifEpoch: epoch, ifRev: rev, ops: [{ op: "create", element: rect("card") }] };
  expect(await call("api/tx", { ...tx, dryRun: true })).toMatchObject({ rev: 0, dryRun: true, touched: ["card"] });
  expect(await call("api/status")).toMatchObject({ rev: 0, elements: 0 });
  expect(await call("api/tx", tx)).toMatchObject({ rev: 1, touched: ["card"] });
  expect(await call("api/tx", tx)).toMatchObject({ rev: 1, duplicate: true });
  expect(await call("api/tx", { ...tx, id: "stale" })).toMatchObject({
    status: 409,
    code: "precondition_failed",
    rev: 1,
  });
  expect(await call("api/changes?since=0")).toMatchObject({ rev: 1, elements: [{ id: "card" }] });
  expect(await call("api/wait?since=1&timeout=1")).toMatchObject({ rev: 1, timedOut: true });
  expect(await call("api/changes?since=-1")).toMatchObject({ status: 400 });
});
test("HTTP revision guards require an epoch after archive and restore preserve the revision", async () => {
  const board = "recovered";
  expect(await call(board, {})).toMatchObject({ status: 201 });
  expect(await call(board + "/add", { id: "seed", element: rect("keep") })).toMatchObject({ rev: 1 });
  const before = await call(board + "/status");
  expect((await fetch(root + board, { method: "DELETE" })).status).toBe(200);
  expect(await call(board + "/restore", {})).toMatchObject({ status: 200 });
  const current = await call(board + "/status");
  expect(current.rev).toBe(before.rev);
  expect(current.epoch).not.toBe(before.epoch);

  const tx = { id: "delete-keep", ifRev: before.rev, ops: [{ op: "delete", ids: ["keep"] }] };
  expect(await call(board + "/tx", tx)).toMatchObject({
    status: 409,
    code: "precondition_required",
    epoch: current.epoch,
    rev: current.rev,
  });
  expect(await call(board + "/tx", { ...tx, ifEpoch: before.epoch })).toMatchObject({
    status: 409,
    code: "precondition_failed",
  });
  expect(await call(board + "/delete", { id: "shorthand-delete", target: "keep", ifRev: before.rev })).toMatchObject({
    status: 409,
    code: "precondition_required",
  });
  expect(await call(board + "/get?id=keep")).toMatchObject({
    status: 200,
    rev: before.rev,
    element: { id: "keep" },
  });
  expect(
    await call(board + "/update", { id: "move", target: "keep", fields: { x: 20 }, ifEpoch: current.epoch }),
  ).toMatchObject({ status: 200, rev: 2 });
});

test("shorthand previews include derived labels, notify waiters only on commit and survive replay", async () => {
  await call("draft", {});
  const frames: string[] = [];
  await engine.boards.v2Subscribe(
    { client: { id: "observer", kind: "web" }, actor: { kind: "human" }, send: (s) => frames.push(s) },
    "draft",
  );
  const add = {
    id: "add",
    element: { id: "a", type: "rectangle", x: 1, y: 2, width: 150, height: 90, label: { text: "Alpha" } },
  };
  const preview = await call("draft/add", { ...add, dryRun: true });
  expect(preview.touched).toContain("a-label");
  expect(frames).toHaveLength(1);
  const waiting = call("draft/wait?since=0&timeout=2000");
  expect(await call("draft/add", add)).toMatchObject({ rev: 1 });
  expect((await waiting).rev).toBe(1);
  expect(frames).toHaveLength(2);
  expect(await call("draft/add", add)).toMatchObject({ duplicate: true, rev: 1 });
  expect(await call("draft/get?id=a")).toMatchObject({ element: { id: "a" } });
  expect(await call("draft/describe")).toMatchObject({ rev: 1, comments: [] });
  expect(await call("draft/snapshot", { id: "save", name: "before" })).toMatchObject({ rev: 2 });
  expect(await call("draft/update", { id: "up", target: "a", fields: { x: 10 } })).toMatchObject({ rev: 3 });
  expect(await call("draft/arrange", { id: "move", moves: [{ id: "a", x: 30, y: 40 }] })).toMatchObject({ rev: 4 });
  expect(await call("draft/delete", { id: "del", target: "a" })).toMatchObject({ rev: 5 });
  expect(
    await call("draft/restore-snapshot", {
      id: "restore",
      name: "before",
      ifRev: 5,
      ifEpoch: (await call("draft/status")).epoch,
    }),
  ).toMatchObject({ rev: 6 });
  expect((await call("draft/export")).elements).toContainEqual(expect.objectContaining({ id: "a" }));
  expect(await call("draft/clear", { id: "clear" })).toMatchObject({ status: 409 });
  expect(
    await call("draft/clear", { id: "clear", ifRev: 6, ifEpoch: (await call("draft/status")).epoch }),
  ).toMatchObject({ rev: 7 });
});
test("coarse writes, Mermaid, images, rendering and camera", async () => {
  await call("media", {});
  const elements = [{ id: "a", type: "rectangle", x: 0, y: 0, width: 90, height: 60 }];
  expect(await call("media/import", { id: "seed", elements, force: true })).toMatchObject({ rev: 1 });
  expect(
    await call("media/replace", {
      id: "new",
      elements: [{ ...elements[0], id: "b" }],
      ifRev: 1,
      ifEpoch: (await call("media/status")).epoch,
    }),
  ).toMatchObject({
    rev: 2,
  });
  expect(await call("media/block", { id: "flow", target: "flow", source: "flowchart LR\n A --> B" })).toMatchObject({
    rev: 3,
    block: { id: "flow", source: "flowchart LR\n A --> B" },
    status: "created",
  });
  expect(await call("media/screenshot", { format: "svg" })).toMatchObject({ success: true, format: "svg" });
  expect(await call("media/camera", { action: "fit" })).toMatchObject({ status: 409 });
  expect(
    await call("media/image", {
      id: "pic",
      element: { id: "p", type: "image", x: 0, y: 0, width: 40, height: 40, fileId: "f" },
    }),
  ).toMatchObject({ rev: 4, touched: ["p"] });
  expect(await call("media/tx", { id: "bad", ops: [null] })).toMatchObject({ status: 400 });
  expect(await call("missing/status")).toMatchObject({ status: 404 });
});

test("legacy REST endpoints cannot create boards or change V2 revisions", async () => {
  const base = engine.server.url;
  expect(await call("cutover", {})).toMatchObject({ status: 201 });
  expect(await call("cutover/add", { id: "seed", element: rect("keep") })).toMatchObject({ rev: 1 });
  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/boards"],
    ["GET", "/b/cutover/health"],
    ["GET", "/b/cutover/api/elements"],
    ["POST", "/b/absent/api/elements"],
    ["POST", "/b/cutover/api/elements"],
    ["DELETE", "/b/cutover/api/elements/clear"],
  ] as const) {
    const response = await fetch(new URL(path, base), {
      method,
      redirect: "manual",
      ...(method === "POST"
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(rect("old")) }
        : {}),
    });
    expect(response.status).toBe(404);
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.has("deprecation")).toBe(false);
  }
  expect(await call("absent/status")).toMatchObject({ status: 404 });
  expect(await call("cutover/status")).toMatchObject({ rev: 1, elements: 1 });
  expect(await call("cutover/get?id=keep")).toMatchObject({ element: { id: "keep" } });
});

test("v2 agent shorthand normalizes top-level text and both arrow endpoint forms", async () => {
  await call("refs", {});
  for (const [id, x] of [
    ["one", 10],
    ["two", 310],
  ] as const) {
    const add = await call("refs/add", {
      id,
      element: { type: "rectangle", id, x, y: 0, width: 100, height: 80, text: id },
    });
    expect(add.elements).toContainEqual(expect.objectContaining({ id: id + "-label", text: id }));
  }
  const updated = await call("refs/update", { id: "rename", target: "one", fields: { text: "First" } });
  expect(updated.elements).toContainEqual(expect.objectContaining({ id: "one-label", text: "First" }));
  for (const [id, ends] of [
    ["legacy", { startElementId: "one", endElementId: "two" }],
    ["direct", { start: { id: "one" }, end: { id: "two" } }],
  ] as const) {
    for (const dryRun of [true, false]) {
      const r = await call("refs/add", { id, element: { id, type: "arrow", x: 0, y: 0, ...ends }, dryRun });
      expect(r.elements).toContainEqual(
        expect.objectContaining({
          id,
          startBinding: expect.objectContaining({ elementId: "one" }),
          endBinding: expect.objectContaining({ elementId: "two" }),
        }),
      );
    }
  }
});

test("a quiet long poll outlasts Bun's default socket timeout", async () => {
  await call("quiet", {});
  const [timeout, wake] = await Promise.all([
    call("quiet/wait?since=0&timeout=13000"),
    (async () => {
      await call("delayed", {});
      const waiting = call("delayed/wait?since=0");
      await Bun.sleep(11500);
      await call("delayed/tx", { id: "wake", ops: [{ op: "create", element: rect("wake") }] });
      return waiting;
    })(),
  ]);
  expect(timeout).toMatchObject({ status: 200, timedOut: true, rev: 0 });
  expect(wake).toMatchObject({ status: 200, timedOut: false, rev: 1 });
}, 25000);

test("compressed snapshot validates epoch and revision and resumes through an intervening edit", async () => {
  await call("bootstrap", {});
  const url = root + "bootstrap/snapshot";
  const first = await fetch(url, { headers: { "accept-encoding": "gzip" } });
  expect(first.status).toBe(200);
  expect(first.headers.get("content-encoding")).toBe("gzip");
  const state = (await first.json()) as { epoch: string; rev: number };
  const etag = first.headers.get("etag")!;
  expect(etag).toContain(state.epoch + ":0");
  const conditional = () => fetch(url, { headers: { "if-none-match": etag } });
  expect((await conditional()).status).toBe(304);
  await call("bootstrap/tx", { id: "gap", ops: [{ op: "create", element: rect("gap") }] });
  const answers: unknown[] = [];
  await engine.boards.v2Subscribe(
    { client: { id: "test", kind: "web" }, actor: { kind: "human" }, send: (s) => answers.push(JSON.parse(s)) },
    "bootstrap",
    state,
  );
  expect(answers).toMatchObject([{ type: "delta", from: 0, rev: 1, elements: [{ id: "gap" }] }]);
  expect((await conditional()).status).toBe(200);
  await engine.boards.lifecycle("bootstrap", "archive");
  await engine.boards.lifecycle("bootstrap", "restore");
  expect((await conditional()).headers.get("etag")).not.toContain(state.epoch);
});

test("public HTTP guide examples execute on a fresh board and reject stale history", async () => {
  const guide = await Bun.file("docs/HTTP-v2.md").text();
  const examples = [...guide.matchAll(/```json\n([^\n]+)\n```/g)].map((m) => JSON.parse(m[1]!));
  expect(examples).toHaveLength(3);
  expect(await call("guide", {})).toMatchObject({ status: 201 });
  const { epoch } = await call("guide/describe");
  for (const example of examples.slice(0, 2)) expect(example.ifEpoch).toBe("E");
  const add = { ...examples[0], ifEpoch: epoch };
  expect(await call("guide/add", { ...add, dryRun: true })).toMatchObject({ rev: 0, dryRun: true, touched: ["card"] });
  expect(await call("guide/add", add)).toMatchObject({ rev: 1, touched: ["card"] });
  expect(await call("guide/add", add)).toMatchObject({ rev: 1, duplicate: true });
  expect(await call("guide/tx", { ...examples[1], ifEpoch: "old" })).toMatchObject({ status: 409 });
  expect(await call("guide/tx", { ...examples[1], ifEpoch: epoch })).toMatchObject({ rev: 2, touched: ["card"] });
  expect(await call("guide/get?id=card")).toMatchObject({ element: { x: 90 } });
  expect(await call("guide/capture", examples[2])).toMatchObject({
    rev: 2, count: 1, findings: [], image: { format: "png", width: 480, height: 240 },
  });
});

test("an empty clear has a durable receipt but its preview leaves no receipt", async () => {
  await call("empty-clear", {});
  const clear = { id: "clear-once", force: true };
  const preview = { id: "preview", force: true };
  expect(await call("empty-clear/clear", { ...preview, dryRun: true })).toMatchObject({ rev: 0, dryRun: true });
  expect(await call("empty-clear/clear", clear)).toMatchObject({ rev: 0 });
  expect(
    await call("empty-clear/add", { id: "later", element: { id: "safe", type: "rectangle", x: 0, y: 0 } }),
  ).toMatchObject({ rev: 1 });
  expect(await call("empty-clear/clear", clear)).toMatchObject({ rev: 0, duplicate: true });
  expect(await call("empty-clear/get?id=safe")).toMatchObject({ rev: 1, element: { id: "safe" } });
  expect(await call("empty-clear/clear", preview)).toMatchObject({ rev: 2, touched: ["safe"] });
});

test("shorthand batches commit together or leave the board untouched", async () => {
  await call("batch", {});
  const card = { id: "first", type: "rectangle", x: 3, y: 5, width: 20, height: 10 };
  expect((await call("batch/add", { id: "bad", elements: [card, null] })).status).toBe(400);
  expect(await call("batch/status")).toMatchObject({ rev: 0, elements: 0 });
  const batch = { id: "pair", elements: [card, { ...card, id: "second" }] };
  expect(await call("batch/add", batch)).toMatchObject({ rev: 1 });
  expect(await call("batch/add", batch)).toMatchObject({ rev: 1 });
  expect(await call("batch/status")).toMatchObject({ rev: 1, elements: 2 });
});
