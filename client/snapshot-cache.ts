import type { BoardState } from "./session";

function isCachedBoard(value: unknown): value is BoardState {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<BoardState>;
  return (
    typeof v.epoch === "string" &&
    typeof v.rev === "number" &&
    Array.isArray(v.elements) &&
    Array.isArray(v.blocks) &&
    !!v.files &&
    typeof v.files === "object" &&
    Array.isArray(v.comments)
  );
}

function raceTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function cache(key: string, value?: BoardState): Promise<BoardState | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("agentboards-snapshots", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("boards");
    open.onerror = open.onblocked = () => reject(new Error("Snapshot cache unavailable"));
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction("boards", value ? "readwrite" : "readonly");
        const store = tx.objectStore("boards");
        const request = value ? store.put(value, key) : store.get(key);
        tx.oncomplete = () => resolve(value ? undefined : (request.result as BoardState));
        tx.onabort = () => reject(tx.error);
      } catch (e) {
        reject(e);
      } finally {
        db.close();
      }
    };
  });
}

// Never render an unvalidated cache entry, including after archive or restore.
export async function snapshot(endpoint: URL): Promise<BoardState | undefined> {
  const cached = await raceTimeout(cache(endpoint.href).catch(() => undefined), 350);
  const valid = isCachedBoard(cached) ? cached : undefined;
  const headers = new Headers();
  if (valid) headers.set("If-None-Match", 'W/"' + valid.epoch + ":" + valid.rev + '"');
  // A busy editor can delay response delivery. Start socket sync after five seconds
  // anyway. A late HTTP response may warm the cache but never replace the live scene.
  return raceTimeout(validate(endpoint, headers, valid).catch(() => undefined), 5000);
}

async function validate(endpoint: URL, headers: Headers, cached?: BoardState): Promise<BoardState | undefined> {
  const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(15000), cache: "no-store" });
  if (response.status === 304) return cached;
  if (!response.ok) return undefined;
  const state = (await response.json()) as BoardState;
  if (!isCachedBoard(state)) return undefined;
  void cache(endpoint.href, state).catch(() => {});
  return state;
}
