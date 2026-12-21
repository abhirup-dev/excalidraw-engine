import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { parse } from "../cli/grammar.ts";
import { render } from "../src/board/render.ts";
import {
  parseScreenshotRegion,
  SCREENSHOT_MAX_SCALE,
  screenshotOptionsSchema,
  screenshotRegionSchema,
} from "../src/board/render-schema.ts";
import {
  DEFAULT_MAX_DIMENSION,
  RenderError,
  renderScene,
} from "../src/board/upstream/core/render/index.js";
import { startEngine } from "./support/v2-engine.ts";

const { Resvg } = createRequire(import.meta.url)("@resvg/resvg-js") as {
  Resvg: new (svg: string, opts?: Record<string, unknown>) => { render(): { width: number; height: number; pixels: Uint8Array } };
};

function paethPredictor(a: number, b: number, c: number) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilterByte(filter: number, x: number, a: number, b: number, c: number) {
  switch (filter) {
    case 0:
      return x;
    case 1:
      return (x + a) & 255;
    case 2:
      return (x + b) & 255;
    case 3:
      return (x + ((a + b) >> 1)) & 255;
    default:
      return (x + paethPredictor(a, b, c)) & 255;
  }
}

function collectIdat(buf: Buffer) {
  const chunks: Buffer[] = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (buf.subarray(offset + 4, offset + 8).toString("ascii") === "IDAT") {
      chunks.push(buf.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }
  return Buffer.concat(chunks);
}

/** Reads width, height, and RGBA pixels from an 8-bit RGB/RGBA PNG buffer. */
function inspectPng(buf: Buffer) {
  expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const bpp = colorType === 6 ? 4 : 3;
  expect(bitDepth).toBe(8);
  expect(colorType === 6 || colorType === 2).toBe(true);
  const raw = inflateSync(collectIdat(buf));
  const stride = width * bpp;
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const rowStart = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? (pixels[dst + i - bpp] ?? 0) : 0;
      const b = y > 0 ? (pixels[dst - stride + i] ?? 0) : 0;
      const c = y > 0 && i >= bpp ? (pixels[dst - stride + i - bpp] ?? 0) : 0;
      pixels[dst + i] = unfilterByte(filter, raw[rowStart + i] ?? 0, a, b, c);
    }
  }
  const rgbaAt = (x: number, y: number): [number, number, number, number] => {
    const idx = (y * width + x) * bpp;
    return [pixels[idx] ?? 0, pixels[idx + 1] ?? 0, pixels[idx + 2] ?? 0, bpp === 4 ? (pixels[idx + 3] ?? 0) : 255];
  };
  return { width, height, rgbaAt };
}

describe("screenshot Zod schemas", () => {
  test("validates theme, region, scale and cross-field rules", () => {
    expect(
      screenshotOptionsSchema.parse({
        format: "png",
        theme: "dark",
        region: { x: -10, y: 20.5, width: 400, height: 300 },
        scale: 2,
        extra: "stripped",
      }),
    ).toEqual({
      format: "png",
      theme: "dark",
      region: { x: -10, y: 20.5, width: 400, height: 300 },
      scale: 2,
    });

    expect(parseScreenshotRegion("-100, -50.5, 400, 300")).toEqual({ x: -100, y: -50.5, width: 400, height: 300 });
    for (const bad of ["", "0,0,100", "0,0,100,100,1", "0,,100,100", "0,0,0,100", "0,0,100,-5", "a,0,10,10"]) {
      expect(parseScreenshotRegion(bad)).toBeUndefined();
    }

    for (const invalid of [
      { format: "png", theme: "sepia" },
      { format: "png", theme: "dark", dark: false },
      { format: "png", theme: "light", dark: true },
      { format: "png", scale: 0.5 },
      { format: "png", scale: SCREENSHOT_MAX_SCALE + 1 },
      { format: "png", scale: Number.NaN },
      { format: "png", padding: -1 },
      { format: "png", region: { x: 0, y: 0, width: 0, height: 100 } },
      { format: "png", region: { x: 0, y: 0, width: 100, height: -10 } },
      { format: "png", region: { x: Number.POSITIVE_INFINITY, y: 0, width: 100, height: 100 } },
      { format: "png", region: { x: 0, y: 0, width: 100, height: 100 }, frameId: "f1" },
      { format: "png", elementIds: ["a"], frameId: "f1" },
    ]) {
      expect(screenshotOptionsSchema.safeParse(invalid).success).toBe(false);
    }

    expect(screenshotRegionSchema.safeParse({ x: 0, y: 0, width: 10, height: 10 }).success).toBe(true);
    expect(screenshotOptionsSchema.safeParse({ format: "png", theme: "dark", dark: true }).success).toBe(true);
  });
});

describe("upstream renderer theme, region, scale and output bounds", () => {
  const twoBoxes = [
    {
      id: "red",
      type: "rectangle",
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      backgroundColor: "#ff0000",
      strokeColor: "#ff0000",
      fillStyle: "solid",
      roughness: 0,
    },
    {
      id: "blue",
      type: "rectangle",
      x: 300,
      y: 200,
      width: 100,
      height: 100,
      backgroundColor: "#0000ff",
      strokeColor: "#0000ff",
      fillStyle: "solid",
      roughness: 0,
    },
  ];

  test("theme defaults to light and dark theme renders dark background", async () => {
    const defaultSvg = await renderScene({ elements: twoBoxes, files: {} }, { format: "svg" });
    const lightSvg = await renderScene({ elements: twoBoxes, files: {} }, { format: "svg", theme: "light" });
    const darkSvg = await renderScene({ elements: twoBoxes, files: {} }, { format: "svg", theme: "dark" });
    const darkFlagSvg = await renderScene({ elements: twoBoxes, files: {} }, { format: "svg", dark: true });

    expect(defaultSvg).toEqual(lightSvg);
    expect(darkSvg).toEqual(darkFlagSvg);
    expect(lightSvg.data).not.toContain("invert(93%)");
    expect(darkSvg.data).toContain("invert(93%) hue-rotate(180deg)");

    const lightPng = await renderScene({ elements: twoBoxes, files: {} }, { format: "png", theme: "light" });
    const darkPng = await renderScene({ elements: twoBoxes, files: {} }, { format: "png", theme: "dark" });
    const lightInfo = inspectPng(Buffer.from(lightPng.data, "base64"));
    const darkInfo = inspectPng(Buffer.from(darkPng.data, "base64"));
    expect(lightInfo.rgbaAt(0, 0)).toEqual([255, 255, 255, 255]);
    const [dr, dg, db, da] = darkInfo.rgbaAt(0, 0);
    expect(da).toBe(255);
    expect(Math.max(dr, dg, db)).toBeLessThan(32);
  });

  test("region crops exact canvas coordinates, scales PNG, and strips synthetic marker", async () => {
    const region = { x: 300, y: 200, width: 100, height: 100 };
    const svg = await renderScene({ elements: twoBoxes, files: {} }, { format: "svg", region });
    expect(svg.width).toBe(100);
    expect(svg.height).toBe(100);
    expect(svg.data).not.toContain("region-crop.excalidraw.invalid");
    expect(svg.data).not.toContain("#ff0000");
    expect(svg.data).toContain("#0000ff");

    const png1 = await renderScene({ elements: twoBoxes, files: {} }, { format: "png", region, scale: 1 });
    const png2 = await renderScene({ elements: twoBoxes, files: {} }, { format: "png", region, scale: 2 });
    const info1 = inspectPng(Buffer.from(png1.data, "base64"));
    const info2 = inspectPng(Buffer.from(png2.data, "base64"));
    expect([png1.width, png1.height]).toEqual([100, 100]);
    expect([info1.width, info1.height]).toEqual([100, 100]);
    expect([png2.width, png2.height]).toEqual([200, 200]);
    expect([info2.width, info2.height]).toEqual([200, 200]);
    expect(info1.rgbaAt(50, 50)).toEqual([0, 0, 255, 255]);
    expect(info2.rgbaAt(100, 100)).toEqual([0, 0, 255, 255]);

    const darkRegion = await render(twoBoxes, { format: "png", theme: "dark", region, scale: 2 });
    const darkInfo = inspectPng(Buffer.from(darkRegion.data, "base64"));
    expect([darkInfo.width, darkInfo.height]).toEqual([200, 200]);
    const [r, g, b] = darkInfo.rgbaAt(100, 100);
    expect(b).toBeGreaterThan(r);
    expect(r).toBeGreaterThan(150);
    expect(g).toBeGreaterThan(150);
  });

  test("region cropping stays exact when named frames, negative coordinates or empty canvas are present", async () => {
    const framed = [
      { id: "zone", type: "frame", x: 100, y: 200, width: 200, height: 120, name: "Zone" },
      {
        id: "fill",
        type: "rectangle",
        x: 100,
        y: 200,
        width: 200,
        height: 120,
        frameId: "zone",
        backgroundColor: "#00aa00",
        strokeColor: "#00aa00",
        fillStyle: "solid",
        roughness: 0,
      },
    ];
    const cropped = await renderScene(
      { elements: framed, files: {} },
      { format: "png", region: { x: 100, y: 200, width: 200, height: 120 } },
    );
    const info = inspectPng(Buffer.from(cropped.data, "base64"));
    expect([info.width, info.height]).toEqual([200, 120]);
    // Inside the top edge of the frame; a 20.5px frame-label drift would show white here.
    expect(info.rgbaAt(100, 10)).toEqual([0, 170, 0, 255]);

    const negativeEmpty = await renderScene(
      { elements: [], files: {} },
      { format: "svg", theme: "dark", region: { x: -200, y: -150, width: 120, height: 80 } },
    );
    expect(negativeEmpty.width).toBe(120);
    expect(negativeEmpty.height).toBe(80);
    const px = new Resvg(negativeEmpty.data, { logLevel: "off" }).render().pixels;
    expect(px[3]).toBe(255);
    expect(Math.max(px[0] ?? 0, px[1] ?? 0, px[2] ?? 0)).toBeLessThan(32);
  });

  test("safe output size checks reject unsafe regions and keep huge scenes bounded", async () => {
    const cases = [
      { format: "png" as const, region: { x: 0, y: 0, width: DEFAULT_MAX_DIMENSION + 1, height: 100 } },
      { format: "svg" as const, region: { x: 0, y: 0, width: DEFAULT_MAX_DIMENSION + 1, height: 100 } },
      { format: "png" as const, region: { x: 0, y: 0, width: 3000, height: 1000 }, scale: 3 },
      { format: "png" as const, region: { x: 0, y: 0, width: 6000, height: 6000 }, scale: 1 },
      { format: "png" as const, region: { x: 0, y: 0, width: 0.1, height: 0.1 }, scale: 1 },
    ];
    for (const options of cases) {
      await expect(renderScene({ elements: twoBoxes, files: {} }, options)).rejects.toBeInstanceOf(RenderError);
    }

    const hugeScene = [
      { id: "a", type: "rectangle", x: 0, y: 0, width: 50, height: 50 },
      { id: "b", type: "rectangle", x: 200_000, y: 200_000, width: 50, height: 50 },
    ];
    const scaled = await renderScene({ elements: hugeScene, files: {} }, { format: "png" });
    expect(scaled.width).toBeLessThanOrEqual(DEFAULT_MAX_DIMENSION);
    expect(scaled.height).toBeLessThanOrEqual(DEFAULT_MAX_DIMENSION);
    expect(scaled.warnings.some((w) => w.includes("scale reduced"))).toBe(true);
  });
});

describe("board screenshot CLI end-to-end", () => {
  const engine = startEngine();
  const origin = engine.origin;
  const dir = mkdtempSync(join(tmpdir(), "board-screenshot-"));
  afterAll(() => {
    engine.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runCli(args: string[], target = origin) {
    const proc = Bun.spawn([process.execPath, "cli/board.ts", ...args], {
      env: {
        ...process.env,
        BOARD_URL: target,
        BOARD: "",
        AGENT_BOARDS_BOARD: "",
        HC_TERMINAL_ID: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { out, err, code };
  }

  test("grammar accepts negative region coordinates and help documents screenshot flags", async () => {
    expect(
      parse(["screenshot", "--board", "demo", "--theme", "dark", "--region", "-40,-20,200,100", "--scale", "2"]),
    ).toEqual({
      cmd: "screenshot",
      pos: [],
      opts: { board: "demo", theme: "dark", region: "-40,-20,200,100", scale: "2" },
    });
    const help = await runCli(["screenshot", "--help", "--json"]);
    expect(help.code).toBe(0);
    const parsed = JSON.parse(help.out);
    expect(parsed.options.map((o: { flags: string }) => o.flags)).toEqual(
      expect.arrayContaining([
        "--format <TYPE>",
        "--out <FILE>",
        "--theme <THEME>",
        "--region <X,Y,W,H>",
        "--scale <N>",
      ]),
    );
    expect(parsed.defaults.join(" ")).toContain("--format defaults to png");
    expect(parsed.defaults.join(" ")).toContain("--theme defaults to light");
    expect(parsed.defaults.join(" ")).toContain("--scale defaults to 1");
  });

  test("validates screenshot flags before any network I/O", async () => {
    let hits = 0;
    const trap = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits++;
        return Response.json({});
      },
    });
    try {
      for (const args of [
        ["screenshot", "--board", "x", "--theme", "neon"],
        ["screenshot", "--board", "x", "--region", "0,0,100"],
        ["screenshot", "--board", "x", "--region", "0,0,0,100"],
        ["screenshot", "--board", "x", "--region", "0,,100,100"],
        ["screenshot", "--board", "x", "--scale", "0"],
        ["screenshot", "--board", "x", "--scale", "5"],
        ["screenshot", "--board", "x", "--scale", "abc"],
        ["screenshot", "--board", "x", "--format", "jpeg"],
      ]) {
        const result = await runCli([...args, "--json"], trap.url.origin);
        expect(result.code).toBe(2);
        expect(result.err).toBe("");
        expect(JSON.parse(result.out)).toMatchObject({ code: "usage" });
      }
      expect(hits).toBe(0);
    } finally {
      trap.stop(true);
    }
  });

  test("renders default, themed, cropped, scaled PNG/SVG and rejects oversized output cleanly", async () => {
    const scope = ["--board", "shot-e2e", "--json"];
    expect((await runCli(["create", ...scope])).code).toBe(0);
    expect(
      (
        await runCli([
          "add",
          JSON.stringify([
            {
              id: "red",
              type: "rectangle",
              x: 0,
              y: 0,
              width: 100,
              height: 100,
              backgroundColor: "#ff0000",
              strokeColor: "#ff0000",
              fillStyle: "solid",
              roughness: 0,
            },
            {
              id: "blue",
              type: "rectangle",
              x: 300,
              y: 200,
              width: 100,
              height: 100,
              backgroundColor: "#0000ff",
              strokeColor: "#0000ff",
              fillStyle: "solid",
              roughness: 0,
            },
          ]),
          ...scope,
        ])
      ).code,
    ).toBe(0);

    const defaultFile = join(dir, "default.png");
    const defaultShot = await runCli(["screenshot", "--out", defaultFile, ...scope]);
    expect(defaultShot.code, defaultShot.out).toBe(0);
    const defaultJson = JSON.parse(defaultShot.out);
    const defaultPng = inspectPng(readFileSync(defaultFile));
    expect(defaultJson).toEqual({ file: defaultFile, width: defaultPng.width, height: defaultPng.height });
    expect(defaultPng.rgbaAt(0, 0)).toEqual([255, 255, 255, 255]);

    const croppedFile = join(dir, "dark-crop.png");
    const croppedShot = await runCli([
      "screenshot",
      "--theme",
      "dark",
      "--region",
      "300,200,100,100",
      "--scale",
      "2",
      "--out",
      croppedFile,
      ...scope,
    ]);
    expect(croppedShot.code, croppedShot.out).toBe(0);
    expect(JSON.parse(croppedShot.out)).toEqual({ file: croppedFile, width: 200, height: 200 });
    const croppedPng = inspectPng(readFileSync(croppedFile));
    expect([croppedPng.width, croppedPng.height]).toEqual([200, 200]);
    const [r, g, b] = croppedPng.rgbaAt(100, 100);
    expect(b).toBeGreaterThan(r);
    expect(r).toBeGreaterThan(150);
    expect(g).toBeGreaterThan(150);

    const svgFile = join(dir, "dark-crop.svg");
    const svgShot = await runCli([
      "screenshot",
      "--format",
      "svg",
      "--theme",
      "dark",
      "--region",
      "-50,-40,120,80",
      "--out",
      svgFile,
      ...scope,
    ]);
    expect(svgShot.code, svgShot.out).toBe(0);
    expect(JSON.parse(svgShot.out)).toEqual({ file: svgFile, width: 120, height: 80 });
    const svgText = readFileSync(svgFile, "utf8");
    expect(svgText).toContain('width="120"');
    expect(svgText).toContain('height="80"');
    expect(svgText).toContain("invert(93%) hue-rotate(180deg)");
    expect(svgText).not.toContain("region-crop.excalidraw.invalid");

    const oversized = await runCli([
      "screenshot",
      "--region",
      "0,0,3000,3000",
      "--scale",
      "3",
      ...scope,
    ]);
    expect(oversized.code).toBe(1);
    expect(JSON.parse(oversized.out).message).toContain("exceeds maximum dimension");
    expect(JSON.parse((await runCli(["status", ...scope])).out).rev).toBe(1);
  });
});

test("font fallback for symbols does not misidentify the language", async () => {
  const result = await render([{ id: "symbol", type: "text", x: 0, y: 0, text: "Menu — ⋮" }], { format: "png" });
  expect(result.warnings.some((w) => w.startsWith("system fonts were used"))).toBe(true);
});
