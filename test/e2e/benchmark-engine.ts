// Instrument only the disposable benchmark engine. Trace entry and exit at the actual board queue.
import { appendFileSync } from "node:fs";
import { Registry } from "../../src/sidecar/boards.ts";
import { startEngine } from "../../src/sidecar/main.ts";
const activate = Registry.prototype["activate"];
const seen = new WeakSet();
Registry.prototype["activate"] = function (id) {
  const live = activate.call(this, id);
  if (!seen.has(live)) {
    seen.add(live);
    const run = live.run.bind(live);
    const trace = (event: string) => appendFileSync(process.env.BENCH_TRACE!, event + "\n");
    live.run = function <T>(job: () => T | Promise<T>) {
      trace("enqueue");
      return run(async () => {
        trace("start");
        try {
          return await job();
        } finally {
          trace("end");
        }
      });
    };
  }
  return live;
};
startEngine();
