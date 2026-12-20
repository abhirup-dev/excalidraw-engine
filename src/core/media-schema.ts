// Zod 4 schemas for inline/portable image metadata and upload JSON bodies.
import { z } from "zod";
import { BLOB_MIMES } from "./blobs.ts";

/** Accepted raster MIME types matching core/blobs.ts. */
export const mediaMimeSchema = z.string().refine((mime) => BLOB_MIMES.includes(mime));

/** Inline or portable image file metadata (`customData.agentFile` or top-level `files` entry). */
export const attachmentSchema = z
  .looseObject({
    id: z.string().min(1),
    dataURL: z.string(),
    mimeType: mediaMimeSchema,
  })
  .refine((file) => file.dataURL.startsWith(`data:${file.mimeType};base64,`));

/** Image element carrying a matching inline attachment in `customData.agentFile`. */
export const imageAttachmentSchema = z
  .looseObject({
    type: z.literal("image"),
    fileId: z.string().min(1),
    customData: z.looseObject({
      agentFile: attachmentSchema,
    }),
  })
  .refine((el) => el.customData.agentFile.id === el.fileId);

/** HTTP upload JSON body (`{ dataURL[, fileId] }`). */
export const uploadJsonSchema = z.looseObject(
  {
    dataURL: z.string({ error: "Expected {dataURL}" }),
    fileId: z.string({ error: "Not a valid fileId" }).optional(),
  },
  { error: "Expected {dataURL}" },
);
