import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control, install, installed, launchdPlist, systemdUnit, unitPath } from "../src/daemon/service.ts";

const spec = { bun: "/opt/bun/1.5.0/bin/bun", root: "/srv/agent-boards", env: { CANVAS_SIDECAR_PORT: "3999" } };

test("systemd unit runs the pinned bun on the repo entry with Restart=on-failure", () => {
  const unit = systemdUnit(spec);
  expect(unit).toContain("ExecStart=/opt/bun/1.5.0/bin/bun /srv/agent-boards/src/sidecar/main.ts");
  expect(unit).toContain("WorkingDirectory=/srv/agent-boards");
  expect(unit).toContain("Restart=on-failure");
  expect(unit).toContain("Environment=CANVAS_SIDECAR_PORT=3999");
  expect(unit).toContain("WantedBy=default.target");
  expect(() => systemdUnit({ ...spec, bun: "bun" })).toThrow(/absolute/);
});

test("launchd plist keeps the engine alive with absolute paths and escaped values", () => {
  const plist = launchdPlist({ ...spec, env: { A: "x&y" } }, "/Users/me/logs");
  expect(plist).toContain("<string>dev.abhirup.agent-boards</string>");
  expect(plist).toContain("<string>/opt/bun/1.5.0/bin/bun</string>");
  expect(plist).toContain("<string>/srv/agent-boards/src/sidecar/main.ts</string>");
  expect(plist).toContain("<key>KeepAlive</key>");
  expect(plist).toContain("<key>RunAtLoad</key><true/>");
  expect(plist).toContain("<string>x&amp;y</string>");
  expect(plist).toContain("/Users/me/logs/engine.err.log");
  expect(() => launchdPlist({ ...spec, root: "rel" }, "/l")).toThrow(/absolute/);
});

test("install writes the platform's unit and reloads systemd; control goes through the supervisor", () => {
  const home = mkdtempSync(join(tmpdir(), "service-home-"));
  const calls: string[] = [];
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args].join(" "));
    return { status: 0, stdout: "", stderr: "" };
  };
  expect(installed({ platform: "linux", home })).toBe(false);
  const path = install(spec, "/l", { platform: "linux", home, run });
  expect(path).toBe(join(home, ".config/systemd/user/agent-boards.service"));
  expect(readFileSync(path, "utf8")).toBe(systemdUnit(spec));
  expect(installed({ platform: "linux", home })).toBe(true);
  control("start", { platform: "linux", home, run });
  control("status", { platform: "linux", home, run });
  expect(calls).toEqual([
    "systemctl --user daemon-reload",
    "systemctl --user enable --now agent-boards",
    "systemctl --user status agent-boards",
  ]);
  const mac = install(spec, "/l", { platform: "darwin", home, run });
  expect(mac).toBe(unitPath("darwin", home));
  expect(readFileSync(mac, "utf8")).toContain("<plist");
  expect(calls).toHaveLength(3); // no systemctl on macOS
});

test("the CLI never spawns a detached engine", () => {
  const cli = readFileSync(join(import.meta.dir, "../cli/excalidraw.ts"), "utf8");
  expect(cli).not.toContain("detached: true,\n        stdio: [");
  expect(cli).not.toMatch(/sidecar\/main\.ts"\)\], \{\s*detached/);
});
