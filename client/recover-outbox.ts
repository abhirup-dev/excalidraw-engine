// A reload can precede expiry of the previous tab's lease. Drain abandoned
// slots independently so new edits never mix with another slot or epoch.
import { IndexedDbStorage } from "./outbox-idb.ts";
import { type LeaseOptions, OutboxSlotsBusy, outboxKey } from "./outbox.ts";
import { Session, type SessionOptions } from "./session.ts";

export function watchAbandoned(
  options: Pick<SessionOptions, "url" | "board" | "client" | "onWarning" | "onRecovery"> & {
    onChange?: () => void;
  },
  storage = () => new IndexedDbStorage(),
  leases: LeaseOptions = {},
  interval = 5000,
) {
  let stopped = false,
    busy = false;
  let cancel: (() => void) | undefined;
  const warn = options.onWarning ?? console.warn;
  async function check() {
    if (stopped || busy) return;
    busy = true;
    const disk = storage();
    try {
      const box = await disk.claim(outboxKey(options.url, options.board), leases, true);
      try {
        if (stopped || !box.list().length) return;
        let lastPending = box.list().length;
        await new Promise<void>((resolve) => {
          cancel = resolve;
          const session = new Session({
            ...options,
            outbox: box,
            onNack: (n) => warn(n.message),
            onStatus: (s) => {
              if (s.pending !== lastPending) {
                lastPending = s.pending;
                void box
                  .flush()
                  .catch(() => {})
                  .then(() => {
                    if (!stopped) options.onChange?.();
                  });
              }
              if (s.state === "incompatible") clearInterval(timer);
              if (s.storageError || s.state === "incompatible" || s.state === "read-only" || s.state === "conflict") {
                warn(s.storageError || s.detail || "Unable to recover pending changes");
                resolve();
              } else if (s.state === "live" && !s.pending) resolve();
            },
          });
          const done = cancel;
          cancel = () => {
            session.stop();
            done();
          };
          session.start();
        }).finally(() => {
          cancel?.();
          cancel = undefined;
        });
      } finally {
        await box.close();
      }
    } catch (error) {
      if (!(error instanceof OutboxSlotsBusy)) warn(String(error));
    } finally {
      disk.close();
      busy = false;
      if (!stopped) options.onChange?.();
    }
  }
  void check();
  const timer = setInterval(() => void check(), interval);
  return () => {
    stopped = true;
    clearInterval(timer);
    cancel?.();
  };
}
