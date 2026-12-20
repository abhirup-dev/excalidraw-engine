// Worker entry for render-pool.ts: loads jsdom and the bundled Excalidraw SDK once, then runs named jobs one
// at a time. Every argument and result crosses the thread boundary by structured clone.

import { convertMermaid } from "./mermaid-convert.ts";
import { serializeError, TEST_HOOKS_FLAG, type WorkerReply } from "./render-pool.ts";
import { renderJobSchema, renderReplySchema } from "./render-schema.ts";
import { getDomWindow, loadExcalidrawNode } from "./upstream/core/render/excalidraw-node/dom.js";
import { prepareScene } from "./upstream/core/render/excalidraw-node/index.js";
import { type RenderOptions, renderScene } from "./upstream/core/render/index.js";

declare const self: Worker;

type Elements = Record<string, never>[];
type Handler = (...args: never[]) => unknown;

const jobs: Record<string, Handler> = {
  prepare: (elements: Elements) => prepareScene(elements),
  render: (elements: Elements, options: RenderOptions, files: Record<string, unknown>) =>
    renderScene({ elements, files }, options),
  mermaid: (source: string, type: string, options: { elbow?: boolean; fontSize?: number }) =>
    convertMermaid(source, type, options),
};

if (process.argv.includes(TEST_HOOKS_FLAG)) {
  Object.assign(jobs, {
    /** A synchronous hang, like a runaway layout: only terminate() stops it. */
    __hang: () => {
      for (;;) {
        /* spin */
      }
    },
    __sleep: async (ms: number, value: unknown) => {
      await Bun.sleep(ms);
      return value;
    },
    __crash: () => process.exit(7),
    __throw: () => {
      setTimeout(() => {
        throw new Error("uncaught in render worker");
      });
      return new Promise(() => {});
    },
  });
}

const reply = (message: WorkerReply) => postMessage(renderReplySchema.parse(message));

self.onmessage = async ({ data }: MessageEvent<unknown>) => {
  const { id, kind, args } = renderJobSchema.parse(data);
  try {
    const handler = jobs[kind];
    if (!Object.hasOwn(jobs, kind) || !handler) throw new Error(`Unknown render job: ${kind}`);
    reply({ type: "done", id, value: await handler(...(args as never[])) });
  } catch (error) {
    reply({ type: "failed", id, error: serializeError(error) });
  }
};

getDomWindow();
await loadExcalidrawNode();
reply({ type: "ready" });
