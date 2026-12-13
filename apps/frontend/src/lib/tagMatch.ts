/**
 * Tag-Namen abgleichen — für „Anlegen mit Vorschlag“ (#88, #98).
 *
 * Neue Tags entstehen jetzt auch beim Zuweisen und beim Upload. Damit
 * daraus kein Wildwuchs wird („Luftbild“, „luftbild“, „Luft-Bild“,
 * „Luftbidl“), schlagen wir vorhandene Tags vor und bieten „Neu anlegen“
 * nur an, wenn keiner im Kern gleich heißt.
 */

export interface NamedTag {
  id: string;
  name: string;
  parentId?: string | null;
}

/** Vergleichsform: klein, ohne Akzente, ohne Leer-/Satzzeichen. */
export function normalizeTagName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Anzeigeform eines eingegebenen Namens: getrimmt, Mehrfach-Leerzeichen
 *  zusammengezogen. */
export function cleanTagName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

function levenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Wie viele Tippfehler gelten bei dieser Länge noch als „gemeint“. */
function typoBudget(len: number): number {
  if (len < 4) return 0;
  if (len < 8) return 1;
  return 2;
}

/** Vorhandener Tag, der im Kern genauso heißt (Groß/klein, Akzente,
 *  Leer-/Bindestriche egal) — dann wird NICHT neu angelegt. */
export function findSameTag<T extends NamedTag>(
  tags: T[],
  name: string
): T | null {
  const n = normalizeTagName(name);
  if (!n) return null;
  return tags.find((t) => normalizeTagName(t.name) === n) ?? null;
}

/**
 * Vorschläge zu einer Eingabe, beste zuerst:
 *   1. gleicher Kern, 2. beginnt damit, 3. enthält es, 4. Tippfehler-nah.
 */
export function suggestTags<T extends NamedTag>(
  tags: T[],
  query: string,
  limit = 8
): T[] {
  const q = normalizeTagName(query);
  if (!q) return tags.slice(0, limit);
  const scored: Array<{ t: T; score: number }> = [];
  for (const t of tags) {
    const n = normalizeTagName(t.name);
    let score: number | null = null;
    if (n === q) score = 0;
    else if (n.startsWith(q)) score = 1;
    else if (n.includes(q)) score = 2;
    else {
      const budget = typoBudget(Math.max(q.length, n.length));
      if (budget > 0) {
        // Tippfehler gegen den ganzen Namen und gegen den gleich langen
        // Anfang (für halb getippte Namen).
        const d = Math.min(
          levenshtein(q, n, budget),
          levenshtein(q, n.slice(0, q.length), budget)
        );
        if (d <= budget) score = 3 + d;
      }
    }
    if (score !== null) scored.push({ t, score });
  }
  scored.sort(
    (a, b) => a.score - b.score || a.t.name.localeCompare(b.t.name)
  );
  return scored.slice(0, limit).map((s) => s.t);
}

/** Anzeige-Pfad eines Tags in einer Hierarchie: „Eltern / Kind“. */
export function tagPath<T extends NamedTag>(
  tag: T,
  byId: Map<string, T>
): string {
  const parts = [tag.name];
  let cur = tag.parentId ? byId.get(tag.parentId) : undefined;
  let guard = 0;
  while (cur && guard++ < 10) {
    parts.unshift(cur.name);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return parts.join(" / ");
}

/** Kommagetrennte Eingabe in saubere, eindeutige Namen zerlegen. */
export function splitTagInput(input: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.split(/[,;\n]/)) {
    const name = cleanTagName(raw);
    const n = normalizeTagName(name);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(name);
  }
  return out;
}
