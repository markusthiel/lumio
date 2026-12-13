/**
 * Dateinamen-Filter für das Studio-Raster (#90).
 *
 * Eingabe-Formen (Groß/klein egal):
 *   - `air`             enthält „air“
 *   - `4711 air`        enthält „4711“ UND „air“ (Leerzeichen = und)
 *   - `*_air_*.jpg`     Platzhalter: * beliebig viele, ? genau ein Zeichen
 *                       (mit Platzhalter zählt der ganze Name)
 *   - `/^4711.*_air/`   regulärer Ausdruck zwischen Schrägstrichen
 */

export type FilenameMatcher =
  | { ok: true; test: (name: string) => boolean; active: boolean }
  | { ok: false; error: "invalid_regex" };

function globToRegex(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    "^" + esc.replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
    "i"
  );
}

export function parseFilenameFilter(input: string): FilenameMatcher {
  const q = input.trim();
  if (!q) return { ok: true, test: () => true, active: false };

  const re = /^\/(.+)\/([a-z]*)$/.exec(q);
  if (re) {
    try {
      // Immer ohne Groß/klein-Unterscheidung; nur sinnvolle Flags.
      const flags = "i" + re[2].replace(/[^msu]/g, "");
      const rx = new RegExp(re[1], flags);
      return { ok: true, test: (n) => rx.test(n), active: true };
    } catch {
      return { ok: false, error: "invalid_regex" };
    }
  }

  const tests = q
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => {
      if (/[*?]/.test(term)) {
        const rx = globToRegex(term);
        return (n: string) => rx.test(n);
      }
      const needle = term.toLowerCase();
      return (n: string) => n.toLowerCase().includes(needle);
    });
  return {
    ok: true,
    test: (n) => tests.every((t) => t(n)),
    active: true,
  };
}
