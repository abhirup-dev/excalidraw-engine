// Host side of the render worker. jsdom and resvg run in one Bun Worker so a slow or hung screenshot can't
// stall the daemon's event loop. Jobs run one at a time (they share the worker's jsdom document) in FIFO order.
// A job that overruns its timeout is rejected and the worker is terminated; the next job starts a fresh one.

import { BoardError } from "./store.ts";
import { RenderError } from "./upstream/core/render/index.js";
import { renderReplySchema } from "./render-schema.ts";

/** Base class for failures of the worker machinery rather than of the job's input. */
export class RenderPoolError extends Error {
  override name = "RenderPoolError";
}
/** The job ran longer than the pool's timeout. The worker was restarted. */
export class RenderTimeoutError extends RenderPoolError {
  override name = "RenderTimeoutError";
}
/** Too many jobs are waiting. */
export class RenderQueueFullError extends RenderPoolError {
  override name = "RenderQueueFullError";
}
/** The worker died (or failed to start) while the job was pending. */
export class RenderWorkerError extends RenderPoolError {
  override name = "RenderWorkerError";
}

export interface RenderPoolOptions {
  /** Longest a single job may run, in ms. Default 30 s. */
  readonly timeoutMs?: number;
  /** Longest the worker may take to load jsdom and the SDK, in ms. Default 60 s. */
  readonly startupTimeoutMs?: number;
  /** Most jobs waiting behind the running one. Default 256. */
  readonly maxQueue?: number;
  /** Enable the `__hang` / `__crash` / `__sleep` jobs. Tests only. */
  readonly testHooks?: boolean;
}

/** Messages the worker posts back. */
export type WorkerReply =
  | { readonly type: "ready" }
  | { readonly type: "done"; readonly id: number; readonly value: unknown }
  | { readonly type: "failed"; readonly id: number; readonly error: SerializedError };

export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly status?: number;
  readonly stack?: string;
}

export const TEST_HOOKS_FLAG = "--render-test-hooks";
const TEST_JOB = /^__/;

interface Job {
  readonly id: number;
  readonly kind: string;
  readonly args: readonly unknown[];
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export class RenderPool {
  readonly timeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly maxQueue: number;
  readonly testHooks: boolean;
  private worker: Worker | null = null;
  private ready = false;
  private current: Job | null = null;
  private readonly queue: Job[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 1;
  /** Workers started so far. Tests read it to observe restarts. */
  starts = 0;

  constructor(options: RenderPoolOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 60_000;
    this.maxQueue = options.maxQueue ?? 256;
    this.testHooks = options.testHooks ?? false;
  }

  /** Queue a named job. Arguments and the result must be structured-clone safe. */
  run<T>(kind: string, ...args: unknown[]): Promise<T> {
    if (TEST_JOB.test(kind) && !this.testHooks) return Promise.reject(new Error(`Unknown render job: ${kind}`));
    if (this.queue.length >= this.maxQueue)
      return Promise.reject(new RenderQueueFullError(`Render queue is full (${this.maxQueue} jobs waiting)`));
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, kind, args, resolve: resolve as (value: unknown) => void, reject });
      this.pump();
    });
  }

  /** Jobs waiting plus the one running. */
  get pending(): number {
    return this.queue.length + (this.current ? 1 : 0);
  }

  /** Stop the worker and reject every pending job. */
  close(): void {
    const error = new RenderWorkerError("Render worker closed");
    if (this.current) this.current.reject(error);
    this.current = null;
    for (const job of this.queue.splice(0)) job.reject(error);
    this.discard();
  }

  private pump(): void {
    if (this.current) return;
    if (!this.queue.length) {
      this.worker?.unref();
      return;
    }
    const worker = this.ensureWorker();
    worker.ref();
    if (!this.ready) return;
    const job = this.queue.shift() as Job;
    this.current = job;
    try {
      worker.postMessage({ id: job.id, kind: job.kind, args: job.args });
    } catch (error) {
      // Not structured-clone safe: the worker never saw it.
      this.current = null;
      job.reject(error instanceof Error ? error : new Error(String(error)));
      this.pump();
      return;
    }
    this.arm(this.timeoutMs, () => {
      this.fail(new RenderTimeoutError(`Render job "${job.kind}" timed out after ${this.timeoutMs} ms`));
    });
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL("./render-worker.ts", import.meta.url).href, {
      argv: this.testHooks ? [TEST_HOOKS_FLAG] : [],
    });
    this.worker = worker;
    this.ready = false;
    this.starts++;
    worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (worker !== this.worker) return;
      const parsed = renderReplySchema.safeParse(event.data);
      if (!parsed.success) {
        this.fail(
          new RenderWorkerError(`Invalid render worker reply: ${parsed.error.issues[0]?.message ?? "invalid message"}`),
        );
        return;
      }
      this.onReply(parsed.data as WorkerReply);
    });
    worker.addEventListener("error", (event: Event) => {
      if (worker !== this.worker) return;
      event.preventDefault();
      this.fail(new RenderWorkerError(`Render worker crashed: ${(event as ErrorEvent).message || "unknown error"}`));
    });
    worker.addEventListener("close", (event: Event) => {
      if (worker !== this.worker) return;
      this.fail(new RenderWorkerError(`Render worker exited (code ${(event as CloseEvent).code})`));
    });
    this.arm(this.startupTimeoutMs, () => {
      this.fail(new RenderWorkerError(`Render worker did not start within ${this.startupTimeoutMs} ms`));
    });
    return worker;
  }

  private onReply(reply: WorkerReply): void {
    if (reply.type === "ready") {
      this.ready = true;
      this.disarm();
      this.pump();
      return;
    }
    const job = this.current;
    if (!job || job.id !== reply.id) return;
    this.disarm();
    this.current = null;
    if (reply.type === "done") job.resolve(reply.value);
    else job.reject(deserializeError(reply.error));
    this.pump();
  }

  /** The worker is unusable: reject what it was doing, drop it, and carry on with a fresh one. */
  private fail(error: Error): void {
    const startup = !this.ready;
    this.discard();
    if (this.current) {
      this.current.reject(error);
      this.current = null;
    } else if (startup) {
      // A worker that can't start would fail every job the same way; don't restart in a loop.
      for (const job of this.queue.splice(0)) job.reject(error);
    }
    this.pump();
  }

  private discard(): void {
    this.disarm();
    const worker = this.worker;
    this.worker = null;
    this.ready = false;
    worker?.terminate();
  }

  private arm(ms: number, onTimeout: () => void): void {
    this.disarm();
    this.timer = setTimeout(onTimeout, ms);
  }

  private disarm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

export function serializeError(error: unknown): SerializedError {
  if (!(error instanceof Error)) return { name: "Error", message: String(error) };
  const status = (error as { status?: unknown }).status;
  let name = error.name;
  if (error instanceof BoardError) name = "BoardError";
  if (error instanceof RenderError) name = "RenderError";
  return {
    name,
    message: error.message,
    ...(typeof status === "number" ? { status } : {}),
    ...(error.stack ? { stack: error.stack } : {}),
  };
}

/** Rebuild the error classes callers branch on (HTTP status mapping). */
export function deserializeError({ name, message, status, stack }: SerializedError): Error {
  let error: Error;
  if (name === "BoardError") error = new BoardError(message, (status ?? 400) as 400 | 404 | 409);
  else if (name === "RenderError") error = new RenderError(message, (status ?? 400) as 400 | 404);
  else {
    error = new Error(message);
    error.name = name;
  }
  if (stack) error.stack = stack;
  return error;
}
