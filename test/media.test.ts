import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { BlobError, BlobStore } from "../src/core/blobs.ts";
import { attachFiles, attachment, decodeDataURL, detachMedia } from "../src/core/media.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { blobRoutes } from "../src/sidecar/blob-routes.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { sceneFile } from "../src/board/scene-file.ts";
import { flowPoint } from "../src/canvas/motion.ts";
import { paintedScene } from "./support/scene.ts";

test("raster data survives native scene preparation and portable export", async () => {
  const file = { id: "example", mimeType: "image/png", dataURL: "data:image/png;base64,eA==", created: 1 };
  const el = {
    id: "cover",
    type: "image",
    x: 0,
    y: 0,
    width: 60,
    height: 40,
    status: "saved",
    scale: [1, 1],
    fileId: file.id,
    customData: { note: "keep" },
  };
  const linked = attachFiles([el], { example: file }, true);
  expect((await paintedScene(linked))[0]).toMatchObject({ customData: { agentFile: file, note: "keep" } });
  const exported = sceneFile(linked);
  expect(exported.files).toEqual({ example: file });
  expect(exported.elements[0]).toMatchObject({ customData: { note: "keep" } });
  expect(JSON.stringify(exported).split(file.dataURL)).toHaveLength(2);
  expect(() => attachFiles([el], {}, true)).toThrow("attachment");
});
test("flow follows distance along arrow segments without mutating the scene", async () => {
  const [line] = await paintedScene([
    {
      id: "a",
      type: "line",
      x: 20,
      y: 10,
      points: [
        [0, 0],
        [30, 0],
        [30, 70],
      ],
      customData: { flow: true },
    },
  ]);
  if (!line) throw Error("missing line");
  const before = JSON.stringify(line);
  expect(flowPoint(line, 1100)).toEqual([50, 30]);
  expect(flowPoint(line, 2200)).toEqual([20, 10]);
  expect(JSON.stringify(line)).toBe(before);
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const PNG_DATA_URL = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`;

test("attachment schema preserves valid metadata and rejects malformed shapes", () => {
  const valid = { id: "img1", mimeType: "image/png", dataURL: PNG_DATA_URL, created: 1, extra: "keep" };
  const image = { type: "image", fileId: "img1", customData: { agentFile: valid } };
  expect(attachment(image)).toBe(valid as never);

  const legacyNoCreated = { id: "img1", mimeType: "image/png", dataURL: PNG_DATA_URL };
  expect(attachment({ type: "image", fileId: "img1", customData: { agentFile: legacyNoCreated } })).toBe(
    legacyNoCreated as never,
  );
  const legacyNanCreated = { id: "img1", mimeType: "image/png", dataURL: PNG_DATA_URL, created: Number.NaN };
  expect(attachment({ type: "image", fileId: "img1", customData: { agentFile: legacyNanCreated } })).toBe(
    legacyNanCreated as never,
  );

  for (const bad of [
    { type: "rectangle", fileId: "img1", customData: { agentFile: valid } },
    { type: "image", fileId: "", customData: { agentFile: { ...valid, id: "" } } },
    { type: "image", fileId: 123, customData: { agentFile: { ...valid, id: 123 } } },
    { type: "image", fileId: "img1", customData: null },
    { type: "image", fileId: "img1", customData: [] },
    { type: "image", fileId: "img1", customData: { agentFile: null } },
    { type: "image", fileId: "img1", customData: { agentFile: [] } },
    { type: "image", fileId: "img1", customData: { agentFile: { ...valid, id: "other" } } },
    { type: "image", fileId: "img1", customData: { agentFile: { ...valid, mimeType: "image/svg+xml" } } },
    {
      type: "image",
      fileId: "img1",
      customData: { agentFile: { ...valid, mimeType: "image/jpeg" } },
    },
    { type: "image", fileId: "img1", customData: { agentFile: { ...valid, dataURL: 42 } } },
  ]) {
    expect(attachment(bad as never)).toBeUndefined();
  }
});

test("decodeDataURL and detachMedia preserve errors and legacy created fallback", () => {
  expect(() => decodeDataURL("not-a-url")).toThrow(BlobError);
  try {
    decodeDataURL("not-a-url");
  } catch (err) {
    expect(err).toBeInstanceOf(BlobError);
    expect((err as BlobError).status).toBe(400);
    expect((err as BlobError).message).toBe("Not a base64 image data URL");
  }
  try {
    decodeDataURL("data:image/svg+xml;base64,PHN2Zy8+");
    throw Error("expected BlobError");
  } catch (err) {
    expect(err).toBeInstanceOf(BlobError);
    expect((err as BlobError).status).toBe(415);
    expect((err as BlobError).message).toBe("Unsupported image type image/svg+xml");
  }

  const dir = mkdtempSync(join(tmpdir(), "media-test-"));
  const db = openDatabase(join(dir, "boards.db"));
  const blobs = new BlobStore(db, join(dir, "blobs"), 1024);
  try {
    db.query("INSERT INTO boards (id, epoch, created_at, updated_at, gc_horizon_ms) VALUES ('b', 'e1', 0, 0, 0)").run();
    const before = Date.now();
    const el = detachMedia(
      {
        type: "image",
        fileId: "img1",
        customData: { agentFile: { id: "img1", mimeType: "image/png", dataURL: PNG_DATA_URL, created: Number.NaN } },
      },
      blobs,
      "b",
    );
    expect("customData" in el).toBe(false);
    expect(blobs.file("b", "img1")?.createdAt).toBeGreaterThanOrEqual(before);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upload JSON validation preserves errors, caps, fileId precedence and MIME sniffing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "media-upload-test-"));
  const db = openDatabase(join(dir, "boards.db"));
  const blobs = new BlobStore(db, join(dir, "blobs"), 1024);
  const boards = new Registry(
    async () => [],
    () => {},
    { store: new SqliteStore(db), blobs },
  );
  const route = blobRoutes(blobs, boards);
  const post = (path: string, type: string, body: string) =>
    route(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "Content-Type": type },
        body,
      }),
    ) as Promise<Response>;

  try {
    db.query("INSERT INTO boards (id, epoch, created_at, updated_at, gc_horizon_ms) VALUES ('b', 'e1', 0, 0, 0)").run();

    const badJson = await post("/b/b/files", "application/json", "{bad");
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ success: false, error: "Body is not valid JSON" });

    for (const payload of ["null", "[]", '"hi"', "{}", '{"dataURL":123}']) {
      const res = await post("/b/b/files", "application/json", payload);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ success: false, error: "Expected {dataURL}" });
    }

    const badUrl = await post("/b/b/files", "application/json", JSON.stringify({ dataURL: "nope" }));
    expect(badUrl.status).toBe(400);
    expect(await badUrl.json()).toEqual({ success: false, error: "Not a base64 image data URL" });

    const badMime = await post(
      "/b/b/files",
      "application/json",
      JSON.stringify({ dataURL: "data:image/svg+xml;base64,PHN2Zy8+" }),
    );
    expect(badMime.status).toBe(415);
    expect(await badMime.json()).toEqual({ success: false, error: "Unsupported image type image/svg+xml" });

    const badType = await post("/b/b/files", "text/plain", "hi");
    expect(badType.status).toBe(415);
    expect(await badType.json()).toEqual({
      success: false,
      error: "Content-Type must be image/* or application/json",
    });

    const tooBig = await post(
      "/b/b/files",
      "application/json",
      JSON.stringify({ dataURL: `data:image/png;base64,${"A".repeat(10000)}` }),
    );
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toEqual({ success: false, error: "File is larger than 1024 bytes" });

    // An invalid file ID must not silently store the image under a different key.
    const invalidFileId = await post(
      "/b/b/files",
      "application/json",
      JSON.stringify({ dataURL: PNG_DATA_URL, fileId: 123 }),
    );
    expect(invalidFileId.status).toBe(400);

    // ?fileId= overrides JSON fileId, and MIME sniffing wins over declared image/jpeg.
    const sniffed = await post(
      "/b/b/files?fileId=query-wins",
      "application/json",
      JSON.stringify({
        dataURL: `data:image/jpeg;base64,${Buffer.from(PNG_BYTES).toString("base64")}`,
        fileId: "body-loses",
        extra: true,
      }),
    );
    expect(sniffed.status).toBe(200);
    expect(await sniffed.json()).toMatchObject({ fileId: "query-wins", mime: "image/png" });
    expect(blobs.file("b", "body-loses")).toBeNull();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
