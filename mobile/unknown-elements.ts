import {
  type BindingOptions,
  type EditorApi,
  type EditorElement,
  orderedForRestore,
  sameValue,
} from "../client/excalidraw-binding";
import { randomId } from "../client/id";
import { isKnownType } from "../src/protocol/elements";

const isUnknown = (element: EditorElement) => !isKnownType(element.type) && element.type !== "stickynote";

function placeholder(element: EditorElement, marker: string): EditorElement {
  const x = Number(element.x);
  const y = Number(element.y);
  const width = Number(element.width);
  const height = Number(element.height);
  return {
    id: element.id,
    type: "rectangle",
    x: x + Math.min(width, 0),
    y: y + Math.min(height, 0),
    width: Math.abs(width) || 24,
    height: Math.abs(height) || 24,
    angle: element.angle,
    index: element.index,
    version: element.version,
    versionNonce: element.versionNonce,
    seed: element.seed,
    updated: element.updated,
    created: null,
    isDeleted: element.isDeleted,
    frameId: element.frameId,
    locked: true,
    groupIds: [],
    boundElements: [],
    roundness: null,
    link: null,
    strokeColor: "#868e96",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "dashed",
    roughness: 0,
    opacity: 100,
    customData: { agentBoardsPlaceholder: marker },
  };
}

/** Restore and draw a supported stand-in while the binding only sees the opaque original. */
export function createUnknownElementAdapter(
  editor: EditorApi,
  restore: NonNullable<BindingOptions["restore"]>,
): Required<Pick<BindingOptions, "editor" | "restore">> {
  const marker = randomId();
  const restored = new WeakMap<EditorElement, EditorElement>();
  let placeholders = new Map<string, { original: EditorElement; display: EditorElement }>();
  const isDisplayCopy = (element: EditorElement) =>
    (element.customData as { agentBoardsPlaceholder?: string } | undefined)?.agentBoardsPlaceholder === marker;

  function getElements() {
    const scene = editor.getSceneElementsIncludingDeleted();
    if (!placeholders.size) return scene;
    const originals = new Map(placeholders);
    const elements: EditorElement[] = [];
    for (const element of scene) {
      const entry = originals.get(element.id);
      if (entry) {
        elements.push(entry.original);
        originals.delete(element.id);
      } else if (!isDisplayCopy(element)) {
        elements.push(element);
      }
    }
    // Actions that remove a stand-in from the editor cannot remove the original.
    for (const { original } of originals.values()) elements.push(original);
    return elements;
  }

  function repairPlaceholders() {
    const missing = new Map(placeholders);
    const elements: EditorElement[] = [];
    let changed = false;
    for (const element of editor.getSceneElementsIncludingDeleted()) {
      const entry = missing.get(element.id);
      if (entry) {
        missing.delete(element.id);
        const { display } = entry;
        const { index, version, versionNonce, updated } = element;
        const expected = { ...display, index, version, versionNonce, updated };
        if (sameValue(element, expected)) {
          elements.push(element);
        } else {
          elements.push(structuredClone(expected));
          changed = true;
        }
      } else if (isDisplayCopy(element)) {
        changed = true;
      } else {
        elements.push(element);
      }
    }
    for (const { display } of missing.values()) elements.push(structuredClone(display));
    if (changed || missing.size) {
      editor.updateScene({ elements: missing.size ? orderedForRestore(elements) : elements, captureUpdate: "NEVER" });
    }
  }

  return {
    editor: {
      getSceneElementsIncludingDeleted: getElements,
      getAppState: () => editor.getAppState(),
      getFiles: () => editor.getFiles(),
      addFiles: (files) => editor.addFiles(files),
      updateScene(scene) {
        const next = new Map<string, { original: EditorElement; display: EditorElement }>();
        const elements = scene.elements.map((element) => {
          if (!isUnknown(element)) return element;
          const previous = placeholders.get(element.id);
          const display =
            restored.get(element) ?? (previous?.original === element ? previous.display : placeholder(element, marker));
          next.set(element.id, { original: element, display });
          return structuredClone(display);
        });
        placeholders = next;
        editor.updateScene({ ...scene, elements });
      },
      onChange(listener) {
        let subscribed = true;
        let repairQueued = false;
        const unsubscribe = editor.onChange(() => {
          if (placeholders.size && !repairQueued) {
            repairQueued = true;
            // Excalidraw emits after its React update. Repair outside that update.
            queueMicrotask(() => {
              repairQueued = false;
              if (subscribed) repairPlaceholders();
            });
          }
          listener();
        });
        return () => {
          subscribed = false;
          unsubscribe();
        };
      },
    },
    restore(elements) {
      const originals = new Map<string, EditorElement>();
      const projected = elements.map((element) => {
        if (!isUnknown(element)) return element;
        originals.set(element.id, element);
        return placeholder(element, marker);
      });
      return restore(projected).map((element) => {
        const original = originals.get(element.id);
        if (!original) return element;
        restored.set(original, element);
        return original;
      });
    },
  };
}
