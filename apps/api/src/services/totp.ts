/**
 * Lumio API — TOTP / 2FA Service
 *
 * Verwendet otplib v13 (async-first, audited Crypto via @noble/hashes).
 *
 * Flow:
 *   1. setupTotp(userId)        → generiert temp Secret + QR-Code
 *                                  Secret wird in user.totpSecret gespeichert,
 *                                  totpEnabled bleibt false bis Verify
 *   2. activateTotp(userId, t)  → prüft den ersten Token, aktiviert 2FA und
 *                                  liefert die Backup-Codes
 *   3. verifyTotp(secret, t)    → wird im Login-Flow aufgerufen
 *   4. consumeBackupCode(uid,c) → einmaliger Code als Fallback
 *   5. disableTotp(userId)      → schaltet 2FA aus
 *
 * Backup-Codes: 8 Stück à 10 hex chars, sha256-gehasht in der DB.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  generateSecret as otplibGenerateSecret,
  generate as otplibGenerate,
  verify as otplibVerify,
  generateURI as otplibGenerateURI,
} from "otplib";
import QRCode from "qrcode";

import { prisma } from "../db.js";

const ISSUER = "Lumio";
const BACKUP_CODE_COUNT = 8;
const BACKUP_CODE_BYTES = 5; // 10 hex chars

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------
export async function setupTotp(userId: string): Promise<{
  secret: string;
  qrDataUrl: string;
  otpauthUri: string;
}> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, tenantId: true, totpEnabled: true },
  });
  if (!user) throw new Error("user_not_found");
  if (user.totpEnabled) throw new Error("totp_already_enabled");

  const tenant = await prisma.tenant.findUnique({
    where: { id: user.tenantId },
    select: { name: true },
  });

  const secret = otplibGenerateSecret();
  // Label: <tenant>:<email> — so steht's auch in Google Authenticator
  const label = `${tenant?.name ?? ISSUER}:${user.email}`;
  const otpauthUri = otplibGenerateURI({
    issuer: ISSUER,
    label,
    secret,
  });

  // Secret temporär speichern; totpEnabled bleibt false
  await prisma.user.update({
    where: { id: userId },
    data: { totpSecret: secret, totpEnabled: false },
  });

  const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
    errorCorrectionLevel: "M",
    width: 280,
  });

  return { secret, qrDataUrl, otpauthUri };
}

// ---------------------------------------------------------------------------
// Activate
// ---------------------------------------------------------------------------
export async function activateTotp(
  userId: string,
  token: string
): Promise<{ backupCodes: string[] }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { totpSecret: true, totpEnabled: true },
  });
  if (!user || !user.totpSecret) {
    throw new Error("setup_required");
  }
  if (user.totpEnabled) {
    throw new Error("already_activated");
  }

  const step = await verifyTotpCode(user.totpSecret, token);
  if (step === null) {
    throw new Error("invalid_token");
  }

  // Backup-Codes generieren — Klartext zurück an den User (einmalig anzeigen),
  // Hashes in die DB
  const codes: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i++) {
    const code = randomBytes(BACKUP_CODE_BYTES).toString("hex"); // 10 chars
    codes.push(formatBackupCode(code));
    hashes.push(hashCode(code));
  }

  await prisma.user.update({
    where: { id: userId },
    data: {
      totpEnabled: true,
      totpBackupCodes: hashes.join(","),
      // The activating code is used up as well.
      totpLastStep: step,
    },
  });

  return { backupCodes: codes };
}

// ---------------------------------------------------------------------------
// Verify (im Login-Flow)
// ---------------------------------------------------------------------------
export async function verifyTotpForUser(
  userId: string,
  token: string
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { totpSecret: true, totpEnabled: true },
  });
  if (!user || !user.totpEnabled || !user.totpSecret) return false;

  // Backup-Code als Alternative
  if (/^[0-9a-f]{4}-[0-9a-f]{6}$/i.test(token.trim())) {
    return consumeBackupCode(userId, token.trim());
  }
  const step = await verifyTotpCode(user.totpSecret, token);
  if (step === null) return false;

  // Each code works once: claim its time step in the write, so two parallel
  // requests with the same code cannot both pass.
  const res = await prisma.user.updateMany({
    where: { id: userId, ...unusedTotpStep(user.totpSecret, step) },
    data: { totpLastStep: step },
  });
  return res.count === 1;
}

// ---------------------------------------------------------------------------
// Backup-Codes
// ---------------------------------------------------------------------------
/**
 * Versucht einen Backup-Code einzulösen. Bei Erfolg wird der Code aus der
 * Liste entfernt (one-time-use). Zeitkonstanter Vergleich pro Eintrag.
 */
export async function consumeBackupCode(
  userId: string,
  code: string
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { totpBackupCodes: true, totpEnabled: true },
  });
  if (!user || !user.totpEnabled || !user.totpBackupCodes) return false;

  const remaining = takeBackupCode(user.totpBackupCodes, code);
  if (remaining === null) return false;

  // Only redeem if the list is unchanged since it was read. Otherwise two
  // parallel requests could use the same code, or bring a used one back.
  const res = await prisma.user.updateMany({
    where: { id: userId, totpBackupCodes: user.totpBackupCodes },
    data: { totpBackupCodes: remaining },
  });
  return res.count === 1;
}

/** Anzahl verbleibender Backup-Codes (für UI) */
export async function backupCodeCount(userId: string): Promise<number> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { totpBackupCodes: true },
  });
  if (!user?.totpBackupCodes) return 0;
  return user.totpBackupCodes.split(",").filter(Boolean).length;
}

// ---------------------------------------------------------------------------
// Disable
// ---------------------------------------------------------------------------
/**
 * Schaltet 2FA für den User aus. Erwartet einen gültigen Token oder
 * Backup-Code als Bestätigung — damit jemand, der das Studio-Tab geöffnet
 * hat, nicht einfach das 2FA wegklicken kann.
 */
export async function disableTotp(
  userId: string,
  confirmationToken: string
): Promise<boolean> {
  const ok = await verifyTotpForUser(userId, confirmationToken);
  if (!ok) return false;
  await prisma.user.update({
    where: { id: userId },
    data: {
      totpEnabled: false,
      totpSecret: null,
      totpBackupCodes: null,
      totpLastStep: null,
    },
  });
  return true;
}

// ---------------------------------------------------------------------------
// Helpers (auch von super-totp.ts genutzt)
// ---------------------------------------------------------------------------
/** Neuer Satz Backup-Codes: Klartext (formatiert) für die einmalige
 *  Anzeige + Hashes (kommagetrennt) für die DB. */
export function generateBackupCodeSet(): { codes: string[]; hashesCsv: string } {
  const codes: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i++) {
    const code = randomBytes(BACKUP_CODE_BYTES).toString("hex");
    codes.push(formatBackupCode(code));
    hashes.push(hashCode(code));
  }
  return { codes, hashesCsv: hashes.join(",") };
}

/** Sucht einen Backup-Code in der Hash-Liste. Treffer → die Liste ohne
 *  diesen Code (zum Zurückschreiben), sonst null. */
export function takeBackupCode(hashesCsv: string, code: string): string | null {
  const normalized = code.replace(/[-\s]/g, "").toLowerCase();
  if (!/^[0-9a-f]{10}$/.test(normalized)) return null;
  const targetHash = hashCode(normalized);
  const codes = hashesCsv.split(",").filter(Boolean);
  const idx = codes.findIndex((h) => timingSafeEqualStr(h, targetHash));
  if (idx === -1) return null;
  codes.splice(idx, 1);
  return codes.join(",");
}

/** Sieht die Eingabe wie ein Backup-Code aus (XXXX-YYYYYY)? */
export function looksLikeBackupCode(token: string): boolean {
  return /^[0-9a-f]{4}-[0-9a-f]{6}$/i.test(token.trim());
}

/** Checks a 6-digit TOTP code against a secret. Returns the time step the
 *  code belongs to, or null if it is wrong. The caller has to claim the step
 *  (see unusedTotpStep), otherwise the code can be used again. */
export async function verifyTotpCode(
  secret: string,
  token: string
): Promise<number | null> {
  // "012 345" is fine too
  const cleaned = token.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleaned)) return null;
  const result = await otplibVerify({ secret, token: cleaned });
  return result.valid && "timeStep" in result ? result.timeStep : null;
}

/** Condition for claiming a time step: same secret, and no code of this step
 *  or a later one was accepted before. */
export function unusedTotpStep(secret: string, step: number) {
  return {
    totpSecret: secret,
    OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }],
  };
}

/** Neues Secret + otpauth-URI + QR-Code für ein Label. */
export async function createTotpEnrollment(label: string): Promise<{
  secret: string;
  otpauthUri: string;
  qrDataUrl: string;
}> {
  const secret = otplibGenerateSecret();
  const otpauthUri = otplibGenerateURI({ issuer: ISSUER, label, secret });
  const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
    errorCorrectionLevel: "M",
    width: 280,
  });
  return { secret, otpauthUri, qrDataUrl };
}

function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

function formatBackupCode(raw: string): string {
  // 1234567890 → "1234-567890" (lesbarer für den User)
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// Tests-only — TOTP gegen ein Secret generieren
export async function _generateForTest(secret: string): Promise<string> {
  return otplibGenerate({ secret });
}
