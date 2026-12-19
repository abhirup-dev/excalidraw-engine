import { boardLink } from "./board-link.ts";
import { httpFiles } from "../../../client/excalidraw-binding.ts";
import type { BoardState } from "../../../client/session.ts";
const { url, board } = await boardLink();
const res = await fetch(new URL(`/v2/boards/${board}/snapshot`, url));
if (!res.ok) throw new Error(`Snapshot failed: ${res.status}`);
const state = (await res.json()) as BoardState;
const files = httpFiles(url.replace(/^http/, "ws"), board);
const elements = [];
for (const el of state.elements) {
  if (el.isDeleted) continue;
  if (el.type !== "image" || typeof el.fileId !== "string") {
    elements.push(el);
    continue;
  }
  const info = state.files[el.fileId];
  const file = info && (await files.download(el.fileId, info));
  if (!file) throw new Error(`Missing image ${el.fileId}. Keeping the previous snapshot.`);
  elements.push({ ...el, customData: { ...el.customData, agentFile: file } });
}
await Bun.write("snapshot.json", JSON.stringify(elements));
