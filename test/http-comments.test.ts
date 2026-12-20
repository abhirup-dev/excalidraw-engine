import { expect, test } from "bun:test";
import { Comments } from "../src/core/comments.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { type Thread, readReview } from "../src/protocol/comments.ts";
import { MAX_REVIEW } from "../src/protocol/ops.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { startEngine } from "./support/v2-engine.ts";

const board = "review";
const human = { client: "reviewer", actor: { kind: "human", name: "Reviewer" } } as const;
const agent = { client: "bot-1", actor: { kind: "agent", name: "Diagram bot" } } as const;
const question = { id: "question", text: "Please update the diagram", created: 1, links: ["shape"] };
const thread = {
  id: "topic",
  ids: ["shape"],
  created: 1,
  resolved: true,
  messages: [question],
} satisfies Thread;

async function fixture() {
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const comments = new Comments(store);
  const boards = new Registry(
    async () => [],
    () => {},
    { store, comments },
  );
  const engine = startEngine(boards);
  const url = `${engine.origin}/v2/boards/${board}`;
  const close = () => {
    engine.stop();
    db.close();
  };
  const call = async <Body extends object = Record<string, unknown>>(path: string, body?: object) => {
    const response = await fetch(
      url + path,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Client-Id": agent.client,
              "X-Actor-Name": agent.actor.name,
            },
            body: JSON.stringify(body),
          },
    );
    return { status: response.status, ...((await response.json()) as Body) };
  };
  try {
    const { epoch } = await call<{ epoch: string }>("", {});
    return { url, call, epoch, boards, close };
  } catch (error) {
    close();
    throw error;
  }
}

type Reply = { board: string; epoch: string; rev: number; thread: string; message: string };
type ReviewFrame = { review: { version: number; epoch: string; value: string }; conflict: boolean };

test("concurrent HTTP replies preserve the thread, reach live subscribers and appear in wait and audit", async () => {
  const { call, epoch, boards, close } = await fixture();
  try {
    expect(await call("/comments")).toEqual({ status: 200, board, epoch, rev: 0, comments: [] });
    const reviewFrames: ReviewFrame[] = [];
    const originFrames: ReviewFrame[] = [];
    const reviewer = { send: (text: string) => reviewFrames.push(JSON.parse(text)), close() {} };
    const origin = { send: (text: string) => originFrames.push(JSON.parse(text)), close() {} };
    const live = boards.reviewerSubscribe(board, reviewer);
    boards.reviewerSubscribe(board, origin);
    const labels = { shape: "Diagram" };
    await live.changeComments({ version: 0, ops: [{ op: "comment.put", thread }], labels }, human, epoch, origin);
    expect(originFrames).toHaveLength(0);
    const initial = { ...thread, messages: [{ ...question, author: human.actor }] };
    expect(await call("/comments")).toEqual({ status: 200, board, epoch, rev: 1, comments: [initial] });

    const v2Frames: unknown[] = [];
    await boards.v2Subscribe(
      {
        client: { id: "observer", kind: "web" },
        actor: { kind: "human" },
        send: (text) => v2Frames.push(JSON.parse(text)),
      },
      board,
    );
    const wait = call<{ rev: number }>(`/wait?since=1&epoch=${epoch}&timeout=2000`);
    const texts = ["Updated the diagram.", "Added a label."];
    const attempted = await Promise.all(
      texts.map(async (text) => ({
        text,
        receipt: await call<Reply>("/reply", { thread: thread.id, text, ifEpoch: epoch }),
      })),
    );
    const replies = attempted.map(({ receipt }) => receipt);
    expect(replies.map(({ rev }) => rev).sort()).toEqual([2, 3]);
    const messages = attempted.map(({ receipt, text }) => {
      expect(receipt).toEqual({
        status: 200,
        board,
        epoch,
        rev: receipt.rev,
        thread: thread.id,
        message: expect.any(String),
      });
      return { id: receipt.message, text, links: [], created: expect.any(Number), author: agent.actor };
    });
    expect(replies[0]?.message).not.toBe(replies[1]?.message);
    const ordered = replies[0]?.rev === 2 ? messages : messages.reverse();
    const updated = { ...initial, messages: [...initial.messages, ...ordered] };
    expect(await call("/comments")).toEqual({ status: 200, board, epoch, rev: 3, comments: [updated] });

    const change = await wait;
    expect([2, 3]).toContain(change.rev);
    expect(change).toMatchObject({
      status: 200,
      timedOut: false,
      comments: [{ ...initial, messages: updated.messages.slice(0, change.rev) }],
    });
    expect(v2Frames.slice(1)).toMatchObject([
      { type: "delta", rev: 2, tx: agent, comments: [{ ...initial, messages: updated.messages.slice(0, 2) }] },
      { type: "delta", rev: 3, tx: agent, comments: [updated] },
    ]);
    expect(reviewFrames.map((frame) => frame.review.version)).toEqual([1, 2, 3]);
    expect(originFrames).toEqual(reviewFrames.slice(1));
    expect(readReview(reviewFrames[2]?.review.value ?? null)).toEqual({ labels, threads: [updated] });
    expect(await call("/log?after=1")).toMatchObject({
      entries: [
        { rev: 2, ...agent, summary: { comments: ["comment.put"] } },
        { rev: 3, ...agent, summary: { comments: ["comment.put"] } },
      ],
    });
  } finally {
    close();
  }
});

test("invalid, missing, oversized and stale replies leave the discussion unchanged", async () => {
  const { call, epoch, url, boards, close } = await fixture();
  try {
    const reviewer = { send() {}, close() {} };
    const live = boards.reviewerSubscribe(board, reviewer);
    await live.changeComments({ version: 0, ops: [{ op: "comment.put", thread }], labels: {} }, human, epoch);
    const before = await call("/comments");
    const valid = { thread: thread.id, text: "Reply", ifEpoch: epoch };
    expect(await call("/reply", { thread: thread.id, text: "Reply" })).toMatchObject({ status: 400, code: "invalid" });
    expect(await call("/reply", { ...valid, text: " \n" })).toMatchObject({ status: 400, code: "invalid" });
    expect(await call("/reply", { ...valid, thread: "absent" })).toMatchObject({ status: 404, code: "not_found" });
    expect(await call("/reply", { ...valid, text: "x".repeat(MAX_REVIEW) })).toMatchObject({
      status: 413,
      code: "too_large",
    });
    expect(await call("/comments")).toEqual(before);
    expect((await fetch(url, { method: "DELETE" })).status).toBe(200);
    expect(await call("/restore", {})).toMatchObject({ status: 200 });
    const restored = await call("/comments");
    expect(restored.epoch).not.toBe(epoch);
    expect(await call("/reply", valid)).toMatchObject({
      status: 409,
      code: "precondition_failed",
      epoch: restored.epoch,
      rev: before.rev,
    });
    expect(await call("/comments")).toEqual({ ...before, epoch: restored.epoch });
    expect(await call("/reply", { ...valid, ifEpoch: restored.epoch })).toMatchObject({ status: 200, rev: 2 });
  } finally {
    close();
  }
});
