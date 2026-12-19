import { startEngine } from "../../../src/sidecar/main.ts";
const sidecar = startEngine();
const url = new URL("/b/t3-lab-gp3tf96j", process.env.BOARD_ORIGIN || `http://127.0.0.1:${sidecar.port}`);
const response = await fetch(`http://127.0.0.1:${sidecar.port}/v2/boards/t3-lab-gp3tf96j`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: "{}",
});
if (!response.ok && response.status !== 409) throw new Error(`Board setup failed: ${response.status}`);
await Bun.write("invite", url.href);
console.log("ready", url.href);
