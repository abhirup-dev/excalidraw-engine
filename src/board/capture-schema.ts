import { z } from "zod";
import { revision } from "../protocol/fields-schema.ts";
import { screenshotOptionsSchema, screenshotRegionSchema } from "./render-schema.ts";
import { boardStatusSchema, imageSchema } from "./response-schema.ts";

const nonempty = z.string().min(1);
const captureId = z.string().trim().min(1, "Supply nonempty IDs for --ids, --group or --frame-id");
export const captureOptionsSchema = z
  .strictObject({
    format: screenshotOptionsSchema.shape.format.optional(),
    scale: screenshotOptionsSchema.shape.scale,
    theme: screenshotOptionsSchema.shape.theme,
    region: screenshotRegionSchema.strict().optional(),
    elementIds: z.array(captureId).min(1).optional(),
    frameId: captureId.optional(),
    groupId: captureId.optional(),
  })
  .superRefine((o, ctx) => {
    if ([o.region, o.elementIds, o.frameId, o.groupId].filter(Boolean).length > 1)
      ctx.addIssue({ code: "custom", message: "Choose only one of --region, --ids, --frame-id or --group" });
    if (!o.format && (o.scale !== undefined || o.theme))
      ctx.addIssue({ code: "custom", message: "Supply --out FILE.png or FILE.svg for image options" });
    if (o.format === "svg" && o.scale !== undefined)
      ctx.addIssue({ code: "custom", message: "--scale applies only to PNG" });
  });
export type CaptureOptions = z.infer<typeof captureOptionsSchema>;

export const captureSchema = boardStatusSchema.extend({
  count: revision,
  bounds: z
    .object({ x: z.number(), y: z.number(), width: z.number().nonnegative(), height: z.number().nonnegative() })
    .nullable(),
  findings: z.array(z.object({ code: nonempty, id: nonempty, detail: nonempty })),
  image: imageSchema.extend({ width: z.number().positive(), height: z.number().positive() }).optional(),
});
