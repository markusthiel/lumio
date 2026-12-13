/**
 * Lumio API — Wegwerf-Adressen erkennen
 *
 * Wird beim Self-Service-Signup geprueft. Ein Studio mit Wegwerf-Adresse
 * ist praktisch nie ein echter Kunde, aber ein bequemer Weg, um ueber
 * unsere Mail-Infrastruktur Einladungen an fremde Adressen zu schicken.
 *
 * Quellen:
 *   1. DISPOSABLE_EMAIL_DOMAINS — Community-Liste (CC0), aktualisieren mit
 *      `node scripts/update-disposable-domains.mjs`
 *   2. EXTRA_BLOCKED_DOMAINS — eigene Funde, die (noch) nicht in der
 *      Community-Liste stehen
 *   3. SIGNUP_BLOCKED_EMAIL_DOMAINS (Env) — Ergaenzungen ohne Deploy
 *
 * Subdomains zaehlen mit: "x.mailinator.com" ist gesperrt, wenn
 * "mailinator.com" gesperrt ist.
 */
import { config } from "../config.js";
import { DISPOSABLE_EMAIL_DOMAINS } from "../data/disposable-email-domains.js";

/** Eigene Ergaenzungen. Kleinbuchstaben, ohne "@". */
const EXTRA_BLOCKED_DOMAINS: readonly string[] = [
  // Dez. 2026: automatisierte "QA Agent"-Signups mit Invite-Mails
  "terminatormail.com",
];

let cached: { envRaw: string | undefined; set: Set<string> } | null = null;

function blockedSet(): Set<string> {
  const envRaw = config.SIGNUP_BLOCKED_EMAIL_DOMAINS;
  if (cached && cached.envRaw === envRaw) return cached.set;
  const set = new Set<string>(DISPOSABLE_EMAIL_DOMAINS);
  for (const d of EXTRA_BLOCKED_DOMAINS) set.add(d);
  for (const d of (envRaw ?? "").split(",")) {
    const clean = d.trim().toLowerCase().replace(/^@/, "");
    if (clean) set.add(clean);
  }
  cached = { envRaw, set };
  return set;
}

/** true, wenn die Domain der Adresse (oder eine Eltern-Domain) gesperrt ist. */
export function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  if (!domain) return false;
  const set = blockedSet();
  const parts = domain.split(".");
  // domain selbst + alle Eltern-Domains bis zur Second-Level-Domain
  for (let i = 0; i <= parts.length - 2; i++) {
    if (set.has(parts.slice(i).join("."))) return true;
  }
  return false;
}
