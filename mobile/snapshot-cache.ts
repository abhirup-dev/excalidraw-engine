import type { BoardState } from "../client/session";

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
        tx.oncomplete = () => resolve(value ? undefined : request.result as BoardState);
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
  const cached = await Promise.race([
    cache(endpoint.href).catch(() => undefined),
    new Promise<undefined>(resolve => setTimeout(resolve, 350)),
  ]);
  const headers = new Headers();
  if (cached && Array.isArray(cached.elements) && Array.isArray(cached.blocks) && cached.files && Array.isArray(cached.comments))
    headers.set("If-None-Match", 'W/"' + cached.epoch + ":" + cached.rev + '"');
  // A busy editor can delay response delivery. Start socket sync after five seconds
  // anyway. A late HTTP response may warm the cache but never replace the live scene.
  return Promise.race([
    validate(endpoint, headers, cached),
    new Promise<undefined>(resolve => setTimeout(resolve, 5000)),
  ]);
}

async function validate(endpoint: URL, headers: Headers, cached?: BoardState): Promise<BoardState | undefined> {
  const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(15000), cache: "no-store" });
  if (response.status === 304) return cached;
  if (!response.ok) return undefined;
  const state = await response.json() as BoardState;
  void cache(endpoint.href, state).catch(() => {});
  return state;
}
