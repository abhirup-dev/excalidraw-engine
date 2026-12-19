import { isLocalBoardId } from "../canvas/protocol";
import { loadConfig } from "../config";
import { openStore } from "./store";

export async function shareBoard(board: string, revoke = false) {
  if (!isLocalBoardId(board)) throw Error("Invalid board");
  const store = openStore();
  try {
    if (revoke) {
      store.revoke(board);
      return "Revoked mobile links for " + board;
    }
    const response = await fetch(`http://127.0.0.1:${loadConfig().port}/health`, {
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok) throw Error("Engine health check failed: HTTP " + response.status);
    const health = (await response.json()) as { boards?: { id: string }[] };
    if (!health.boards?.some((b) => b.id === board))
      throw Error("Open this board on the engine before sharing");
    return store.grant(board);
  } finally {
    store.close();
  }
}
