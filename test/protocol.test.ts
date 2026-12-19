import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  assertCanonicalElement,
  bumpClock,
  clockOf,
  derivedFields,
  ELEMENT_TYPES,
  elementProblems,
  isCanonicalElement,
  supersedes,
} from "../src/protocol/index.ts";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/base.excalidraw"), "utf8")) as {
  elements: Record<string, unknown>[];
};
const rect = () => structuredClone(fixture.elements.find((e) => e.type === "rectangle") as Record<string, unknown>);

test("every element of the shared fixture is canonical", () => {
  for (const e of fixture.elements) expect(elementProblems(e)).toEqual([]);
});

test("malformed elements are rejected with the offending field", () => {
  const cases: [string, (e: Record<string, unknown>) => void, RegExp][] = [
    ["missing id", (e) => delete e.id, /^id:/],
    ["bad x", (e) => (e.x = "10"), /^x:/],
    ["NaN width", (e) => (e.width = Number.NaN), /^width:/],
    ["version 0", (e) => (e.version = 0), /^version:/],
    ["float nonce", (e) => (e.versionNonce = 1.5), /^versionNonce:/],
    ["no isDeleted", (e) => delete e.isDeleted, /^isDeleted:/],
    ["bad boundElements", (e) => (e.boundElements = [{ id: 3 }]), /^boundElements:/],
    ["shorthand label", (e) => (e.label = { text: "hi" }), /^label: agent shorthand/],
    ["server field", (e) => (e.changedRev = 3), /^changedRev: server metadata/],
    ["paints", (e) => (e.paints = []), /^paints: server metadata/],
  ];
  for (const [name, mutate, problem] of cases) {
    const e = rect();
    mutate(e);
    expect(isCanonicalElement(e), name).toBe(false);
    expect(
      elementProblems(e).some((p) => problem.test(p)),
      `${name}: ${elementProblems(e)}`,
    ).toBe(true);
  }
  expect(elementProblems(null)).toEqual(["not an object"]);
  expect(elementProblems([])).toEqual(["not an object"]);
  const arrow = structuredClone(fixture.elements.find((e) => e.type === "arrow") as Record<string, unknown>);
  arrow.points = [[0, 0]];
  expect(elementProblems(arrow)).toContainEqual(expect.stringMatching(/^points:/));
  const text = structuredClone(fixture.elements.find((e) => e.type === "text") as Record<string, unknown>);
  delete text.fontSize;
  expect(() => assertCanonicalElement(text)).toThrow(/fontSize/);
});

test("unknown element types and unknown fields round-trip as canonical", () => {
  const e = { ...rect(), type: "future-widget", someNewField: { nested: true } };
  expect(isCanonicalElement(e)).toBe(true);
});

test("clock rules: higher version wins, equal versions go to the lower nonce, bumps exceed both sides", () => {
  expect(supersedes({ version: 3, nonce: 9 }, { version: 2, nonce: 1 })).toBe(true);
  expect(supersedes({ version: 2, nonce: 1 }, { version: 2, nonce: 9 })).toBe(true);
  expect(supersedes({ version: 2, nonce: 9 }, { version: 2, nonce: 1 })).toBe(false);
  expect(supersedes({ version: 2, nonce: 1 }, { version: 2, nonce: 1 })).toBe(false);
  const e = rect();
  const next = bumpClock(clockOf(e as never), { version: 10, nonce: 5 }, () => 0.5);
  expect(next.version).toBe(11);
  expect(next.nonce).not.toBe(e.versionNonce);
  const same = bumpClock({ version: 1, nonce: 2 ** 30 }, undefined, () => 0.5);
  expect(same.nonce).not.toBe(2 ** 30);
});

test("derived fields are bound-text geometry only", () => {
  expect(derivedFields({ type: "text", containerId: "box" })).toEqual(["x", "y", "width", "height"]);
  expect(derivedFields({ type: "text", containerId: null })).toEqual([]);
  expect(derivedFields({ type: "rectangle" })).toEqual([]);
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory())
      return ["upstream", "assets", "protocol", "node_modules"].includes(name) ? [] : sources(p);
    return /\.(ts|tsx|js|mjs)$/.test(name) ? [p] : [];
  });
}

test("no module outside src/protocol keeps its own element-type list", () => {
  const root = join(import.meta.dir, "..");
  const types = ELEMENT_TYPES.filter((t) => t !== "selection");
  const offenders: string[] = [];
  for (const file of [...sources(join(root, "src")), ...sources(join(root, "client")), ...sources(join(root, "cli"))]) {
    // A literal list naming six or more element types is a type list.
    for (const m of readFileSync(file, "utf8").matchAll(/(?:\[|new Set\(\[)([^\]]*)\]/g)) {
      const named = types.filter((t) => new RegExp(`["']${t}["']`).test(m[1] ?? ""));
      if (named.length >= 6) offenders.push(`${relative(root, file)}: ${named.join(",")}`);
    }
  }
  expect(offenders).toEqual([]);
});
