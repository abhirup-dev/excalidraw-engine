import { z } from "zod";
import { prepareElement } from "../src/board/prepare.ts";
import { createBoardElementSchema } from "../src/board/schema.ts";
import { MAX_BLOB_BYTES, sniffMime } from "../src/core/blobs.ts";
import { check } from "./grammar.ts";

const placement = z.strictObject({
  id: z.string().min(1),
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
  overlays: z.array(createBoardElementSchema.extend({ customData: z.looseObject({}).optional() })).min(1),
});

// Use one portable append so a failed guard never leaves a separate upload revision.
export async function annotation(path: string, input: unknown) {
  const { overlays, ...box } = placement.parse(input);
  const file = Bun.file(path);
  check(await file.exists(), "Image file does not exist");
  check(file.size > 0 && file.size <= MAX_BLOB_BYTES, "Expected an image up to " + MAX_BLOB_BYTES + " bytes");
  const bytes = await file.bytes();
  const mimeType = sniffMime(bytes);
  check(mimeType, "Expected PNG, JPEG, WebP or GIF");
  const fileId = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const dataURL = "data:" + mimeType + ";base64," + Buffer.from(bytes).toString("base64");
  return {
    elements: [
      { ...box, type: "image", fileId, status: "saved", scale: [1, 1] },
      ...overlays.map((e) =>
        prepareElement({
          ...e,
          customData: { ...e.customData, annotationOf: box.id },
          x: box.x + e.x,
          y: box.y + e.y,
        }),
      ),
    ],
    files: { [fileId]: { id: fileId, mimeType, dataURL, created: 0 } },
  };
}
