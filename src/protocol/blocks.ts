// Diagram blocks (docs/PLATFORM-PROPOSAL.md section 2.2): Mermaid source compiled into editable elements. The block
// keeps the source, its position and the ids of the elements it generated (each prefixed `<block id>:`).

export interface DiagramBlock {
  readonly id: string;
  readonly source: string;
  readonly x: number;
  readonly y: number;
  readonly members: readonly string[];
}

export const MAX_BLOCK_SOURCE = 50_000;

export const isBlockId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id);

/** Problems that keep `value` from being a valid block (empty when it is one). */
export function blockProblems(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["not an object"];
  const b = value as Record<string, unknown>;
  const problems: string[] = [];
  if (!isBlockId(b.id)) problems.push("id: up to 64 letters, digits, hyphens or underscores");
  if (typeof b.source !== "string" || !b.source.trim() || b.source.length > MAX_BLOCK_SOURCE)
    problems.push(`source: non-empty text up to ${MAX_BLOCK_SOURCE} characters`);
  for (const k of ["x", "y"]) if (typeof b[k] !== "number" || !Number.isFinite(b[k])) problems.push(`${k}: expected a finite number`);
  const members = b.members;
  if (!Array.isArray(members) || !members.length) problems.push("members: expected a non-empty list");
  else if (
    new Set(members).size !== members.length ||
    !members.every((m) => typeof m === "string" && isBlockId(b.id) && m.startsWith(`${b.id}:`))
  )
    problems.push("members: unique ids, each prefixed with the block id and a colon");
  return problems;
}
