/**
 * Mails the super admins when a system backup is overdue or a backup target
 * failed. Runs with the periodic sweeper (every 6 hours and shortly after the
 * start of the API).
 *
 * One mail when a problem appears, one more when it turns from warning to
 * critical, then a reminder every 7 days until the backup works again.
 * The state is kept in SystemConfig, so a restart does not send it again.
 *
 * Instances that never had a backup get no mail: docker-compose.prod.yml sets
 * BACKUP_STATUS_PATH for everyone, also where no backup script was set up.
 */
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { checkBackups, type BackupStatus } from "./system-health.js";
import { notifySuperAdminsBackupProblem } from "./notifier.js";

const REMINDER_MS = 7 * 24 * 60 * 60 * 1000;
const keyFor = (backup: string) => `backup_alert:${backup}`;

interface AlertState {
  level: "warning" | "critical";
  at: string;
}

function parseState(value: string | undefined): AlertState | null {
  if (!value) return null;
  try {
    const s = JSON.parse(value) as AlertState;
    return isNaN(new Date(s.at).getTime()) ? null : s;
  } catch {
    return null;
  }
}

/** Is a mail due for this backup? */
export function alertDue(
  backup: BackupStatus,
  state: AlertState | null,
  now: Date
): boolean {
  if (backup.health !== "warning" && backup.health !== "critical") return false;
  // No backup has ever run here, see above.
  if (!backup.lastBackupAt && backup.targets.length === 0) return false;
  if (!state) return true;
  if (state.level === "warning" && backup.health === "critical") return true;
  return now.getTime() - new Date(state.at).getTime() >= REMINDER_MS;
}

export async function checkBackupAlerts(now = new Date()): Promise<void> {
  try {
    const backups = await checkBackups();
    const rows = await prisma.systemConfig.findMany({
      where: { key: { in: backups.map((b) => keyFor(b.key)) } },
    });
    const states = new Map(rows.map((r) => [r.key, parseState(r.value)]));

    const recovered = backups
      .filter((b) => b.health === "ok" && states.has(keyFor(b.key)))
      .map((b) => keyFor(b.key));
    if (recovered.length > 0) {
      await prisma.systemConfig.deleteMany({ where: { key: { in: recovered } } });
    }

    const due = backups.filter((b) =>
      alertDue(b, states.get(keyFor(b.key)) ?? null, now)
    );
    if (due.length === 0) return;

    // Nobody reached (no SMTP, no super admin): try again with the next run.
    if (!(await notifySuperAdminsBackupProblem(due))) return;

    for (const b of due) {
      const key = keyFor(b.key);
      const value = JSON.stringify({ level: b.health, at: now.toISOString() });
      await prisma.systemConfig.upsert({
        where: { key },
        create: { key, value },
        update: { value },
      });
    }
    logger.warn({ backups: due.map((b) => b.key) }, "backup.alert_sent");
  } catch (err) {
    logger.warn({ err }, "backup.alert_failed");
  }
}
