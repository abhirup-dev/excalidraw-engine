import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control, install, installed, launchdPlist, systemdUnit, unitPath } from "../src/daemon/service.ts";
import { engineEnv } from "./support/engine-process.ts";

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
  expect(plist).toContain(
    "<key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin</string>",
  );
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

test("first-run CLI exits with copyable install and start commands and creates no unit", () => {
  const home = mkdtempSync(join(tmpdir(), "daemon-first-run-"));
  try {
    const run = Bun.spawnSync([process.execPath, "cli/excalidraw.ts", "list"], {
      env: engineEnv(home, { HOME: home, PATH: home }),
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout.toString()).toBe("");
    const lines = run.stderr.toString().trim().split("\n");
    expect(lines.at(-3)).toContain(process.platform === "darwin" ? "launchd" : "systemd");
    expect(lines.slice(-2)).toEqual(["excalidraw daemon install", "excalidraw daemon start"]);
    expect(installed({ home })).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("release activation registers fresh services, reloads upgrades and verifies the selected build", async () => {
  const { activateRelease } = await import("../src/daemon/service.ts");
  for (const platform of ["linux", "darwin"] as const) {
    const home = mkdtempSync(join(tmpdir(), "release-home-"));
    try {
      const calls: string[] = [];
      let registered = false;
      let unloading = false;
      const run = (cmd: string, args: string[]) => {
        calls.push([cmd, ...args].join(" "));
        if (unloading && args.includes("bootstrap")) {
          unloading = false;
          return { status: 5, stdout: "", stderr: "Bootstrap failed: 5" };
        }
        return { status: args.includes("print") && !registered ? 1 : 0, stdout: "", stderr: "" };
      };
      const wanted = { version: "1.2.3", git: "abc" };
      const ops = { platform, home, run, probe: async () => wanted, attempts: 1 };
      await activateRelease(spec, home, wanted, 3077, ops);
      expect(calls.some((c) => c.includes(platform === "linux" ? "enable --now" : "bootstrap"))).toBe(true);
      expect(calls.some((c) => c.includes("restart") || c.includes("kickstart"))).toBe(false);
      registered = true;
      unloading = platform === "darwin";
      calls.length = 0;
      await activateRelease(spec, home, wanted, 3077, ops);
      expect(calls.some((c) => c.includes(platform === "linux" ? "restart" : "bootout"))).toBe(true);
      if (platform === "darwin") expect(calls.filter((c) => c.includes("bootstrap"))).toHaveLength(2);
      await expect(activateRelease(spec, home, { ...wanted, git: "different" }, 3077, ops)).rejects.toThrow(
        /selected build/,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test("recovering a failed activation reloads the original checkout and Bun path and verifies its identity", async () => {
  const { activateRelease, captureService, recoverService } = await import("../src/daemon/service.ts");
  for (const platform of ["linux", "darwin"] as const) {
    const home = mkdtempSync(join(tmpdir(), "service-recovery-"));
    try {
      const calls: string[] = [];
      const old = { version: "0.2.7", git: "old", schema: 7 };
      const ops = {
        platform,
        home,
        attempts: 1,
        probe: async () => old,
        run: (cmd: string, args: string[]) => {
          calls.push([cmd, ...args].join(" "));
          return { status: 0, stdout: "", stderr: "" };
        },
      };
      const path = install(spec, home, ops);
      const saved = await captureService(3077, ops);
      expect(saved?.schema).toBe(7);
      await expect(
        activateRelease(
          { root: "/opt/current", bun: "/opt/new/bun" },
          home,
          { version: "0.2.8", git: "new" },
          3077,
          ops,
        ),
      ).rejects.toThrow("selected build");
      expect(readFileSync(path, "utf8")).toContain("/opt/new/bun");
      calls.length = 0;
      await recoverService(saved!, 3077, ops);
      expect(readFileSync(path, "utf8")).toEqual(saved!.unit);
      expect(calls.some((c) => c.includes(platform === "darwin" ? "bootstrap" : "restart"))).toBe(true);
      await expect(
        recoverService(saved!, 3077, { ...ops, probe: async () => ({ ...old, git: "wrong" }) }),
      ).rejects.toThrow("selected build");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});
