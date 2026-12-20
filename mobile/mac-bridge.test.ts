import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { spawnEngine } from "../test/support/engine-process";
import { chromiumExecutable } from "../test/support/chromium";

test("Mac adapter uses v2 across ports, preserves unsent work, and detaches on file change", async () => {
  const root = await mkdtemp(join(tmpdir(), "mac-v2-"));
  let engine = await spawnEngine(root);
  const pageHost = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response('<div id="root"></div>', { headers: { "Content-Type": "text/html" } }),
  });
  const browser = await chromium.launch({ executablePath: chromiumExecutable() });
  try {
    const board = "macfixture";
    const endpoint = engine.base + "/v2/boards/" + board;
    const post = (path: string, body: object) =>
      fetch(endpoint + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post("", {})).ok).toBe(true);
    expect(
      (
        await post("/add", {
          id: "seed",
          element: { id: "card", type: "rectangle", x: 10, y: 0, width: 20, height: 20 },
        })
      ).ok,
    ).toBe(true);
    // The release smoke test (scripts/release-smoke.sh) runs the packaged bridge instead of a fresh build.
    const bridge = async () => {
      if (process.env.MAC_BRIDGE_FILE) return Bun.file(process.env.MAC_BRIDGE_FILE).text();
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, "../src/excalidrawz/entry.ts")],
        target: "browser",
        format: "iife",
        minify: true,
      });
      return built.outputs[0]!.text();
    };
    const content = await bridge();
    const p = await browser.newPage();
    const sockets: string[] = [];
    p.on("websocket", (ws) => sockets.push(ws.url()));
    await p.goto(pageHost.url.href);
    await p.evaluate(
      ({ url, board }) => {
        Object.assign(window, { agentBoardConfig: { url, board, allowedBoards: [board] } });
      },
      { url: engine.socket, board },
    );
    await p.addScriptTag({
      content: `
      window.scene=[]; window.files={}; window.changes=new Set(); window.suppressions=0;
      window.edit=x=>{scene[0].x=x;scene[0].version++;changes.forEach(f=>f())};
      window.excalidrawZHelper={
        _api:{getAppState:()=>({}),getFiles:()=>files,addFiles:fs=>fs.forEach(f=>files[f.id]=f),
          onChange:f=>{changes.add(f);return ()=>changes.delete(f)}},
        _beginStateChangeSuppression:()=>{suppressions++;return ()=>suppressions--},
        getElementsIncludingDeleted:()=>scene,
        replaceAllElements:(elements,options)=>{
          if(options.captureUpdate!=="NEVER")throw Error("remote undo entry");
          if(suppressions!==1)throw Error("remote update can trigger a native save");
          window.scene=elements;changes.forEach(f=>f());
        }
      };
      window.key="herdr-draw:recovery:v1:"+JSON.stringify([agentBoardConfig.url,agentBoardConfig.board]);
      const original={id:"card",type:"rectangle",x:10};
      window.pendingDraft=JSON.stringify([["card",[{before:original,after:{...original,x:99},sent:false}]]]);
      localStorage.setItem(key,pendingDraft);
    `,
    });
    const attach = () => p.addScriptTag({ content });
    await attach();
    expect(await p.evaluate("agentBoardSync.status.state")).toBe("blocked");
    expect(await p.evaluate("localStorage.getItem(key) === pendingDraft")).toBe(true);
    expect(await p.evaluate("document.querySelector('#root').inert")).toBe(true);
    expect(sockets).toEqual([]);
    await p.evaluate("localStorage.removeItem(key);window.scene=[{id:'private'}]");
    await attach();
    await p.waitForFunction("agentBoardSync.status.state==='blocked'");
    expect(await p.evaluate("scene[0].id")).toBe("private");
    await p.evaluate("window.scene=[]; localStorage.setItem(key, '[]')");
    await attach();
    await p.waitForFunction("agentBoardSync.status.state==='live' && scene[0]?.x===10");
    await p.evaluate("edit(42)");
    await p.waitForFunction("agentBoardSync.status.rev===2 && agentBoardSync.status.state==='live'");
    expect(await (await fetch(endpoint + "/snapshot")).json()).toMatchObject({ elements: [{ x: 42 }] });
    const port = engine.port;
    await engine.stop();
    await p.waitForFunction(
      "agentBoardSync.status.state !== 'live' && !document.querySelector('#root').inert",
      null,
      { timeout: 8_000 },
    );
    await p.evaluate("edit(88)");
    await p.waitForFunction("agentBoardSync.status.pending === 1", null, { timeout: 8_000 });
    engine = await spawnEngine(root, { port });
    await p.waitForFunction(
      "agentBoardSync.status.rev === 3 && agentBoardSync.status.state === 'live' && agentBoardSync.status.pending === 0",
      null,
      { timeout: 8_000 },
    );
    expect(await (await fetch(endpoint + "/snapshot")).json()).toMatchObject({ elements: [{ x: 88 }] });
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets.every((socket) => socket === engine.socket + "v2")).toBe(true);
    expect(await p.evaluate("suppressions")).toBe(0);
    const files = engine.base + "/b/" + board + "/files";
    expect(
      await p.evaluate(async (url) => {
        const dataURL =
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZj8AAAAASUVORK5CYII=";
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileId: "pic", dataURL }),
        });
        if (!res.ok) return await res.text();
        const img = await fetch(url + "/pic");
        return img.ok && (await img.blob()).size > 0;
      }, files),
    ).toBe(true);
    expect(
      (await fetch(files + "/pic", { headers: { Origin: "https://example.org" } })).headers.has(
        "access-control-allow-origin",
      ),
    ).toBe(false);
    await p.evaluate("agentBoardSync.stop(); edit(123)");
    expect(await p.evaluate("changes.size")).toBe(0);
    expect(await p.evaluate("document.querySelector('#root').inert")).toBe(false);
  } finally {
    await browser.close();
    pageHost.stop(true);
    await engine.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 40000);
