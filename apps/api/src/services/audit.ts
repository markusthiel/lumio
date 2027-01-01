/**
 * Lumio API — Audit Log
 *
 * Zentraler Helfer zum Schreiben von Audit-Events in die events-Tabelle.
 * Wird von Routen aufgerufen, wenn etwas Sicherheits- oder
 * Compliance-relevantes passiert: Logins, Galerie-CRUD, File-Deletes,
 * Share-Creates, Selection-Finalize, Branding-Updates.
 *
 * Failure-Verhalten: stille Failures. Ein Audit-Log-Write soll niemals
 * den eigentlichen Request killen — wenn die events-Tabelle kurz nicht
 * erreichbar ist, loggen wir die Warnung und der User merkt nichts.
 *
 * Datenschutz: das payload-Feld ist absichtlich JSON, nicht Free-Text.
 * Aufrufer sollen nur strukturierte, nicht-sensible Daten reinschreiben
 * (Titel, neue Werte, Anzahl Files). Keine Passwörter, keine Tokens,
 * keine E-Mail-Bodies. IP wird gespeichert, weil sie für Forensik der
 * mit Abstand wertvollste Datenpunkt ist.
 */
import { prisma } from "../db.js";
import { logger } from "../logger.js";
import { auditContext } from "./audit-context.js";

export type AuditActorType =
  | "user"
  | "access"
  | "system"
  | "super_admin"
  | "customer";

export interface AuditLogInput {
  /** tenantId ist null bei plattform-globalen Super-Admin-Aktionen
   *  (Login/Logout). Bei Aktionen gegen einen konkreten Tenant
   *  (suspend/archive/owner-invite) den jeweiligen Tenant-ID setzen. */
  tenantId: string | null;
  actorType: AuditActorType;
  actorId?: string | null;
  action: string; // siehe Aktion-Konventionen unten
  targetType?: string | null;
  targetId?: string | null;
  payload?: Record<string, unknown> | null;
  ipAddress?: string | null;
}

/**
 * Action-Naming-Konvention: punktnotiert, `<resource>.<verb>`.
 *
 *   auth.login                  — erfolgreicher Login
 *   auth.login.failed           — Passwort falsch / 2FA falsch
 *   auth.logout
 *   gallery.create
 *   gallery.update
 *   gallery.delete
 *   file.delete
 *   file.bulk                   — payload: { action, count }
 *   share.create
 *   share.delete
 *   share.unlock                — Kunde hat sich an einem Share-Token erfolgreich angemeldet
 *   selection.finalize
 *   branding.update
 *   customer.login              — Kunde hat sich im Portal angemeldet (#100)
 *   customer.login_failed       — Anmelde-Link benutzt/abgelaufen
 *   customer.login_unknown      — Link für unbekannte/deaktivierte Adresse angefragt
 *   customer.login_link_throttled — zu viele Links für einen Kunden
 *   customer.* / customer_org.* — Kunden/Firmen angelegt, geändert, gelöscht, Freigaben
 *
 *   billing.*                   — Abo und Zahlungen; was Stripe meldet, schreibt der Worker
 *
 * Neue Aktionen einfach hinzufügen — das Schema verträgt freien Text.
 * Routen ohne eigenen Aufruf: services/audit-routes.ts.
 */
export async function logEvent(input: AuditLogInput): Promise<void> {
  const ctx = auditContext.getStore();
  if (ctx) ctx.logged = true;
  // Only what the user did: a super admin's own events name them already.
  const via =
    input.actorType !== "user"
      ? {}
      : {
          ...(ctx?.impersonatedBy && { impersonatedBy: ctx.impersonatedBy }),
          ...(ctx?.apiToken && { via: "api_token" }),
        };
  const payload = { ...input.payload, ...via };
  try {
    await prisma.event.create({
      data: {
        tenantId: input.tenantId,
        actorType: input.actorType,
        actorId: input.actorId ?? null,
        action: input.action,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        payload: (Object.keys(payload).length > 0 ? payload : null) as never,
        ipAddress: input.ipAddress ?? null,
      },
    });
  } catch (err) {
    logger.warn(
      { err, action: input.action, tenantId: input.tenantId },
      "audit: write failed"
    );
  }
}
