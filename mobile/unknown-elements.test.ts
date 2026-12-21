import { describe, expect, spyOn, test } from "bun:test";
import { type EditorApi, type EditorElement, ExcalidrawBinding } from "../client/excalidraw-binding";
import type { CanonicalElement, Op } from "../src/protocol";
import { createUnknownElementAdapter } from "../client/unknown-elements";

function fakeEditor() {
  let elements: readonly EditorElement[] = [];
  const listeners = new Set<() => void>();
  const replace = (next: readonly EditorElement[]) => {
    elements = next;
    for (const listener of listeners) listener();
  };
  const editor: EditorApi = {
    getSceneElementsIncludingDeleted: () => elements,
    getAppState: () => ({}),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    updateScene: (scene) => replace(scene.elements),
    getFiles: () => ({}),
    addFiles() {},
  };
  return { editor, replace, elements: () => elements };
}

function rectangle(id: string, index: string): CanonicalElement {
  return {
    id,
    type: "rectangle",
    x: 100,
    y: 50,
    width: 80,
    height: 40,
    angle: 0,
    index,
    version: 1,
    versionNonce: 1,
    seed: 1,
    updated: 1,
    isDeleted: false,
    locked: false,
    frameId: null,
    groupIds: [],
    boundElements: null,
    roundness: null,
    link: null,
    strokeColor: "#111",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
  };
}

const original: CanonicalElement = {
  ...rectangle("future", "a0"),
  type: "future-widget",
  width: -80,
  height: 0,
  boundElements: [{ type: "future-binding", id: "deleted" }],
  customData: { data: [1, { retained: true }] },
  futureProperty: { enabled: true },
};

// Match the relevant upstream contract: restore drops unsupported element types.
const restore = (elements: EditorElement[]) => elements.filter((element) => element.type !== original.type);

const snapshot = (elements: CanonicalElement[], rev = 1) => ({
  epoch: "e",
  rev,
  elements,
  files: {},
  blocks: [],
  comments: [],
});

describe("web unknown element placeholders", () => {
  test("projects before restore and update, and keeps opaque fields on plain HTTP", () => {
    const raw = fakeEditor();
    const uuid = spyOn(crypto, "randomUUID").mockImplementation(() => {
      throw new Error("randomUUID is unavailable in insecure contexts");
    });
    try {
      const adapter = createUnknownElementAdapter(raw.editor, restore);
      expect(adapter.restore([original])).toEqual([original]);
      adapter.editor.updateScene({ elements: [{ ...original }], captureUpdate: "NEVER" });
      expect(raw.elements()[0]).toMatchObject({
        id: original.id,
        type: "rectangle",
        locked: true,
        x: 20,
        width: 80,
        height: 24,
        index: "a0",
      });
      expect(raw.elements()[0]?.futureProperty).toBeUndefined();
      expect(adapter.editor.getSceneElementsIncludingDeleted()).toEqual([original]);
      expect(uuid).not.toHaveBeenCalled();
    } finally {
      uuid.mockRestore();
    }
  });

  test("ignores unlock, deletion, and duplication while capturing a normal local edit", async () => {
    const raw = fakeEditor();
    const adapter = createUnknownElementAdapter(raw.editor, restore);
    const sent: (readonly Op[])[] = [];
    const binding = new ExcalidrawBinding({ ...adapter, displayUnknown: true, coalesceMs: 0 });
    binding.attach({ pending: [], transact: (ops) => String(sent.push(ops)) });
    try {
      const known = rectangle("known", "a1");
      const deleted = { ...rectangle("deleted", "a2"), isDeleted: true };
      binding.handlers.onSnapshot?.(snapshot([original, known, deleted]), { epochChanged: false });
      const standIn = raw.elements()[0]!;
      expect(standIn).toMatchObject({ type: "rectangle", locked: true });
      expect(adapter.editor.getSceneElementsIncludingDeleted()[0]).toEqual(original);

      const changed = { ...known, x: 150, version: 2, versionNonce: 2 };
      raw.replace([
        { ...standIn, locked: false, isDeleted: true, version: 8, versionNonce: 9 },
        changed,
        deleted,
        { ...standIn, id: "duplicate", index: "a3" },
      ]);
      expect(sent).toEqual([[{ op: "set", id: "known", fields: { x: 150 }, base: { version: 1, nonce: 1 } }]]);
      await Promise.resolve();
      expect(raw.elements().map((element) => element.id)).toEqual(["future", "known", "deleted"]);
      expect(raw.elements()[0]).toMatchObject({ locked: true, isDeleted: false });
      expect(adapter.editor.getSceneElementsIncludingDeleted()[0]).toEqual(original);

      raw.replace([changed, deleted]);
      await Promise.resolve();
      expect(raw.elements()[0]).toMatchObject({ id: "future", locked: true, isDeleted: false });
      expect(sent).toHaveLength(1);
    } finally {
      binding.stop();
    }
  });

  test("accepts remote changes and tombstones without echoing the projection", () => {
    const raw = fakeEditor();
    const adapter = createUnknownElementAdapter(raw.editor, restore);
    const sent: (readonly Op[])[] = [];
    const binding = new ExcalidrawBinding({ ...adapter, displayUnknown: true, coalesceMs: 0 });
    binding.attach({ pending: [], transact: (ops) => String(sent.push(ops)) });
    try {
      binding.handlers.onSnapshot?.(snapshot([original]), { epochChanged: false });
      const moved = { ...original, x: 240, version: 2, versionNonce: 2 };
      const deleted = { ...moved, isDeleted: true, version: 3, versionNonce: 3 };
      for (const change of [moved, deleted]) {
        binding.handlers.onDelta?.({
          type: "delta",
          board: "b",
          rev: change.version,
          from: change.version - 1,
          tx: { id: "remote", client: "c", actor: { kind: "human" } },
          elements: [change],
          files: {},
          blocks: [],
          comments: [],
        });
        expect(raw.elements()[0]).toMatchObject({ x: 160, isDeleted: change.isDeleted, locked: true });
        expect(adapter.editor.getSceneElementsIncludingDeleted()).toEqual([change]);
      }
      expect(sent).toEqual([]);
    } finally {
      binding.stop();
    }
  });
});
