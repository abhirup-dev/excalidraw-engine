import { expect, test } from "bun:test";
import { prepareEditorScene } from "../src/board/editor-scene.ts";
import { attachFiles } from "../src/board/media.ts";
import { sceneFile } from "../src/board/scene-file.ts";
import { flowPoint } from "../src/canvas/motion.ts";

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
  expect((await prepareEditorScene(linked))[0]).toMatchObject({ customData: { agentFile: file, note: "keep" } });
  const exported = sceneFile(linked);
  expect(exported.files).toEqual({ example: file });
  expect(exported.elements[0]).toMatchObject({ customData: { note: "keep" } });
  expect(JSON.stringify(exported).split(file.dataURL)).toHaveLength(2);
  expect(() => attachFiles([el], {}, true)).toThrow("attachment");
});
test("flow follows distance along arrow segments without mutating the scene", async () => {
  const [line] = await prepareEditorScene([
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
