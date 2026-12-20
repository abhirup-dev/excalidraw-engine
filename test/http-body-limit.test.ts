import { afterAll, expect, test } from "bun:test";
import { MAX_MESSAGE_BYTES } from "../src/protocol/v2.ts";
import { agentApi } from "../src/sidecar/agent-api.ts";
import { startEngine } from "./support/v2-engine.ts";

const engine = startEngine();
afterAll(engine.stop);

test("camera and screenshot reject oversized bodies before JSON parsing, including streamed bodies", async () => {
  const root = engine.url.replace("ws:", "http:") + "/boards/limits";
  expect((await fetch(root, { method: "POST", body: "{}" })).ok).toBe(true);
  for (const action of ["camera", "screenshot"]) {
    const url = root + "/" + action;
    const bytes = new Uint8Array(MAX_MESSAGE_BYTES + 1);
    const streamed = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, MAX_MESSAGE_BYTES));
        controller.enqueue(bytes.subarray(MAX_MESSAGE_BYTES));
        controller.close();
      },
    });
    for (const body of [bytes, streamed]) {
      const response = await agentApi(engine.boards, new Request(url, { method: "POST", body }), "limits", action);
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ code: "too_large" });
    }
  }
});

test("a restore during body streaming never returns changes from a different history", async () => {
  const url = engine.url.replace("ws:", "http:") + "/boards/racing";
  await fetch(url, { method: "POST", body: "{}" });
  const before = engine.boards.revision("racing")!;
  const { promise, resolve } = Promise.withResolvers<void>();
  const body = new ReadableStream({
    async start(controller) {
      await promise;
      controller.enqueue(
        new TextEncoder().encode(
          JSON.stringify({
            id: "race",
            ifEpoch: before.epoch,
            ifRev: before.rev,
            ops: [{ op: "delete", ids: ["r"] }],
          }),
        ),
      );
      controller.close();
    },
  });
  const pending = agentApi(engine.boards, new Request(url + "/tx", { method: "POST", body }), "racing", "tx");
  await engine.boards.lifecycle("racing", "archive");
  await engine.boards.lifecycle("racing", "restore");
  resolve();
  const response = await pending;
  expect(response.status).toBe(409);
  const data = await response.json();
  expect(data).toMatchObject({ code: "precondition_failed", epoch: engine.boards.revision("racing")!.epoch });
  expect(data).not.toHaveProperty("changes");
});
