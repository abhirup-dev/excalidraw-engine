export function fractionalIndex(value: unknown): string | null {
  if (typeof value !== "string" || !/^[A-Za-z][0-9A-Za-z]+$/.test(value)) return null;
  const head = value.charCodeAt(0);
  const integerLength = head >= 97 ? head - 95 : 92 - head;
  if (value.length < integerLength || (value.length > integerLength && value.endsWith("0"))) return null;
  if (head === 65 && /^A0{26}$/.test(value)) return null;
  return value;
}

export const byIndex = (a: { index?: unknown }, b: { index?: unknown }) => {
  const x = typeof a.index === "string" ? a.index : "";
  const y = typeof b.index === "string" ? b.index : "";
  return x < y ? -1 : x > y ? 1 : 0;
};

/** SQLite already returns indexed rows in layer order. Only repair gaps, duplicates or inversions. */
export function strictlyOrdered<T extends { index?: unknown }>(
  items: readonly T[],
): items is readonly (T & { index: string })[] {
  let previous = "";
  for (const item of items) {
    const key = fractionalIndex(item.index);
    if (key === null || key <= previous) return false;
    previous = key;
  }
  return true;
}
