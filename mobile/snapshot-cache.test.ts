import { expect, test } from "bun:test";
import { snapshot } from "../client/snapshot-cache";

test("a slow HTTP snapshot yields to socket sync without aborting a healthy transfer", async () => {
  const release = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      signal = request.signal;
      await release.promise;
      return Response.json({ rev: 1 });
    },
  });
  try {
    expect(await snapshot(server.url)).toBeUndefined();
    await Bun.sleep(50);
    expect(signal?.aborted).toBe(false);
  } finally {
    release.resolve();
    await server.stop();
  }
}, 10_000);
