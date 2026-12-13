#!/usr/bin/env node
/**
 * Aktualisiert src/data/disposable-email-domains.ts aus der gepflegten
 * Community-Liste (CC0, https://github.com/disposable-email-domains/disposable-email-domains).
 *
 *   node scripts/update-disposable-domains.mjs
 *
 * Eigene Ergaenzungen gehoeren NICHT in die generierte Datei, sondern in
 * EXTRA_BLOCKED_DOMAINS in src/services/disposable-email.ts.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SOURCE =
  "https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf";

const res = await fetch(SOURCE);
if (!res.ok) {
  console.error(`Download fehlgeschlagen: HTTP ${res.status}`);
  process.exit(1);
}
const domains = Array.from(
  new Set(
    (await res.text())
      .split("\n")
      .map((l) => l.trim().toLowerCase())
      .filter((l) => l && !l.startsWith("#") && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(l))
  )
).sort();

if (domains.length < 1000) {
  console.error(`Nur ${domains.length} Domains — Liste sieht kaputt aus, breche ab.`);
  process.exit(1);
}

const out = `/**
 * GENERIERT von scripts/update-disposable-domains.mjs — nicht von Hand
 * editieren. Quelle: disposable-email-domains (CC0 1.0).
 * Stand: ${new Date().toISOString().slice(0, 10)}, ${domains.length} Domains.
 */
export const DISPOSABLE_EMAIL_DOMAINS: readonly string[] = ${JSON.stringify(domains)};
`;
const target = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "data", "disposable-email-domains.ts");
writeFileSync(target, out);
console.log(`${domains.length} Domains nach ${target} geschrieben.`);
