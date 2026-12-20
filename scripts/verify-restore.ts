// Proves a state dir survives backup and restore on this machine (used for the Mac -> omarchy check):
//   bun scripts/verify-restore.ts <state-dir with herdr-draw/, agent-boards-mobile/ [, agent-boards/]> <empty work dir> <repo root>
// Backs the state up, restores it into a fresh dir, opens every board on a throwaway engine and compares counts.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [srcState, work, root] = process.argv.slice(2) as [string, string, string];
const { backup, restore } = await import(join(root, "src/backup.ts"));
const src = {
  boardsDir: join(srcState, "herdr-draw/boards"),
  linksDb: join(srcState, "agent-boards-mobile/links.sqlite"),
  storeDir: join(srcState, "agent-boards"),
};
const archive = join(work, "mac.tar.gz");
const m = backup(archive, src);
const dst = {
  boardsDir: join(work, "fresh/boards"),
  linksDb: join(work, "fresh/links.sqlite"),
  storeDir: join(work, "fresh/store"),
};
await restore(archive, dst);
const expected = new Map<string, number>();
for (const f of readdirSync(src.boardsDir).filter((f) => f.endsWith(".excalidraw"))) {
  const d = JSON.parse(readFileSync(join(src.boardsDir, f), "utf8"));
  const els = (d.herdrDraw?.rawElements ?? d.elements ?? []).filter((e: { isDeleted?: boolean }) => !e.isDeleted);
  expected.set(f.slice(0, -".excalidraw".length), els.length);
}
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = probe.port;
probe.stop(true);
const engine = Bun.spawn([process.execPath, join(root, "src/sidecar/main.ts")], {
  env: {
    ...process.env,
    CANVAS_SIDECAR_PORT: String(port),
    HERDR_DRAW_BOARDS: dst.boardsDir,
    HERDR_DRAW_LOGS: join(work, "logs"),
    AGENT_BOARDS_LINKS_DB: dst.linksDb,
    AGENT_BOARDS_STORE_DIR: dst.storeDir,
    HERDR_APP_HOME: join(work, "home"),
  },
  stdout: "ignore",
  stderr: "inherit",
});
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) {
  if ((await fetch(`${base}/v2/health`).catch(() => null))?.ok) break;
  await Bun.sleep(50);
}
const listed = ((await (await fetch(`${base}/v2/boards`)).json()) as { boards: { id: string; elements: number }[] })
  .boards;
let bad = 0;
for (const [id, n] of [...expected].sort()) {
  const r = await fetch(`${base}/v2/boards/${encodeURIComponent(id)}/search`);
  const body = (await r.json()) as { elements?: unknown[] };
  const opened = body.elements?.length ?? -1;
  const inList = listed.find((b) => b.id === id)?.elements;
  const ok = r.ok && opened === n;
  if (!ok) bad++;
  console.log(`${ok ? "OK " : "BAD"} ${id}: source ${n}, listed ${inList}, opened ${opened}`);
}
engine.kill();
await engine.exited;
console.log(
  `archive ${m.boards.length} board files, links.sqlite ${m.linksDb ? `${m.linksDb.bytes} B` : "none"}; boards ${expected.size}, listed ${listed.length}, mismatches ${bad}`,
);
process.exit(bad ? 1 : 0);
