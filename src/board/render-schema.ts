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

export const SCREENSHOT_MAX_SCALE = 4;

export const screenshotThemeSchema = z.enum(["light", "dark"], {
  error: 'theme must be "light" or "dark"',
});

const regionError = "region must have finite x, y and positive width, height";
export const screenshotRegionSchema = z.object(
  {
    x: z.number({ error: regionError }).finite(regionError),
    y: z.number({ error: regionError }).finite(regionError),
    width: z.number({ error: regionError }).finite(regionError).positive(regionError),
    height: z.number({ error: regionError }).finite(regionError).positive(regionError),
  },
  { error: regionError },
);
export type ScreenshotRegion = z.infer<typeof screenshotRegionSchema>;

export function parseScreenshotRegion(value: string): ScreenshotRegion | undefined {
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length !== 4 || parts.some((part) => part.length === 0)) return undefined;
  const [x, y, width, height] = parts.map(Number);
  const parsed = screenshotRegionSchema.safeParse({ x, y, width, height });
  return parsed.success ? parsed.data : undefined;
}

const scaleError = `scale must be a number between 1 and ${SCREENSHOT_MAX_SCALE}`;
const paddingError = "padding must be a non-negative number";

/** Public screenshot options; renderer internals also enforce safe output bounds. */
export const screenshotOptionsSchema = z
  .object({
    format: z.enum(["png", "svg"], { error: 'format must be "png" or "svg"' }),
    renderer: z.string().exactOptional(),
    background: z.boolean().exactOptional(),
    dark: z.boolean().exactOptional(),
    theme: screenshotThemeSchema.exactOptional(),
    embedFonts: z.boolean().exactOptional(),
    scale: z
      .number({ error: scaleError })
      .finite(scaleError)
      .min(1, scaleError)
      .max(SCREENSHOT_MAX_SCALE, scaleError)
      .exactOptional(),
    padding: z.number({ error: paddingError }).finite(paddingError).min(0, paddingError).exactOptional(),
    region: screenshotRegionSchema.exactOptional(),
    elementIds: z.array(z.string()).exactOptional(),
    frameId: z.string().exactOptional(),
  })
  .superRefine((options, ctx) => {
    if (options.dark !== undefined && options.theme !== undefined && options.dark !== (options.theme === "dark")) {
      ctx.addIssue({ code: "custom", path: ["theme"], message: "theme and dark disagree" });
    }
    if (options.elementIds && options.frameId) {
      ctx.addIssue({ code: "custom", path: ["frameId"], message: "elementIds and frameId are mutually exclusive" });
    }
    if (options.region && options.frameId) {
      ctx.addIssue({ code: "custom", path: ["region"], message: "region and frameId are mutually exclusive" });
    }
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
    width: z.number().positive().max(1e7).optional(),
    height: z.number().positive().max(1e7).optional(),
    ids: z.array(z.string()).optional(),
  })
  .passthrough()
  .superRefine((options, ctx) => {
    if (options.width !== undefined || options.height !== undefined) {
      if (
        options.action !== "focus" ||
        options.ids ||
        [options.x, options.y, options.width, options.height].includes(undefined)
      )
        ctx.addIssue({ code: "custom", message: "Focus a region with x, y, width and height, without ids" });
    }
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
