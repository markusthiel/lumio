import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { store, notify } = vi.hoisted(() => ({
  store: new Map<string, string>(),
  notify: vi.fn(async (_backups: unknown[]) => true),
}));

vi.mock("../db.js", () => ({
  prisma: {
    systemConfig: {
      findMany: async ({ where }: { where: { key: { in: string[] } } }) =>
        where.key.in
          .filter((k) => store.has(k))
          .map((key) => ({ key, value: store.get(key)! })),
      deleteMany: async ({ where }: { where: { key: { in: string[] } } }) => {
        for (const k of where.key.in) store.delete(k);
      },
      upsert: async ({ create }: { create: { key: string; value: string } }) => {
        store.set(create.key, create.value);
      },
    },
  },
}));
vi.mock("./notifier.js", () => ({ notifySuperAdminsBackupProblem: notify }));

const { checkBackupAlerts } = await import("./backup-alert.js");
const { checkBackups } = await import("./system-health.js");
const { tmplSuperBackupProblem } = await import("./mail.js");

const HOUR = 60 * 60 * 1000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const inDays = (days: number) => new Date(Date.now() + days * 24 * HOUR);

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "backup-"));
  file = join(dir, "status.txt");
  vi.stubEnv("BACKUP_STATUS_PATH", file);
  store.clear();
  notify.mockClear();
  notify.mockResolvedValue(true);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const write = (at: string, ...targets: string[]) =>
  writeFileSync(file, [at, "1234", ...targets, ""].join("\n"));

describe("backup status", () => {
  it("still reads files with timestamp and size only", async () => {
    write(ago(5));
    expect((await checkBackups())[0]).toMatchObject({
      health: "ok",
      sizeBytes: 1234,
      targets: [],
    });
  });

  it("does not warn while the daily job is still running", async () => {
    write(ago(24.5));
    expect((await checkBackups())[0]!.health).toBe("ok");
  });

  it("warns at once when one target failed", async () => {
    const good = ago(1);
    write(good, `target|Hetzner|ok|${good}|${good}`, `target|Backblaze B2|failed|${good}|`);
    const [db] = await checkBackups();
    expect(db!.health).toBe("warning");
    expect(db!.message).toContain("Backblaze B2");
    expect(db!.targets).toEqual([
      { name: "Hetzner", ok: true, lastSuccessAt: good },
      { name: "Backblaze B2", ok: false, lastSuccessAt: null },
    ]);
  });

  it("is critical when no run was ever complete", async () => {
    write("never", `target|B2|failed|${ago(1)}|`);
    expect((await checkBackups())[0]!.health).toBe("critical");
  });
});

describe("backup alert", () => {
  it("mails once, on escalation, and again after 7 days", async () => {
    write(ago(30));
    await checkBackupAlerts();
    await checkBackupAlerts();
    expect(notify).toHaveBeenCalledTimes(1);

    write(ago(80));
    await checkBackupAlerts();
    await checkBackupAlerts(inDays(6));
    expect(notify).toHaveBeenCalledTimes(2);
    await checkBackupAlerts(inDays(7.1));
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it("starts over after the backup worked again", async () => {
    write(ago(80));
    await checkBackupAlerts();
    write(ago(1));
    await checkBackupAlerts();
    expect(store.size).toBe(0);
    write(ago(30));
    await checkBackupAlerts();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("stays quiet where no backup was ever set up", async () => {
    await checkBackupAlerts();
    expect(notify).not.toHaveBeenCalled();
  });

  it("tries again when no mail went out", async () => {
    notify.mockResolvedValue(false);
    write(ago(80));
    await checkBackupAlerts();
    await checkBackupAlerts();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("names the failed target in the mail", () => {
    const mail = tmplSuperBackupProblem({
      locale: "de",
      superUrl: "https://studio.example.com/super/backup",
      backups: [
        {
          key: "db",
          lastBackupAt: "2026-11-18T03:00:00.000Z",
          targets: [
            { name: "Hetzner", ok: true },
            { name: "Backblaze B2", ok: false },
          ],
        },
      ],
    });
    expect(mail.subject).toBe("Lumio: Backup prüfen (Datenbank)");
    expect(mail.text).toContain("18. November 2026");
    expect(mail.text).toContain("Ziel Backblaze B2");
    expect(mail.text).not.toContain("Ziel Hetzner");
  });
});
