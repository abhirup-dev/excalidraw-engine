import { isLocalBoardId } from "../canvas/protocol";
import { DEFAULT_GATEWAY_ORIGIN } from "../defaults";
/** Default trusted share origin for browser bundles; servers use the configured gateway_origin. */
export const origin = DEFAULT_GATEWAY_ORIGIN;
export function parseLink(raw: string, trusted = origin) {
  try {
    const u = new URL(raw);
    const board = u.pathname.slice("/boards/".length);
    if (
      u.origin !== trusted ||
      u.username ||
      u.password ||
      u.search ||
      !u.pathname.startsWith("/boards/") ||
      !isLocalBoardId(board) ||
      !/^#[\w-]{43}$/.test(u.hash)
    )
      return null;
    return { board, token: u.hash.slice(1), url: u.href };
  } catch {
    return null;
  }
}

// Native clients render the bundled editor. A link selects only the sync endpoint.
// Browser clients stay pinned to their serving origin.
export function parseNativeLink(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    return parseLink(raw, url.origin);
  } catch {
    return null;
  }
}

/**
 * A board address served by the engine itself: http://<machine>:<port>/b/<board>, stateless, no token
 * (owner direction 2026-12-19: the tailnet is the access control). Only on the page's own origin.
 */
export function parseBoardPath(raw: string, trusted: string) {
  try {
    const u = new URL(raw);
    const m = /^\/b\/([^/]+)\/?$/.exec(u.pathname);
    const board = m?.[1] ? decodeURIComponent(m[1]) : "";
    if (u.origin !== trusted || u.username || u.password || !isLocalBoardId(board)) return null;
    return { board, token: "", url: `${u.origin}/b/${board}`, direct: true as const };
  } catch {
    return null;
  }
}

export function boardConnection(link: { board: string; url: string; direct?: boolean }) {
  const base = new URL(link.url).origin;
  if (link.direct)
    return { socket: `${base.replace(/^http/, "ws")}/b/${link.board}/socket`, reviewScope: `${base}/b/${link.board}` };
  return {
    socket: base.replace(/^http/, "ws") + "/socket/" + link.board,
    // Keep pre-existing Android drafts on the original server.
    reviewScope: base === origin ? link.board : base + "/boards/" + link.board,
  };
}
