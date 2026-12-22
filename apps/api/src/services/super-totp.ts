/**
 * Lumio API — TOTP / 2FA für Super-Admins (#85)
 *
 * Gleicher Ablauf wie services/totp.ts für Studio-User, nur auf der
 * Tabelle super_admins:
 *   1. setupSuperTotp(id)          → temp Secret + QR-Code
 *   2. activateSuperTotp(id, t)    → erster Code aktiviert, liefert Backup-Codes
 *   3. verifySuperTotp(id, t)      → Login-Schritt 2 (TOTP oder Backup-Code)
 *   4. disableSuperTotp(id, t)     → aus, bestätigt mit aktuellem Code
 *
 * Krypto-Helfer (Backup-Codes, Code-Prüfung, QR) kommen aus totp.ts.
 */
import { prisma } from "../db.js";
import {
  createTotpEnrollment,
  generateBackupCodeSet,
  looksLikeBackupCode,
  takeBackupCode,
  unusedTotpStep,
  verifyTotpCode,
} from "./totp.js";

export async function setupSuperTotp(superAdminId: string): Promise<{
  qrDataUrl: string;
  otpauthUri: string;
}> {
  const admin = await prisma.superAdmin.findUnique({
    where: { id: superAdminId },
    select: { email: true, totpEnabled: true },
  });
  if (!admin) throw new Error("not_found");
  if (admin.totpEnabled) throw new Error("totp_already_enabled");

  const { secret, otpauthUri, qrDataUrl } = await createTotpEnrollment(
    `Lumio Super-Admin:${admin.email}`
  );
  await prisma.superAdmin.update({
    where: { id: superAdminId },
    data: { totpSecret: secret, totpEnabled: false, totpBackupCodes: null },
  });
  return { qrDataUrl, otpauthUri };
}

export async function activateSuperTotp(
  superAdminId: string,
  token: string
): Promise<{ backupCodes: string[] }> {
  const admin = await prisma.superAdmin.findUnique({
    where: { id: superAdminId },
    select: { totpSecret: true, totpEnabled: true },
  });
  if (!admin?.totpSecret) throw new Error("setup_required");
  if (admin.totpEnabled) throw new Error("already_activated");
  const step = await verifyTotpCode(admin.totpSecret, token);
  if (step === null) {
    throw new Error("invalid_token");
  }

  const { codes, hashesCsv } = generateBackupCodeSet();
  await prisma.superAdmin.update({
    where: { id: superAdminId },
    data: {
      totpEnabled: true,
      totpBackupCodes: hashesCsv,
      totpLastStep: step,
    },
  });
  return { backupCodes: codes };
}

/** Login-Schritt 2 und Bestätigung beim Ausschalten. Liefert, womit
 *  bestätigt wurde (fürs Audit-Log), oder null. */
export async function verifySuperTotp(
  superAdminId: string,
  token: string
): Promise<"totp" | "backup_code" | null> {
  const admin = await prisma.superAdmin.findUnique({
    where: { id: superAdminId },
    select: { totpSecret: true, totpEnabled: true, totpBackupCodes: true },
  });
  if (!admin?.totpEnabled || !admin.totpSecret) return null;

  if (looksLikeBackupCode(token)) {
    if (!admin.totpBackupCodes) return null;
    const remaining = takeBackupCode(admin.totpBackupCodes, token.trim());
    if (remaining === null) return null;
    // Nur einlösen, wenn die Liste seit dem Lesen unverändert ist —
    // verhindert, dass zwei parallele Requests denselben Code nutzen.
    const res = await prisma.superAdmin.updateMany({
      where: { id: superAdminId, totpBackupCodes: admin.totpBackupCodes },
      data: { totpBackupCodes: remaining },
    });
    return res.count === 1 ? "backup_code" : null;
  }

  const step = await verifyTotpCode(admin.totpSecret, token);
  if (step === null) return null;
  // Each code works once, see verifyTotpForUser in totp.ts.
  const res = await prisma.superAdmin.updateMany({
    where: { id: superAdminId, ...unusedTotpStep(admin.totpSecret, step) },
    data: { totpLastStep: step },
  });
  return res.count === 1 ? "totp" : null;
}

export async function superBackupCodeCount(superAdminId: string): Promise<number> {
  const admin = await prisma.superAdmin.findUnique({
    where: { id: superAdminId },
    select: { totpBackupCodes: true },
  });
  return admin?.totpBackupCodes?.split(",").filter(Boolean).length ?? 0;
}

export async function disableSuperTotp(
  superAdminId: string,
  confirmationToken: string
): Promise<boolean> {
  const method = await verifySuperTotp(superAdminId, confirmationToken);
  if (!method) return false;
  await prisma.superAdmin.update({
    where: { id: superAdminId },
    data: {
      totpEnabled: false,
      totpSecret: null,
      totpBackupCodes: null,
      totpLastStep: null,
    },
  });
  return true;
}
