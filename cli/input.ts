import { stat } from "node:fs/promises";
import { z } from "zod";
import { blockPositionOptionsSchema, cameraOptionsSchema } from "../src/board/render-schema.ts";
import { createBoardElementSchema, plainObjectSchema, updateBoardElementSchema } from "../src/board/schema.ts";
import { isBlockId, MAX_BLOCK_SOURCE } from "../src/protocol/blocks.ts";
import { epoch, revision, transactionId } from "../src/protocol/fields-schema.ts";
import { opSchema } from "../src/protocol/ops.ts";
import { actions } from "../src/sidecar/action-schema.ts";
import { Usage } from "./grammar.ts";

export const engineOrigin = z
  .url({ protocol: /^https?$/ })
  .transform((s) => new URL(s))
  .refine((url) => !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash);
const transaction = z.strictObject({
  id: transactionId.optional(),
  ifEpoch: epoch.optional(),
  ifRev: revision.optional(),
  ops: z.array(opSchema).min(1),
});
const scene = actions.scene.extend({
  elements: z.array(plainObjectSchema),
  blocks: z.unknown().optional(),
  files: z.unknown().optional(),
});

export function jsonFields(cmd: string, input: unknown) {
  switch (cmd) {
    case "add":
      return Array.isArray(input)
        ? { elements: z.array(createBoardElementSchema).min(1).parse(input) }
        : { element: createBoardElementSchema.parse(input) };
    case "image":
      return { element: createBoardElementSchema.extend({ type: z.literal("image") }).parse(input) };
    case "arrange":
      return actions.arrange.parse({ moves: input });
    case "apply":
      return transaction.parse(input);
    case "replace":
    case "import": {
      const { elements, blocks, herdrDraw, files } = scene.parse(input);
      return { elements, blocks: blocks ?? herdrDraw?.blocks, files };
    }
    case "camera":
      return cameraOptionsSchema.parse(input);
    case "update":
      return { fields: updateBoardElementSchema.parse(input) };
    default:
      throw Error("Missing JSON contract for " + cmd);
  }
}

const blockTargetSchema = z
  .string()
  .refine(isBlockId, "Use a block ID of up to 64 letters, digits, hyphens or underscores");
const blockSourceSchema = z
  .string({ error: "Expected Mermaid source text" })
  .max(MAX_BLOCK_SOURCE, `Mermaid source exceeds ${MAX_BLOCK_SOURCE} characters`)
  .regex(/\S/, "Mermaid source is required");
const blockExpectedSourceSchema = z
  .string()
  .max(MAX_BLOCK_SOURCE, `Expected source exceeds ${MAX_BLOCK_SOURCE} characters`);
const coordText = z
  .string()
  .trim()
  .min(1, "Expected --at x,y")
  .transform(Number)
  .pipe(
    z.number({ error: "Expected --at x,y with finite numbers" }).finite("Expected --at x,y with finite numbers"),
  );
export const blockPositionSchema = z
  .string({ error: "Expected --at x,y" })
  .transform((value) => value.split(","))
  .pipe(z.tuple([coordText, coordText], { error: "Expected --at x,y" }))
  .transform(([x, y]) => ({ x, y }))
  .pipe(blockPositionOptionsSchema.required());

const looksLikeSourcePath = (value: string) =>
  value.startsWith("/") || value.startsWith("./") || value.startsWith("../") || /\.(mmd|mermaid)$/i.test(value);

async function readBlockText(value: string, label: string): Promise<string> {
  if (value === "-") return Bun.stdin.text();
  if (!/[\r\n]/.test(value)) {
    const info = await stat(value).catch(() => null);
    if (info) {
      if (!info.isFile()) throw new Usage(`${label} is not a file: ${value}`);
      if (info.size > MAX_BLOCK_SOURCE * 4) throw new Usage(`${label} exceeds ${MAX_BLOCK_SOURCE} characters`);
      return Bun.file(value).text();
    }
    if (looksLikeSourcePath(value)) throw new Usage(`${label} file does not exist: ${value}`);
  }
  return value;
}

export async function blockRequestBody(pos: string[], opts: Record<string, string>) {
  const action = pos[0];
  const target = blockTargetSchema.parse(pos[1]);
  if (action === "put") {
    const sourceArg = pos[2];
    if (!sourceArg) throw new Usage("Expected block put ID SOURCE");
    if (sourceArg === "-" && opts["expect-source"] === "-")
      throw new Usage("Cannot read both SOURCE and --expect-source from stdin");
    const source = blockSourceSchema.parse(await readBlockText(sourceArg, "Mermaid source"));
    const position = opts.at !== undefined ? blockPositionSchema.parse(opts.at) : {};
    const expected =
      opts["expect-source"] !== undefined
        ? { expectedSource: blockExpectedSourceSchema.parse(await readBlockText(opts["expect-source"], "Expected source")) }
        : {};
    return { action: "put", target, source, ...position, ...expected };
  }
  if (action === "move") {
    if (opts.at === undefined) throw new Usage("Expected --at x,y for block move");
    return { action: "move", target, ...blockPositionSchema.parse(opts.at) };
  }
  if (action === "detach" || action === "remove") return { action, target };
  throw new Usage("Expected block put, move, detach or remove");
}
