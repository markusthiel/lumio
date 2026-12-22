/** One line of details for an entry in the order timeline. Nested values are
 *  written as "outer.inner: value"; empty ones are left out. */
export function formatEventData(data: Record<string, unknown> | null): string {
  return entries(data ?? {})
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(" · ");
}

function entries(data: Record<string, unknown>, prefix = ""): [string, unknown][] {
  return Object.entries(data).flatMap(([k, v]): [string, unknown][] => {
    if (v === null || v === undefined || v === "" || k === "sweeper") return [];
    if (typeof v === "object") {
      return entries(v as Record<string, unknown>, `${prefix}${k}.`);
    }
    return [[`${prefix}${k}`, v]];
  });
}
