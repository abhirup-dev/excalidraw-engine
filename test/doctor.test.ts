import { SCHEMA_VERSION } from "../src/core/schema.ts";
import { expect, test } from "bun:test";
import { type DoctorInputs, diagnose, report } from "../src/daemon/doctor.ts";

const healthy: DoctorInputs = {
  platform: "linux",
  port: 3077,
  cli: { version: "0.2.0-dev", git: "abc1234" },
  unitInstalled: true,
  service: { active: "active", enabled: "enabled" },
  enginePids: [42],
  lock: { pid: 42, alive: true },
  health: { service: "herdr-draw-sidecar", version: "0.2.0-dev", git: "abc1234", pid: 42 },
  listeners: [
    { pid: 42, name: "bun" },
    { pid: 42, name: "bun" },
  ],
  herdr: null,
};

const failing = (i: DoctorInputs) =>
  diagnose(i)
    .filter((c) => !c.ok && !c.info)
    .map((c) => c.name);

test("a healthy supervised engine passes every check", () => {
  const { ok, text } = report(diagnose(healthy));
  expect(ok).toBe(true);
  expect(text).toContain("port 3077: bun pid 42");
  expect(failing({ ...healthy, cli: { version: "0.2.0-dev", git: "abc1234-dirty" } })).toEqual([]);
});

test("each failure is reported and makes the run fail", () => {
  expect(failing({ ...healthy, unitInstalled: false, service: null })).toEqual(["service installed"]);
  expect(failing({ ...healthy, service: { active: "failed", enabled: "enabled" } })).toEqual(["service running"]);
  expect(failing({ ...healthy, enginePids: [42, 77] })).toEqual(["one engine"]);
  expect(failing({ ...healthy, cli: { version: "0.3.0", git: "def5678" } })).toEqual(["versions match"]);
  // Something else holds the port (e.g. an old unsupervised sidecar answering as another service).
  const squatter = failing({
    ...healthy,
    enginePids: [],
    lock: null,
    health: { service: "mcp-excalidraw-canvas" },
    listeners: [{ pid: 9, name: "node" }],
  });
  expect(squatter).toEqual(["one engine", "engine answers", "port owner"]);
  // Engine down, stale lock.
  expect(
    failing({
      ...healthy,
      service: { active: "inactive", enabled: "enabled" },
      enginePids: [],
      health: null,
      listeners: [],
      lock: { pid: 42, alive: false },
    }),
  ).toEqual(["service running", "one engine", "engine answers", "port owner", "lock"]);
  expect(report(diagnose({ ...healthy, enginePids: [] })).ok).toBe(false);
});

test("the Herdr package is informational", () => {
  const checks = diagnose({ ...healthy, herdr: "herdr-draw at /usr/local/bin/herdr-draw" });
  expect(checks.find((c) => c.name === "herdr package")).toMatchObject({ info: true });
  expect(report(checks).ok).toBe(true);
});

test("doctor checks registry versions, store, protocol and the identity behind the public listener", () => {
  const input = {
    ...healthy,
    health: { ...healthy.health, instance: "local", protocol: { min: 2, max: 2 }, schema: SCHEMA_VERSION },
    storage: {
      integrity: "ok",
      free: 123456789,
      clients: [{ id: "browser", kind: "web", version: healthy.cli.version }],
    },
    publicListener: { origin: "http://test.invalid", instance: "local" },
  };
  expect(failing(input)).toEqual([]);
  const registration = (lastSeen: number) => ({
    ...input,
    health: { ...input.health, startedAt: new Date(1000).toISOString() },
    storage: { ...input.storage, clients: [{ id: "old", kind: "web", version: "0.0", lastSeen }] },
  });
  expect(failing(registration(999))).toEqual([]);
  expect(failing(registration(1000))).toEqual(["client version"]);
  for (const instance of [null, "other"])
    expect(failing({ ...input, publicListener: { ...input.publicListener, instance } })).toEqual(["shared listener"]);
  expect(
    failing({
      ...input,
      health: { ...input.health, schema: 0 },
      storage: { integrity: "corrupt", free: 0, clients: [{ id: "wrong", kind: "web", version: "0.0" }] },
    }),
  ).toEqual(["database integrity", "disk space", "protocol and schema", "client version"]);
});
