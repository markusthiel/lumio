/**
 * Metadaten-Filter fürs Studio-Raster (#91): Format, Kamera, Objektiv,
 * Brennweite. Innerhalb einer Gruppe ODER, zwischen Gruppen UND.
 */

export type Orientation = "landscape" | "portrait" | "square";

export interface MetaFile {
  width: number | null;
  height: number | null;
  photo?: {
    camera?: string;
    lens?: string;
    focalLength?: number;
    focalLength35?: number;
  } | null;
}

export interface MetaFilterState {
  orientation: Set<Orientation>;
  camera: Set<string>;
  lens: Set<string>;
  /** Brennweite als Anzeige-Schlüssel, z. B. "35". */
  focal: Set<string>;
}

export type MetaGroup = keyof MetaFilterState;

export const emptyMetaFilter = (): MetaFilterState => ({
  orientation: new Set(),
  camera: new Set(),
  lens: new Set(),
  focal: new Set(),
});

export function metaFilterActive(f: MetaFilterState): boolean {
  return (
    f.orientation.size + f.camera.size + f.lens.size + f.focal.size > 0
  );
}

export function metaFilterCount(f: MetaFilterState): number {
  return f.orientation.size + f.camera.size + f.lens.size + f.focal.size;
}

/**
 * Format aus den Pixelmaßen (zuverlässiger als das EXIF-Orientation-Tag:
 * die gespeicherten Maße sind schon richtig gedreht). Bis 3 % Abweichung
 * gilt als quadratisch.
 */
export function orientationOf(f: MetaFile): Orientation | null {
  if (!f.width || !f.height) return null;
  const r = f.width / f.height;
  if (r > 1.03) return "landscape";
  if (r < 1 / 1.03) return "portrait";
  return "square";
}

/** Brennweite als Schlüssel: auf ganze mm gerundet ("35", "23"). */
export function focalKey(f: MetaFile): string | null {
  const fl = f.photo?.focalLength;
  if (!fl) return null;
  return String(Math.round(fl));
}

function valueOf(f: MetaFile, group: MetaGroup): string | null {
  switch (group) {
    case "orientation":
      return orientationOf(f);
    case "camera":
      return f.photo?.camera ?? null;
    case "lens":
      return f.photo?.lens ?? null;
    case "focal":
      return focalKey(f);
  }
}

export function matchesMetaFilter(f: MetaFile, filter: MetaFilterState): boolean {
  for (const group of Object.keys(filter) as MetaGroup[]) {
    const sel = filter[group] as Set<string>;
    if (sel.size === 0) continue;
    const v = valueOf(f, group);
    if (v === null || !sel.has(v)) return false;
  }
  return true;
}

/** Vorkommende Werte je Gruppe mit Anzahl — für die Auswahlliste. */
export function metaFacets(
  files: MetaFile[]
): Record<MetaGroup, Array<{ value: string; count: number }>> {
  const groups: MetaGroup[] = ["orientation", "camera", "lens", "focal"];
  const out = {} as Record<MetaGroup, Array<{ value: string; count: number }>>;
  for (const g of groups) {
    const counts = new Map<string, number>();
    for (const f of files) {
      const v = valueOf(f, g);
      if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    let list = [...counts.entries()].map(([value, count]) => ({ value, count }));
    if (g === "focal") {
      list.sort((a, b) => Number(a.value) - Number(b.value));
    } else if (g === "orientation") {
      const order: Orientation[] = ["landscape", "portrait", "square"];
      list.sort(
        (a, b) =>
          order.indexOf(a.value as Orientation) -
          order.indexOf(b.value as Orientation)
      );
    } else {
      list.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
    }
    out[g] = list;
  }
  return out;
}
