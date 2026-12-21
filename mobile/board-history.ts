import { parseBoardPath } from "../client/board-address";

const key = "agent-boards.recent";
export function recentBoards() {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(entries)) return entries.flatMap(value => {
      const link = typeof value === "string" && parseBoardPath(value);
      return link ? [link] : [];
    }).slice(0, 10);
  } catch { /* The launcher also works when storage is unavailable. */ }
  return [];
}

export function updateRecent(url: string, remove = false) {
  const urls = recentBoards().map(b => b.url).filter(value => value !== url);
  if (!remove) urls.unshift(url);
  try { localStorage.setItem(key, JSON.stringify(urls.slice(0, 10))); } catch { /* Optional history. */ }
}

// Keep the launcher consistent with the APK's network security config.
export function requiresBrowser(url: string, hosts: readonly string[] | null) {
  const { hostname, protocol } = new URL(url);
  return protocol === "http:" && hosts !== null &&
    !hosts.some(host => host === "ts.net"
      ? /^[a-z0-9-]+[.][a-z0-9-]+[.]ts[.]net$/.test(hostname)
      : hostname === host || (host.endsWith(".ts.net") && hostname.endsWith("." + host)));
}
