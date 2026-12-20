import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "../src/core/schema.ts";
import { type DoctorInputs, diagnose, inspectStorage, report } from "../src/daemon/doctor.ts";
import { PROTOCOL_VERSION } from "../src/protocol/v2.ts";

const startedMs = Date.parse("2026-12-20T12:00:00.000Z");
const dayBeforeMs = startedMs - 86_400_000;

const baseInput: DoctorInputs = {
  platform: "linux",
  port: 3077,
  cli: { version: "0.2.0", git: "abc1234" },
  unitInstalled: true,
  service: { active: "active", enabled: "enabled" },
  enginePids: [42],
  lock: { pid: 42, alive: true },
  health: {
    service: "herdr-draw-sidecar",
    version: "0.2.0",
    git: "abc1234",
    pid: 42,
    startedAt: new Date(startedMs).toISOString(),
    protocol: { min: 2, max: PROTOCOL_VERSION },
    schema: SCHEMA_VERSION,
  },
  listeners: [{ pid: 42, name: "bun" }],
  herdr: null,
};

test("reports old sessions separately as informational without failing doctor", () => {
  const checks = diagnose({
    ...baseInput,
    storage: {
      integrity: "ok",
      free: 123_456_789,
      clients: [
        { id: "stale-1", kind: "web", version: "0.1.0", lastSeen: dayBeforeMs },
        { id: "live-ok", kind: "web", version: "0.2.0", lastSeen: startedMs + 1000 },
      ],
    },
  });
  const history = checks.filter((c) => c.name === "historical client version");
  const current = checks.filter((c) => c.name === "client version");
  expect(history).toEqual([
    {
      name: "historical client version",
      ok: true,
      info: true,
      detail: `web stale-1: 0.1.0 (last seen ${new Date(dayBeforeMs).toISOString()})`,
    },
  ]);
  expect(current).toEqual([{ name: "client version", ok: true, info: false, detail: "web live-ok: 0.2.0" }]);
  const result = report(checks);
  expect(result.ok).toBe(true);
  expect(result.text).toContain("info  historical client version: web stale-1: 0.1.0");
  expect(result.text).toContain(" ok   client version: web live-ok: 0.2.0");
});

test("continues failing on a mismatched live viewer while keeping old history informational", () => {
  const checks = diagnose({
    ...baseInput,
    storage: {
      integrity: "ok",
      free: 123_456_789,
      clients: [
        { id: "stale-old", kind: "web", version: "0.1.0", lastSeen: dayBeforeMs },
        { id: "live-ok", kind: "web", version: "0.2.0", lastSeen: startedMs },
        { id: "live-old", kind: "mac", version: "0.1.9", lastSeen: startedMs + 5000 },
      ],
    },
  });
  const failing = checks.filter((c) => !c.ok && !c.info);
  expect(failing).toEqual([{ name: "client version", ok: false, info: false, detail: "mac live-old: 0.1.9" }]);
  expect(checks.find((c) => c.name === "historical client version")?.detail).toContain("stale-old: 0.1.0");
  expect(report(checks).ok).toBe(false);
});

test("inspectStorage retains historical client records in read-only mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "doctor-history-"));
  try {
    const dbPath = join(dir, "boards.db");
    const db = new Database(dbPath);
    db.run(
      "CREATE TABLE clients (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '', last_seen INTEGER NOT NULL)",
    );
    db.query("INSERT INTO clients(id,kind,name,version,last_seen) VALUES(?,?,?,?,?)").run(
      "old-viewer",
      "web",
      "",
      "0.1.0",
      dayBeforeMs,
    );
    db.query("INSERT INTO clients(id,kind,name,version,last_seen) VALUES(?,?,?,?,?)").run(
      "live-viewer",
      "web",
      "",
      "0.2.0",
      startedMs + 1000,
    );
    db.close();

    const storage = inspectStorage(dir);
    expect(storage.integrity).toBe("ok");
    expect(storage.clients.map((c) => c.id)).toEqual(["live-viewer", "old-viewer"]);
    expect(report(diagnose({ ...baseInput, storage })).ok).toBe(true);

    // Record remains stored after inspection.
    const verify = new Database(dbPath, { readonly: true });
    const count = (verify.query("SELECT COUNT(*) AS n FROM clients").get() as { n: number }).n;
    verify.close();
    expect(count).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
