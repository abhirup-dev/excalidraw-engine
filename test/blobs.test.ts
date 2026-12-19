import { Registry } from "../src/sidecar/boards.ts";
import { SqliteStore } from "../src/core/store.ts";
import { afterAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blobRoutes } from "../src/sidecar/blob-routes.ts";
import { BlobError, BlobStore, isBlobHash } from "../src/core/blobs.ts";
import { attachMedia, decodeDataURL, detachMedia, fileEntry, filesOf } from "../src/core/media.ts";
import { openDatabase } from "../src/core/schema.ts";
import { elementProblems } from "../src/protocol/index.ts";
import { sidecarFetch } from "../src/sidecar/http.ts";

const root = mkdtempSync(join(tmpdir(), "blobs-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/base.excalidraw"), "utf8")) as {
  elements: { id: string; type: string; fileId?: string; customData?: Record<string, unknown> }[];
  files: Record<string, { id: string; dataURL: string; mimeType: string; created: number }>;
};
const logo = fixture.elements.find((e) => e.id === "image-logo") as (typeof fixture.elements)[number];
const logoFile = fixture.files["file-logo-png"] as (typeof fixture.files)[string];
const PNG = decodeDataURL(logoFile.dataURL).bytes;
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0x3b]);

let db: Database;
let dir: string;
let blobs: BlobStore;
let n = 0;
beforeEach(() => {
  const at = join(root, String(n++));
  db = openDatabase(join(at, "boards.db"));
  dir = join(at, "blobs");
  blobs = new BlobStore(db, dir, 1024);
  for (const id of ["alpha", "beta"])
    db.query("INSERT INTO boards (id, epoch, created_at, updated_at, gc_horizon_ms) VALUES (?, 'e1', 0, 0, 0)").run(id);
});

const blobFiles = () => readdirSync(dir).flatMap((sub) => readdirSync(join(dir, sub)).map((name) => `${sub}/${name}`));
const blobRows = () => (db.query("SELECT count(*) AS n FROM blobs").get() as { n: number }).n;

test("same bytes are stored once: one file, one row, one hash", () => {
  const a = blobs.put(PNG, "image/png");
  const b = blobs.put(new Uint8Array(PNG), "image/png");
  expect(a).toEqual(b);
  expect(isBlobHash(a.hash)).toBe(true);
  expect(a.hash).toBe(new Bun.CryptoHasher("sha256").update(PNG).digest("hex"));
  expect(blobFiles()).toEqual([`${a.hash.slice(0, 2)}/${a.hash}`]);
  expect(blobRows()).toBe(1);
  expect(blobs.get(a.hash)).toEqual(PNG);
  expect(blobs.put(GIF, "image/gif").hash).not.toBe(a.hash);
  expect(blobRows()).toBe(2);
});

test("a missing file under an existing row is rewritten on the next put", () => {
  const { hash } = blobs.put(PNG, "image/png");
  rmSync(blobs.path(hash));
  blobs.put(PNG, "image/png");
  expect(readFileSync(blobs.path(hash))).toEqual(Buffer.from(PNG));
});

test("put rejects other types, empty and oversized files; the bytes' own type wins", () => {
  expect(() => blobs.put(PNG, "image/svg+xml")).toThrow(BlobError);
  expect(() => blobs.put(new Uint8Array(), "image/png")).toThrow("Empty");
  try {
    blobs.put(new Uint8Array(2048), "image/png");
    throw Error("expected a size error");
  } catch (e) {
    expect(e).toBeInstanceOf(BlobError);
    expect((e as BlobError).status).toBe(413);
    expect((e as BlobError).message).toContain("limit is 1024");
  }
  expect(blobs.put(PNG, "image/jpeg").mime).toBe("image/png");
  expect(blobRows()).toBe(1);
});

test("hashes are validated on every path and lookup", () => {
  for (const bad of ["../../etc/passwd", "ab/../cd", "A".repeat(64), "0".repeat(63), ""]) {
    expect(() => blobs.path(bad)).toThrow(BlobError);
    expect(() => blobs.get(bad)).toThrow(BlobError);
    expect(() => blobs.refs(bad)).toThrow(BlobError);
  }
  expect(() => blobs.attach("alpha", "../x", "0".repeat(64))).toThrow("file id");
  expect(() => blobs.attach("alpha", "f", "0".repeat(64))).toThrow("No blob");
  const { hash } = blobs.put(PNG, "image/png");
  expect(() => blobs.attach("nope", "f", hash)).toThrow("No board");
});

test("references count across boards; gc removes only what nobody refers to", () => {
  const { hash } = blobs.put(PNG, "image/png");
  const gif = blobs.put(GIF, "image/gif").hash;
  blobs.attach("alpha", "logo", hash);
  blobs.attach("beta", "same-logo", hash);
  expect(blobs.refs(hash)).toBe(2);
  expect(blobs.gc().removed.map((b) => b.hash)).toEqual([gif]);
  expect(existsSync(blobs.path(gif))).toBe(false);

  expect(blobs.detach("alpha", "logo")).toBe(true);
  expect(blobs.detach("alpha", "logo")).toBe(false);
  expect(blobs.refs(hash)).toBe(1);
  expect(blobs.gc().removed).toEqual([]);
  expect(blobs.get(hash)).toEqual(PNG);

  blobs.detach("beta", "same-logo");
  expect(blobs.refs(hash)).toBe(0);
  expect(blobs.gc([hash]).removed).toEqual([]);
  expect(blobs.gc().removed).toEqual([{ hash, mime: "image/png", size: PNG.byteLength }]);
  expect(existsSync(blobs.path(hash))).toBe(false);
  expect(blobs.info(hash)).toBeNull();
  expect(blobRows()).toBe(0);
});

test("deleting a board drops its references", () => {
  const { hash } = blobs.put(PNG, "image/png");
  blobs.attach("alpha", "logo", hash);
  db.query("DELETE FROM boards WHERE id = 'alpha'").run();
  expect(blobs.refs(hash)).toBe(0);
  expect(blobs.gc().removed).toHaveLength(1);
});

test("gc sweeps interrupted writes and rowless blob files, and leaves other files alone", () => {
  const { hash } = blobs.put(PNG, "image/png");
  blobs.attach("alpha", "logo", hash);
  const sub = join(dir, "ab");
  mkdirSync(sub, { recursive: true });
  const stray = `ab${"0".repeat(62)}`;
  writeFileSync(join(sub, stray), "x");
  writeFileSync(join(sub, ".tmp-half"), "x");
  writeFileSync(join(sub, "README"), "x");
  expect(blobs.gc().strays).toEqual([stray]);
  expect(existsSync(join(sub, ".tmp-half"))).toBe(true);
  expect(blobs.gc([], Date.now() + 86401000).strays).toEqual([".tmp-half"]);
  expect(readdirSync(sub)).toEqual(["README"]);
  expect(blobs.get(hash)).toEqual(PNG);
});

const app = () =>
  blobRoutes(
    blobs,
    new Registry(
      async () => [],
      () => {},
      undefined,
      undefined,
      undefined,
      { store: new SqliteStore(db), blobs },
    ),
  );
const req = (path: string, init?: RequestInit) => new Request(`http://localhost${path}`, init);

test("download returns the bytes with their type and the hash as ETag; only a hash-keyed URL is immutable", async () => {
  const { hash } = blobs.put(PNG, "image/png");
  blobs.attach("alpha", "logo", hash);
  const res = (await app()(req("/b/alpha/files/logo"))) as Response;
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  expect(res.headers.get("cache-control")).toBe("no-cache");
  expect(res.headers.get("etag")).toBe(`"${hash}"`);
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  const keyed = (await app()(req(`/b/alpha/files/logo?v=${hash}`))) as Response;
  expect(keyed.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(new Uint8Array(await keyed.arrayBuffer())).toEqual(PNG);

  // The id can be re-pointed: never serve the new bytes under an obsolete hash.
  const gif = blobs.put(GIF, "image/gif");
  blobs.attach("alpha", "logo", gif.hash);
  const moved = (await app()(req(`/b/alpha/files/logo?v=${hash}`))) as Response;
  expect(moved.status).toBe(412);
  blobs.attach("alpha", "logo", hash);

  const cached = (await app()(req("/b/alpha/files/logo", { headers: { "If-None-Match": `"${hash}"` } }))) as Response;
  expect(cached.status).toBe(304);
  expect((await app()(req("/b/beta/files/logo")))?.status).toBe(404);
  expect((await app()(req("/b/alpha/files/missing")))?.status).toBe(404);
  expect((await app()(req("/b/no%20such/files/logo")))?.status).toBe(400);
  expect((await app()(req("/b/alpha/files/..%2Fx")))?.status).toBe(400);
  expect(await app()(req("/b/alpha"))).toBeNull();
  expect(await app()(req("/health"))).toBeNull();
});

test("upload stores raw or data-URL images and returns the hash", async () => {
  const raw = (await app()(
    req("/b/alpha/files", { method: "POST", headers: { "Content-Type": "image/png" }, body: PNG }),
  )) as Response;
  expect(raw.status).toBe(200);
  const body = (await raw.json()) as { fileId: string; hash: string; size: number; mime: string };
  expect(body).toMatchObject({ fileId: body.hash, size: PNG.byteLength, mime: "image/png" });
  expect(blobs.file("alpha", body.hash)?.hash).toBe(body.hash);

  const named = (await app()(
    req("/b/beta/files?fileId=logo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataURL: logoFile.dataURL }),
    }),
  )) as Response;
  expect(await named.json()).toMatchObject({ fileId: "logo", hash: body.hash });
  expect(blobs.refs(body.hash)).toBe(2);
  expect(blobRows()).toBe(1);
  const back = (await app()(req("/b/beta/files/logo"))) as Response;
  expect(new Uint8Array(await back.arrayBuffer())).toEqual(PNG);
});

test("upload rejects bad types, oversized bodies, bad ids and unknown boards", async () => {
  const post = (path: string, type: string, body: string | Uint8Array<ArrayBuffer>) =>
    app()(req(path, { method: "POST", headers: { "Content-Type": type }, body })) as Promise<Response>;
  expect((await post("/b/alpha/files", "image/svg+xml", "<svg/>")).status).toBe(415);
  expect((await post("/b/alpha/files", "text/plain", "hi")).status).toBe(415);
  expect(
    (await post("/b/alpha/files", "application/json", '{"dataURL":"data:image/svg+xml;base64,PHN2Zy8+"}')).status,
  ).toBe(415);
  expect((await post("/b/alpha/files", "application/json", "{nope")).status).toBe(400);
  const big = await post("/b/alpha/files", "image/png", new Uint8Array(4096));
  expect(big.status).toBe(413);
  expect(((await big.json()) as { error: string }).error).toContain("1024");
  expect((await post("/b/..%2Fetc/files", "image/png", PNG)).status).toBe(400);
  expect((await post("/b/alpha/files?fileId=..%2Fx", "image/png", PNG)).status).toBe(400);
  expect((await post("/b/ghost/files", "image/png", PNG)).status).toBe(404);
  expect((await app()(req("/b/alpha/files/x", { method: "DELETE" })))?.status).toBe(405);
  expect(blobRows()).toBe(0);
});

test("the sidecar serves the routes only when given them", async () => {
  const { hash } = blobs.put(PNG, "image/png");
  blobs.attach("alpha", "logo", hash);
  const server = { port: 80 } as Parameters<ReturnType<typeof sidecarFetch>>[1];
  const boards = {} as Parameters<typeof sidecarFetch>[0];
  const get = req("/b/alpha/files/logo", { headers: { host: "localhost:80" } });
  const mounted = await sidecarFetch(boards, "", () => {}, { blobs: app() })(get, server);
  expect(new Uint8Array(await (mounted as Response).arrayBuffer())).toEqual(PNG);
  const upload = req("/b/alpha/files", {
    method: "POST",
    headers: { host: "localhost:80", "Content-Type": "image/gif" },
    body: GIF,
  });
  expect((await sidecarFetch(boards, "", () => {}, { blobs: app() })(upload, server))?.status).toBe(200);
});

test("detachMedia moves inline images into blobs; attachMedia brings them back", () => {
  // Inline form, as live boards carry it, with other customData to keep.
  const inline = { ...logo, customData: { note: "keep", agentFile: logoFile } };
  expect(elementProblems(inline)).toEqual([]);
  const stored = detachMedia(inline, blobs, "alpha");
  expect(stored.customData as unknown).toEqual({ note: "keep" });
  expect(stored.fileId).toBe("file-logo-png");
  expect(elementProblems(stored)).toEqual([]);
  expect(JSON.stringify(stored)).not.toContain("base64");
  expect(blobs.files("alpha")).toMatchObject([
    { fileId: "file-logo-png", mime: "image/png", createdAt: logoFile.created },
  ]);

  // Portable form: the element has no customData; the data is in the top-level files dict.
  const portable = detachMedia(logo, blobs, "beta", { files: fixture.files, strict: true });
  expect(portable).toEqual(logo);
  expect(blobRows()).toBe(1);
  expect(blobs.refs(blobs.files("beta")[0]?.hash as string)).toBe(2);

  expect(fileEntry(blobs, "beta", "file-logo-png")).toEqual(logoFile);
  expect(attachMedia(stored, blobs, "alpha")).toEqual(inline);
  expect(attachMedia(logo, blobs, "beta")).toEqual({ ...logo, customData: { agentFile: logoFile } });
  expect(filesOf([stored, stored, fixture.elements[0] as object], blobs, "alpha")).toEqual(fixture.files);

  // A bare agentFile customData disappears entirely; non-images pass through.
  expect("customData" in detachMedia({ ...logo, customData: { agentFile: logoFile } }, blobs, "alpha")).toBe(false);
  const rect = fixture.elements.find((e) => e.type === "rectangle") as object;
  expect(detachMedia(rect, blobs, "alpha")).toBe(rect);
  expect(attachMedia(rect, blobs, "alpha")).toBe(rect);
});

test("detachMedia with missing data keeps the reference, or throws when strict", () => {
  const orphan = { ...logo, fileId: "nowhere" };
  expect(detachMedia(orphan, blobs, "alpha")).toEqual(orphan);
  expect(() => detachMedia(orphan, blobs, "alpha", { strict: true })).toThrow("nowhere");
  expect(attachMedia(orphan, blobs, "alpha")).toEqual(orphan);
  const svg = { ...logo, customData: { agentFile: { ...logoFile, mimeType: "image/svg+xml" } } };
  expect(detachMedia(svg, blobs, "alpha").customData).toBeUndefined();
  expect(blobRows()).toBe(0);
});

test("a replacement alone publishes one file revision to live, resume and fresh peers", async () => {
  const store = new SqliteStore(db);
  const boards = new Registry(
    async () => [],
    () => {},
    undefined,
    undefined,
    undefined,
    { store, blobs },
  );
  const route = blobRoutes(blobs, boards);
  const post = (data: Uint8Array, type: string) =>
    route(
      req("/b/alpha/files?fileId=logo", { method: "POST", headers: { "Content-Type": type }, body: Buffer.from(data) }),
    );
  const peer = () => {
    const messages: unknown[] = [];
    return {
      messages,
      client: { id: "test", kind: "web" as const },
      actor: { kind: "human" as const },
      send: (s: string) => messages.push(JSON.parse(s)),
    };
  };
  const live = peer();
  await boards.v2Subscribe(live, "alpha");
  await post(PNG, "image/png");
  const old = blobs.file("alpha", "logo")!;
  const before = store.board("alpha")!.rev;
  const result = await post(GIF, "image/gif");
  expect(result?.ok).toBe(true);
  const hash = blobs.file("alpha", "logo")!.hash;
  expect(hash).not.toBe(old.hash);
  const state = { rev: before + 1, files: { logo: { hash } } };
  expect(store.board("alpha")?.rev).toBe(before + 1);
  expect(live.messages.at(-1)).toMatchObject({ ...state, type: "delta", elements: [] });
  const resumed = peer(),
    fresh = peer();
  await boards.v2Subscribe(resumed, "alpha", { epoch: "e1", rev: before });
  await boards.v2Subscribe(fresh, "alpha");
  expect(resumed.messages[0]).toMatchObject({ ...state, type: "delta" });
  expect(fresh.messages[0]).toMatchObject({ ...state, type: "snapshot" });
  const count = live.messages.length;
  await post(GIF, "image/gif");
  expect(store.board("alpha")?.rev).toBe(before + 1);
  expect(live.messages).toHaveLength(count);
  expect((await route(req("/b/alpha/files/logo?v=" + old.hash)))?.status).toBe(412);
});

test("file publication waits behind board writes and rolls back the mapping on failed commit", async () => {
  const store = new SqliteStore(db);
  const boards = new Registry(
    async () => [],
    () => {},
    undefined,
    undefined,
    undefined,
    { store, blobs },
  );
  const live = boards.get("alpha");
  const who = { client: "uploader", actor: { kind: "agent" } };
  const old = await live.publishFile("logo", PNG, "image/png", who);
  const rev = store.board("alpha")?.rev;
  const gate = Promise.withResolvers<void>();
  const busy = live.run(() => gate.promise);
  const change = live.publishFile("logo", GIF, "image/gif", who);
  await Bun.sleep(1);
  expect(blobs.file("alpha", "logo")?.hash).toBe(old.hash);
  db.exec("CREATE TRIGGER reject_file BEFORE INSERT ON tx BEGIN SELECT RAISE(ABORT,'commit rejected'); END");
  gate.resolve();
  await busy;
  await expect(change).rejects.toThrow("commit rejected");
  expect(blobs.file("alpha", "logo")?.hash).toBe(old.hash);
  expect(store.board("alpha")?.rev).toBe(rev);
});

test("idle eviction respects sessions and queued writes, then reloads committed state", async () => {
  const store = new SqliteStore(db);
  const boards = new Registry(
    async () => [],
    () => {},
    undefined,
    undefined,
    undefined,
    { store, blobs },
  );
  const live = boards.get("alpha");
  const future = Date.now() + 3600000;
  const peer = { send() {}, close() {} };
  live.reviewers.add(peer);
  expect(boards.unloadIdle(future)).toEqual([]);
  live.reviewers.delete(peer);
  live.viewers.add(peer);
  expect(boards.unloadIdle(future + 3600000)).toEqual([]);
  live.viewers.delete(peer);
  const sub = { actor: { kind: "human" as const }, client: { id: "web", kind: "web" as const }, send() {} };
  live.v2.add(sub);
  expect(boards.unloadIdle(future + 7200000)).toEqual([]);
  live.v2.delete(sub);
  let release!: () => void;
  const first = live.run(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const upload = live.publishFile("icon", PNG, "image/png", { client: "cli", actor: { kind: "agent" } });
  await Promise.resolve();
  expect(boards.unloadIdle(future + 10800000)).toEqual([]);
  release();
  await Promise.all([first, upload]);
  await boards.settled();
  boards.list();
  expect(boards.unloadIdle(future)).toEqual(["alpha"]);
  expect(boards.get("alpha")).not.toBe(live);
  expect(boards.revision("alpha")?.rev).toBe(1);
  expect(blobs.file("alpha", "icon")?.mime).toBe("image/png");
});

test("repeated v1 image reads reuse the encoding until a hash changes", () => {
  blobs.attach("alpha", "image", blobs.put(PNG, "image/png").hash);
  let reads = 0;
  const get = blobs.get.bind(blobs);
  blobs.get = (hash) => {
    reads++;
    return get(hash);
  };
  const first = fileEntry(blobs, "alpha", "image");
  expect(fileEntry(blobs, "alpha", "image")).toEqual(first);
  expect(reads).toBe(1);
  blobs.attach("alpha", "image", blobs.put(GIF, "image/gif").hash);
  expect(fileEntry(blobs, "alpha", "image")?.mimeType).toBe("image/gif");
  expect(reads).toBe(2);
});
