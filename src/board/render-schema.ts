import { z } from "zod";

const finite = z.number().finite();

/** Structured-clone envelopes crossing the render worker boundary. Payload arrays stay intentionally shallow. */
export const renderJobSchema = z.object({
  id: z.number().int().positive(),
  kind: z.string(),
  args: z.array(z.unknown()),
});

export const serializedErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  status: finite.optional(),
  stack: z.string().optional(),
});

export const renderReplySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("done"), id: z.number().int().positive(), value: z.unknown() }),
  z.object({ type: z.literal("failed"), id: z.number().int().positive(), error: serializedErrorSchema }),
]);

/** Public screenshot options; renderer internals validate numeric ranges and option combinations. */
export const screenshotOptionsSchema = z.object({
  format: z.enum(["png", "svg"], { error: 'format must be "png" or "svg"' }),
  renderer: z.string().exactOptional(),
  background: z.boolean().exactOptional(),
  dark: z.boolean().exactOptional(),
  embedFonts: z.boolean().exactOptional(),
  scale: z.number().exactOptional(),
  padding: z.number().exactOptional(),
  elementIds: z.array(z.string()).exactOptional(),
  frameId: z.string().exactOptional(),
});

const cameraAction = z.enum(["focus", "fit", "pan", "zoom", "center"], {
  error: "Expected focus, fit, pan, zoom or center",
});
const viewer = z.enum(["all", "mac", "herdr"], { error: "Viewer must be mac, herdr or all" });
const cameraNumber = (key: string, min: number, max: number) => {
  const error = `${key} must be between ${min} and ${max}`;
  return z.number({ error }).min(min, error).max(max, error);
};

export const cameraOptionsSchema = z
  .object({
    action: cameraAction,
    viewer: viewer.optional(),
    duration: cameraNumber("duration", 0, 10000).optional(),
    padding: cameraNumber("padding", 0, 1000).optional(),
    x: cameraNumber("x", -1e7, 1e7).optional(),
    y: cameraNumber("y", -1e7, 1e7).optional(),
    zoom: cameraNumber("zoom", 0.1, 8).optional(),
    ids: z.array(z.string()).optional(),
  })
  .passthrough()
  .superRefine((options, ctx) => {
    if (options.action === "zoom" && options.zoom === undefined)
      ctx.addIssue({ code: "custom", path: ["zoom"], message: "zoom must be between 0.1 and 8" });
    if (
      (options.action === "pan" || options.action === "center") &&
      (options.x === undefined || options.y === undefined)
    ) {
      const missing = options.x === undefined ? "x" : "y";
      ctx.addIssue({ code: "custom", path: [missing], message: `${missing} must be between -10000000 and 10000000` });
    }
  });

/** Only x/y are interpreted as positioning options; other block request fields stay with the domain operation. */
const positionError = "Block position needs finite x and y coordinates";
const position = z.number({ error: positionError }).optional();
export const blockPositionOptionsSchema = z
  .object({ x: position, y: position })
  .refine(({ x, y }) => (x === undefined) === (y === undefined), positionError);
