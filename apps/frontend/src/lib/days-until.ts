/** Days from now until the moment, by the calendar of the viewer: later today
 *  is 0, any time tomorrow is 1. Null once the moment has passed. */
export function calendarDaysUntil(iso: string, now: Date = new Date()): number | null {
  const end = new Date(iso);
  if (end.getTime() <= now.getTime()) return null;
  // Date.UTC, because a local day has 23 or 25 hours when the clocks change.
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((day(end) - day(now)) / 86_400_000);
}
