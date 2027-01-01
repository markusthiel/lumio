"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  api,
  type SuperTenantDetail,
  type SuperTenantSubscription,
} from "@/lib/api";
import { calendarDaysUntil } from "@/lib/days-until";
import { SuperShell } from "@/components/super/SuperShell";
import { InviteOwnerDialog } from "@/components/super/InviteOwnerDialog";
import { useFormat, useT} from "@/lib/i18n";
import type { Formatters } from "@/lib/i18n/format";
import { useCatalogText } from "@/lib/catalog-i18n";
import { useErrorText } from "@/lib/error-i18n";
import { useConfirm, useNotify} from "@/components/ui/dialogs";

export default function SuperTenantDetailPage() {
  return (
    <SuperShell>
      <TenantDetail />
    </SuperShell>
  );
}

function TenantDetail() {
  const notify = useNotify();
  const confirm = useConfirm();
  const errText = useErrorText();
  const t = useT();
  const fmt = useFormat();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [tenant, setTenant] = useState<SuperTenantDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionBusy, setActionBusy] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);

  // Hard-Delete-Dialog: zeigt Slug-Confirm-Input. Wird nur ueber
  // den "Endgültig löschen"-Button geoeffnet, der wiederum nur
  // erscheint wenn Karenz vorbei ist.
  const [deleteDialog, setDeleteDialog] = useState<{
    mode: "delete" | "purge";
    typedSlug: string;
    error: string | null;
    pending: boolean;
  } | null>(null);

  // Export-Confirm + Status-Anzeige. Trigger des Tenant-Exports mit
  // Mail an alle Owner (bei archived Tenants).
  const [exportConfirm, setExportConfirm] = useState(false);
  const [exportResult, setExportResult] = useState<{
    exportId: string;
    itemCount: number;
    mailsSent: number;
    ownersTotal: number;
    tokenIssued: boolean;
  } | null>(null);
  const [exportPending, setExportPending] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  // Schedule-Archive-Dialog: Date-Picker mit Default heute+30Tage.
  // Triggert /super/tenants/:id/schedule-archive.
  const [scheduleDialog, setScheduleDialog] = useState(false);
  const [schedulePending, setSchedulePending] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  // Vor-formatiertes Default-Datum (heute + 30 Tage, YYYY-MM-DD für
  // das <input type=date>) — useState mit Lazy-Init damit es bei
  // Re-Renders nicht jedes Mal neu berechnet wird.
  const [scheduleDate, setScheduleDate] = useState<string>(() => {
    const d = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    return d.toISOString().slice(0, 10);
  });
  const [scheduleResult, setScheduleResult] = useState<{
    mailsSent: number;
    ownersTotal: number;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.superGetTenant(id);
      setTenant(r.tenant);
    } catch {
      router.push("/super/tenants");
    } finally {
      setLoading(false);
    }
  }, [id, router]);

  useEffect(() => {
    void load();
  }, [load]);

  async function suspend() {
    if (!tenant) return;
    if (!(await confirm({ message: t("super.tdSuspendConfirm", { name: tenant.name }) }))) return;
    setActionBusy(true);
    try {
      await api.superSuspendTenant(tenant.id);
      await load();
    } finally {
      setActionBusy(false);
    }
  }
  async function unsuspend() {
    if (!tenant) return;
    setActionBusy(true);
    try {
      await api.superUnsuspendTenant(tenant.id);
      await load();
    } finally {
      setActionBusy(false);
    }
  }
  async function performPurge() {
    if (!tenant || !deleteDialog) return;
    setDeleteDialog({ ...deleteDialog, pending: true, error: null });
    try {
      await api.superPurgeTenant(tenant.id, {
        confirmSlug: deleteDialog.typedSlug,
      });
      router.push("/super/tenants");
    } catch (err) {
      const msg =
        errText(err, t("super.tdDeleteError"));
      setDeleteDialog({ ...deleteDialog, pending: false, error: msg });
    }
  }

  async function archive() {
    if (!tenant) return;
    if (
      !(await confirm({ message: t("super.tdArchiveConfirm", { name: tenant.name }) }))
    )
      return;
    setActionBusy(true);
    try {
      await api.superArchiveTenant(tenant.id);
      await load();
    } finally {
      setActionBusy(false);
    }
  }

  async function performHardDelete() {
    if (!tenant || !deleteDialog) return;
    setDeleteDialog({ ...deleteDialog, pending: true, error: null });
    try {
      await api.superDeleteTenant(tenant.id, {
        confirmSlug: deleteDialog.typedSlug,
      });
      // Erfolg → zurück zur Tenant-Liste
      router.push("/super/tenants");
    } catch (err) {
      const msg = errText(err, t("super.tdDeleteErrorShort"));
      setDeleteDialog({
        ...deleteDialog,
        pending: false,
        error: msg,
      });
    }
  }

  async function triggerExport() {
    if (!tenant) return;
    setExportPending(true);
    setExportError(null);
    try {
      const res = await api.superExportTenant(tenant.id);
      setExportResult(res);
      setExportConfirm(false);
    } catch (err) {
      setExportError(errText(err, "Fehler"));
    } finally {
      setExportPending(false);
    }
  }

  async function performSchedule() {
    if (!tenant) return;
    setSchedulePending(true);
    setScheduleError(null);
    try {
      // <input type=date> liefert "YYYY-MM-DD" — wir setzen die Uhrzeit
      // auf 00:00:00 UTC für planbaren Vergleich. Wenn der Super-Admin
      // eine spezifische Uhrzeit will, braucht's einen DateTime-Picker
      // — aktuell zu viel UX-Aufwand für selten genutztes Feature.
      const scheduledAt = new Date(`${scheduleDate}T00:00:00.000Z`).toISOString();
      const res = await api.superScheduleArchive(tenant.id, { scheduledAt });
      setScheduleResult({
        mailsSent: res.mailsSent,
        ownersTotal: res.ownersTotal,
      });
      setScheduleDialog(false);
      await load();
    } catch (err) {
      setScheduleError(errText(err, "Fehler"));
    } finally {
      setSchedulePending(false);
    }
  }

  async function cancelSchedule() {
    if (!tenant) return;
    if (
      !(await confirm({ message: t("super.tdWithdrawArchiveConfirm", { name: tenant.name }) +
          "\n\n" +
          t("super.tdWithdrawArchiveNote") }))
    )
      return;
    setActionBusy(true);
    try {
      await api.superCancelScheduledArchive(tenant.id);
      await load();
    } catch (err) {
      notify(errText(err, t("common.error")));
    } finally {
      setActionBusy(false);
    }
  }

  if (loading || !tenant) {
    return <div className="px-4 sm:px-8 py-6 text-ink-tertiary">{t("common.loading")}</div>;
  }

  return (
    <div className="px-4 sm:px-8 py-6 max-w-4xl">
      <div className="text-ui-xs text-ink-tertiary mb-1">
        <button
          type="button"
          onClick={() => router.push("/super/tenants")}
          className="hover:text-ink-secondary"
        >
          {t("super.tdBackToTenants")}
        </button>{" "}
        /
      </div>
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-3">
            {tenant.name}
            <StatusBadge
              status={tenant.status}
              readOnly={!!tenant.subscription?.readOnlySince}
            />
          </h1>
          <div className="text-ui-sm text-ink-tertiary mt-1 font-mono">
            {tenant.slug}
            {tenant.customDomain && ` · ${tenant.customDomain}`}
          </div>
        </div>
        <div className="flex gap-2 flex-wrap justify-end">
          {tenant.status === "active" && (
            <ActionButton
              onClick={suspend}
              disabled={actionBusy}
              variant="warning"
            >
              {t("super.tdSuspend")}
            </ActionButton>
          )}
          {tenant.status === "suspended" && (
            <ActionButton
              onClick={unsuspend}
              disabled={actionBusy}
              variant="success"
            >
              {t("super.tdReactivate")}
            </ActionButton>
          )}
          {tenant.status === "active" && !tenant.archiveScheduledAt && (
            <ActionButton
              onClick={() => setScheduleDialog(true)}
              disabled={actionBusy}
              variant="warning"
            >
              {t("super.tdSchedulePreArchive")}
            </ActionButton>
          )}
          {tenant.status !== "archived" && (
            <ActionButton
              onClick={archive}
              disabled={actionBusy}
              variant="danger"
            >
              {t("super.tdArchive")}
            </ActionButton>
          )}
          {(!tenant.subscription ||
            (tenant.subscription.status !== "active" &&
              tenant.subscription.status !== "past_due")) && (
            <ActionButton
              onClick={() =>
                setDeleteDialog({
                  mode: "purge",
                  typedSlug: "",
                  error: null,
                  pending: false,
                })
              }
              disabled={actionBusy}
              variant="danger"
            >
              {t("super.tdDeleteNowTest")}
            </ActionButton>
          )}
          {/* Hard-Delete erst nach Karenz. Button nur sichtbar wenn:
              - Tenant ist archiviert
              - Karenz ist vorbei (karenz.active === false)
              UI zeigt sonst einen Banner mit Restzeit (siehe unten). */}
          {tenant.status === "archived" &&
            tenant.karenz &&
            !tenant.karenz.active && (
              <ActionButton
                onClick={() =>
                  setDeleteDialog({
                    mode: "delete",
                    typedSlug: "",
                    error: null,
                    pending: false,
                  })
                }
                disabled={actionBusy}
                variant="danger"
              >
                {t("super.tdDeleteFinal")}
              </ActionButton>
            )}
        </div>
      </div>

      {/* Schedule-Archive-Banner: zeigt sich bei aktiven Tenants mit
          archiveScheduledAt. Wenn Stichtag noch in der Zukunft → blau.
          Wenn Stichtag erreicht → rot mit "jetzt archivieren"-Hinweis. */}
      {tenant.status === "active" && tenant.archiveScheduledAt && (
        <ScheduledArchiveBanner
          scheduledAt={tenant.archiveScheduledAt}
          onCancel={cancelSchedule}
          onArchiveNow={archive}
          busy={actionBusy}
        />
      )}

      {/* Karenz-Banner: zeigt sich nur bei archivierten Tenants. Wenn
          die 30 Tage noch laufen → "noch X Tage". Wenn vorbei →
          "Hard-Delete jetzt möglich". Macht klar in welchem Zustand
          der Tenant ist und was als naechstes passieren kann. */}
      {tenant.status === "archived" && tenant.karenz && (
        <div
          className={`rounded-md border px-4 py-3 mb-6 ${
            tenant.karenz.active
              ? "border-semantic-warning/30 bg-semantic-warning/8"
              : "border-semantic-danger/30 bg-semantic-danger/8"
          }`}
        >
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="text-ui-sm text-ink-secondary min-w-0 flex-1">
              <span className="font-medium text-ink-primary">
                {tenant.karenz.active
                  ? t("super.tdGraceRunning", {
                      days: tenant.karenz.remainingDays,
                    })
                  : t("super.tdGraceExpired")}
              </span>
              <div className="text-ui-xs text-ink-tertiary mt-1">
                {tenant.karenz.active ? (
                  <>
                    Archiviert am{" "}
                    {tenant.archivedAt
                      ? new Date(tenant.archivedAt).toLocaleDateString()
                      : "—"}
                    . Du kannst dem Tenant einen Datenexport-Link per Mail
                    zukommen lassen (Button rechts). Hard-Delete entfernt
                    danach alle Daten + S3-Objekte irreversibel.
                  </>
                ) : (
                  <>
                    {t("super.tdDeleteFinalHint")}
                  </>
                )}
              </div>
            </div>
            <div className="flex-shrink-0">
              <ActionButton
                onClick={() => setExportConfirm(true)}
                disabled={actionBusy}
                variant="ghost"
              >
                {t("super.tdTriggerExport")}
              </ActionButton>
            </div>
          </div>
        </div>
      )}

      {tenant.billingPurgeAt && (
        <div className="rounded-md border border-semantic-warning/30 bg-semantic-warning/8 px-4 py-3 mb-6">
          <div className="text-ui-sm font-medium text-ink-primary">
            {t("super.tdBillingPurge", { date: fmt.date(tenant.billingPurgeAt) })}
          </div>
          <div className="text-ui-xs text-ink-tertiary mt-1">
            {t("super.tdBillingPurgeHint")}
          </div>
        </div>
      )}

      {tenant.stripeCancelFailedAt && (
        <div className="rounded-md border border-semantic-danger/30 bg-semantic-danger/8 px-4 py-3 mb-6">
          <div className="text-ui-sm font-medium text-ink-primary">
            {t("super.tdCancelFailed", {
              date: fmt.date(tenant.stripeCancelFailedAt),
            })}
          </div>
          {tenant.stripeCancelError && (
            <div className="text-ui-xs text-ink-tertiary mt-1 break-words">
              {tenant.stripeCancelError}
            </div>
          )}
        </div>
      )}

      {/* Pending-Deletion-Banner: Tenant ist in der 60-Tage-Karenz fuer
          Self-Service-Loeschung. Hinweis + (verlinkter) Cancel im Dashboard. */}
      {tenant.status === "pending_deletion" &&
        tenant.selfDeletionScheduledFor && (
          <div className="rounded-md border border-semantic-warning/30 bg-semantic-warning/8 px-4 py-3 mb-6">
            <div className="text-ui-sm">
              <span className="font-medium text-ink-primary">
                Self-Service-Löschung läuft — Hard-Delete am{" "}
                {new Date(tenant.selfDeletionScheduledFor).toLocaleDateString(
                  fmt.bcp47,
                  { day: "2-digit", month: "long", year: "numeric" }
                )}
              </span>
              <div className="text-ui-xs text-ink-tertiary mt-1">
                {t("super.tdCancelGraceHint")}
              </div>
            </div>
          </div>
        )}

      <Section title={t("super.tdTabBilling")}>
        {tenant.subscription ? (
          <BillingBlock
            subscription={tenant.subscription}
            tenantId={tenant.id}
            onChanged={() => void load()}
          />
        ) : (
          <NoSubscriptionBlock
            tenantId={tenant.id}
            onChanged={() => void load()}
          />
        )}
      </Section>

      <Section title={t("super.tdTabMetadata")}>
        {editingMeta ? (
          <EditMetaForm
            tenant={tenant}
            onSaved={async () => {
              setEditingMeta(false);
              await load();
            }}
            onCancel={() => setEditingMeta(false)}
          />
        ) : (
          <dl className="text-ui-sm grid grid-cols-[140px_1fr] gap-y-1.5">
            <Label>{t("super.tdSlug")}</Label>
            <span className="font-mono">{tenant.slug}</span>
            <Label>{t("super.tdCustomDomain")}</Label>
            <span className="font-mono">{tenant.customDomain ?? "—"}</span>
            <Label>{t("super.tdGalleries")}</Label>
            <span>{tenant.galleryCount}</span>
            <Label>{t("super.tdCreated")}</Label>
            <span>{new Date(tenant.createdAt).toLocaleString(fmt.bcp47)}</span>
            <Label>{t("super.tdLastUpdate")}</Label>
            <span>{new Date(tenant.updatedAt).toLocaleString(fmt.bcp47)}</span>
            {tenant.archivedAt && (
              <>
                <Label>{t("super.tdArchivedOn")}</Label>
                <span>
                  {new Date(tenant.archivedAt).toLocaleString(fmt.bcp47)}
                </span>
              </>
            )}
          </dl>
        )}
        {!editingMeta && tenant.status !== "archived" && (
          <button
            type="button"
            onClick={() => setEditingMeta(true)}
            className="mt-3 text-ui-sm text-accent hover:text-accent-hover"
          >
            {t("super.tdEdit")}
          </button>
        )}
        <Link
          href={`/super/audit?tenantId=${tenant.id}`}
          className="mt-3 block text-ui-sm text-accent hover:text-accent-hover"
        >
          {t("super.tdAuditLink")}
        </Link>
      </Section>

      <Section
        title={t("super.tdTabUsers")}
        action={
          tenant.status === "active" && (
            <button
              type="button"
              onClick={() => setInviting(true)}
              className="text-ui-sm text-accent hover:text-accent-hover"
            >
              {t("super.tdInviteOwner")}
            </button>
          )
        }
      >
        {tenant.users.length === 0 ? (
          <p className="text-ui-sm text-ink-tertiary">{t("super.tdNoUsers")}</p>
        ) : (
          <ul className="divide-y divide-line-subtle">
            {tenant.users.map((u) => (
              <li key={u.id} className="py-2 flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="text-ui text-ink-primary truncate">
                    {u.name ?? u.email}
                  </div>
                  <div className="text-ui-xs text-ink-tertiary truncate">
                    {u.email}
                  </div>
                </div>
                <div className="flex flex-col items-end text-ui-xs">
                  <span className="font-mono uppercase tracking-wide text-ink-tertiary">
                    {u.role}
                  </span>
                  <span
                    className={
                      u.status === "active"
                        ? "text-semantic-success"
                        : u.status === "invited"
                        ? "text-semantic-warning"
                        : "text-ink-tertiary"
                    }
                  >
                    {u.status}
                  </span>
                </div>
                {u.status === "active" && (
                  <>
                    <ImpersonateButton
                      tenantId={tenant.id}
                      userId={u.id}
                      userLabel={u.name ?? u.email}
                      studioName={tenant.displayName ?? tenant.name}
                    />
                    <PasswordResetButton tenantId={tenant.id} userId={u.id} />
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <NotesSection tenantId={tenant.id} />

      <FeatureFlagsSection tenantId={tenant.id} />

      {inviting && (
        <InviteOwnerDialog
          tenantId={tenant.id}
          tenantName={tenant.name}
          onClose={() => setInviting(false)}
          onInvited={async () => {
            setInviting(false);
            await load();
          }}
        />
      )}

      {/* Hard-Delete-Dialog: Slug muss exakt eingetippt werden bevor
          der Button aktiv wird. Schutz gegen "ich hab nicht aufgepasst,
          versehentlich auf Löschen geklickt". */}
      {deleteDialog && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !deleteDialog.pending && setDeleteDialog(null)}
        >
          <div
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-medium text-ink-primary">
              {deleteDialog.mode === "purge"
                ? t("super.tdPurgeConfirmTitle")
                : t("super.tdDeleteConfirmTitle")}
            </h2>
            <div className="text-ui-sm text-ink-secondary mt-3 space-y-2">
              <p>
                {t("super.tdIrreversibleIntro")} <span className="font-medium">{t("super.tdIrreversible")}</span>{" "}
                entfernt:
              </p>
              <ul className="list-disc pl-5 space-y-0.5 text-ui-xs">
                <li>
                  Alle Galerien, Files und Renditions ({tenant.galleryCount}{" "}
                  Galerien)
                </li>
                <li>{t("super.tdIrreversibleUsers")}</li>
                <li>Alle S3-Objekte unter t/{tenant.id.slice(0, 8)}…/</li>
                <li>{t("super.tdIrreversibleBranding")}</li>
                <li>
                  {deleteDialog.mode === "purge"
                    ? t("super.tdIrreversibleBilling")
                    : "Billing-Subscription (lokal — Stripe-Customer bleibt)"}
                </li>
              </ul>
              <p className="pt-2">
                {deleteDialog.mode === "purge"
                  ? t("super.tdPurgeHint")
                  : t("super.tdDeleteHint")}
              </p>
            </div>
            <div className="mt-4">
              <label className="text-ui-xs text-ink-secondary block mb-1.5">
                Tippe den Tenant-Slug{" "}
                <span className="font-mono text-ink-primary">{tenant.slug}</span>{" "}
                ein, um zu bestätigen:
              </label>
              <input
                type="text"
                value={deleteDialog.typedSlug}
                onChange={(e) =>
                  setDeleteDialog({
                    ...deleteDialog,
                    typedSlug: e.target.value,
                    error: null,
                  })
                }
                disabled={deleteDialog.pending}
                placeholder={tenant.slug}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                className="w-full h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle focus:border-accent text-ui font-mono text-ink-primary placeholder:text-ink-tertiary focus:outline-none transition-colors duration-motion disabled:opacity-50"
              />
            </div>
            {deleteDialog.error && (
              <p className="text-ui-sm text-semantic-danger mt-3">
                {deleteDialog.error}
              </p>
            )}
            <div className="flex gap-2 justify-end mt-5">
              <ActionButton
                onClick={() => setDeleteDialog(null)}
                disabled={deleteDialog.pending}
                variant="ghost"
              >
                {t("common.cancel")}
              </ActionButton>
              <ActionButton
                onClick={
                  deleteDialog.mode === "purge"
                    ? performPurge
                    : performHardDelete
                }
                disabled={
                  deleteDialog.pending ||
                  deleteDialog.typedSlug !== tenant.slug
                }
                variant="danger"
              >
                {deleteDialog.pending
                  ? t("super.tdDeleting")
                  : deleteDialog.mode === "purge"
                  ? t("super.tdDeleteNow")
                  : t("super.tdDeleteFinal")}
              </ActionButton>
            </div>
          </div>
        </div>
      )}

      {/* Export-Confirm: bestaetigt den Aufruf. Bei archived Tenants
          weist der Text auf den Mail-Versand hin. */}
      {/* Schedule-Archive-Dialog. Datepicker + Erklärungstext. Default
          ist heute+30 Tage (im State-Init schon vorgefüllt). */}
      {scheduleDialog && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !schedulePending && setScheduleDialog(false)}
        >
          <div
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-medium text-ink-primary">
              {t("super.tdSchedulePreArchiveTitle")}
            </h2>
            <p className="text-ui-sm text-ink-secondary mt-3">
              {t("super.tdSchedulePreArchiveHint")}
            </p>
            <div className="mt-4">
              <label className="text-ui-xs text-ink-secondary block mb-1.5">
                {t("super.tdTargetDate")}
              </label>
              <input
                type="date"
                value={scheduleDate}
                onChange={(e) => setScheduleDate(e.target.value)}
                disabled={schedulePending}
                className="w-full h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle focus:border-accent text-ui text-ink-primary focus:outline-none transition-colors duration-motion disabled:opacity-50"
              />
            </div>
            {scheduleError && (
              <p className="text-ui-sm text-semantic-danger mt-3">
                {scheduleError}
              </p>
            )}
            <div className="flex gap-2 justify-end mt-5">
              <ActionButton
                onClick={() => setScheduleDialog(false)}
                disabled={schedulePending}
                variant="ghost"
              >
                {t("common.cancel")}
              </ActionButton>
              <ActionButton
                onClick={performSchedule}
                disabled={schedulePending || !scheduleDate}
                variant="warning"
              >
                {schedulePending ? "Plane…" : "Vorplanen + Mail senden"}
              </ActionButton>
            </div>
          </div>
        </div>
      )}

      {/* Schedule-Result: Bestätigung mit Mail-Status. */}
      {scheduleResult && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setScheduleResult(null)}
        >
          <div
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-medium text-ink-primary">
              {t("super.tdPreArchiveScheduled")}
            </h2>
            <p className="text-ui-sm text-ink-secondary mt-3">
              Initial-Benachrichtigung wurde an {scheduleResult.mailsSent} von{" "}
              {scheduleResult.ownersTotal} aktiven Owner verschickt. Eine
              Erinnerung folgt 7 Tage vor Stichtag.
            </p>
            <div className="flex gap-2 justify-end mt-5">
              <ActionButton
                onClick={() => setScheduleResult(null)}
                variant="ghost"
              >
                {t("common.close")}
              </ActionButton>
            </div>
          </div>
        </div>
      )}

      {exportConfirm && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !exportPending && setExportConfirm(false)}
        >
          <div
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-medium text-ink-primary">
              {t("super.tdExportTitle")}
            </h2>
            <p className="text-ui-sm text-ink-secondary mt-3">
              Für alle {tenant.galleryCount} Galerien dieses Tenants wird je
              ein ZIP mit Originaldateien + Metadaten erstellt.
            </p>
            {tenant.status === "archived" && (
              <p className="text-ui-sm text-ink-secondary mt-2">
                {t("super.tdExportArchivedHint")}
              </p>
            )}
            {exportError && (
              <p className="text-ui-sm text-semantic-danger mt-3">
                {exportError}
              </p>
            )}
            <div className="flex gap-2 justify-end mt-5">
              <ActionButton
                onClick={() => setExportConfirm(false)}
                disabled={exportPending}
                variant="ghost"
              >
                {t("common.cancel")}
              </ActionButton>
              <ActionButton
                onClick={triggerExport}
                disabled={exportPending}
                variant="success"
              >
                {exportPending
                  ? t("super.tdExportStarting")
                  : t("super.tdExportStart")}
              </ActionButton>
            </div>
          </div>
        </div>
      )}

      {/* Export-Result: nach erfolgreichem Trigger sieht der Admin
          eine Bestaetigung mit Detail-Link und ggf. Mail-Status. */}
      {exportResult && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setExportResult(null)}
        >
          <div
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-medium text-ink-primary">
              {t("super.tdExportStarted")}
            </h2>
            <p className="text-ui-sm text-ink-secondary mt-3">
              {exportResult.itemCount}{" "}
              {exportResult.itemCount === 1 ? "ZIP wird" : "ZIPs werden"} im
              Hintergrund erstellt.
            </p>
            {exportResult.tokenIssued && (
              <p className="text-ui-sm text-ink-secondary mt-2">
                {exportResult.mailsSent > 0 ? (
                  <>
                    Mail mit Download-Link wurde an {exportResult.mailsSent}{" "}
                    Owner verschickt.
                  </>
                ) : (
                  <>
                    {exportResult.ownersTotal > 0
                      ? t("super.tdExportMailFailed")
                      : t("super.tdExportNoOwners")}
                  </>
                )}
              </p>
            )}
            <div className="flex gap-2 justify-end mt-5">
              <ActionButton
                onClick={() => setExportResult(null)}
                variant="ghost"
              >
                {t("common.close")}
              </ActionButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// -----------------------------------------------------------------------------
function StatusBadge({
  status,
  readOnly = false,
}: {
  status: SuperTenantDetail["status"];
  readOnly?: boolean;
}) {
  const activeReadOnly = status === "active" && readOnly;
  const cls = activeReadOnly
    ? "bg-semantic-warning/20 text-semantic-warning border-semantic-warning/40"
    : status === "active"
    ? "bg-semantic-success/20 text-semantic-success border-semantic-success/40"
    : status === "suspended"
    ? "bg-semantic-warning/20 text-semantic-warning border-semantic-warning/40"
    : "bg-ink-tertiary/20 text-ink-tertiary border-ink-tertiary/40";
  const label = activeReadOnly
    ? "AKTIV · READ-ONLY"
    : status === "active"
    ? "AKTIV"
    : status === "suspended"
    ? "SUSPENDIERT"
    : "ARCHIVIERT";
  return (
    <span
      className={`inline-block text-ui-xs uppercase tracking-wide px-2 py-0.5 rounded border ${cls}`}
    >
      {label}
    </span>
  );
}

// -----------------------------------------------------------------------------
// Schedule-Archive-Banner: zwei Modi je nachdem ob der Stichtag schon
// erreicht ist oder noch in der Zukunft liegt.
function ScheduledArchiveBanner({
  scheduledAt,
  onCancel,
  onArchiveNow,
  busy,
}: {
  scheduledAt: string;
  onCancel: () => void;
  onArchiveNow: () => void;
  busy: boolean;
}) {
  const t = useT();
  const fmt = useFormat();
  const date = new Date(scheduledAt);
  const remainingMs = date.getTime() - Date.now();
  const reached = remainingMs <= 0;
  const daysLeft = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
  return (
    <div
      className={`rounded-md border px-4 py-3 mb-6 ${
        reached
          ? "border-semantic-danger/30 bg-semantic-danger/8"
          : "border-semantic-warning/30 bg-semantic-warning/8"
      }`}
    >
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="text-ui-sm text-ink-secondary min-w-0 flex-1">
          <span className="font-medium text-ink-primary">
            {reached
              ? t("super.tdDeadlineReached")
              : t("super.tdArchiveScheduledFor", {
                  date: date.toLocaleDateString(fmt.bcp47),
                  days: daysLeft,
                })}
          </span>
          <div className="text-ui-xs text-ink-tertiary mt-1">
            {reached ? (
              <>
                {t("super.tdPreArchiveOverdue")}
              </>
            ) : (
              <>
                {t("super.tdPreArchiveInfo")}
              </>
            )}
          </div>
        </div>
        <div className="flex gap-2 flex-shrink-0">
          {reached && (
            <button
              type="button"
              onClick={onArchiveNow}
              disabled={busy}
              className="h-8 px-3 rounded border text-ui-sm disabled:opacity-50 transition-colors duration-motion border-semantic-danger/40 text-semantic-danger hover:bg-semantic-danger/10"
            >
              {t("super.tdArchiveNow")}
            </button>
          )}
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="h-8 px-3 rounded border text-ui-sm disabled:opacity-50 transition-colors duration-motion border-line-subtle text-ink-secondary hover:bg-surface-sunken"
          >
            {t("super.tdWithdrawPlan")}
          </button>
        </div>
      </div>
    </div>
  );
}

function ActionButton({
  children,
  onClick,
  disabled,
  variant,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  variant: "success" | "warning" | "danger" | "ghost";
}) {
  const cls =
    variant === "success"
      ? "border-semantic-success/40 text-semantic-success hover:bg-semantic-success/10"
      : variant === "warning"
      ? "border-semantic-warning/40 text-semantic-warning hover:bg-semantic-warning/10"
      : variant === "ghost"
      ? "border-line-subtle text-ink-secondary hover:bg-surface-sunken"
      : "border-semantic-danger/40 text-semantic-danger hover:bg-semantic-danger/10";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`h-8 px-3 rounded border text-ui-sm disabled:opacity-50 transition-colors duration-motion ${cls}`}
    >
      {children}
    </button>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="mb-6 rounded-md border border-line-subtle bg-surface-raised p-4">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-ui-md font-medium text-ink-primary">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <dt className="text-ui-xs uppercase tracking-[0.12em] text-ink-tertiary self-center">
      {children}
    </dt>
  );
}

function EditMetaForm({
  tenant,
  onSaved,
  onCancel,
}: {
  tenant: SuperTenantDetail;
  onSaved: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const confirm = useConfirm();
  // Die Warnung beim Slug-Wechsel nennt die Subdomain. Frueher stand dort
  // fest "lumio-cloud.de" — auf einer selbst betriebenen Instanz falsch.
  const [domainBase, setDomainBase] = useState<string | null>(null);
  useEffect(() => {
    api
      .getTenantSettings()
      .then((r) => setDomainBase(r.deployment.domainBase ?? null))
      .catch(() => {});
  }, []);

  const errText = useErrorText();
  const t = useT();
  const [slug, setSlug] = useState(tenant.slug);
  const [name, setName] = useState(tenant.name);
  const [displayName, setDisplayName] = useState(tenant.displayName ?? "");
  const [customDomain, setCustomDomain] = useState(tenant.customDomain ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const slugChanged = slug !== tenant.slug;

  async function save() {
    // Slug-Wechsel: explizite Bestätigung. Wenn der Operator OK drückt,
    // wissen wir, dass er die Konsequenzen für Subdomains/URLs kennt.
    if (slugChanged) {
      const ok = (await confirm({ message: t("super.tdSlugChangeConfirm", { old: tenant.slug, new: slug }) +
          "\n\n" +
          // Domain aus der Instanz, nicht hartkodiert: auf einer
          // selbst betriebenen Instanz ist lumio-cloud.de einfach falsch.
          t("super.tdSlugChangeWarning", {
            slug,
            domain: domainBase ?? "…",
          }) +
          " " +
          t("super.tdSlugChangeBookmarks") +
          "\n\n" +
          t("super.tdSlugChangeShareLinks") }));
      if (!ok) return;
    }

    setBusy(true);
    setError(null);
    try {
      await api.superUpdateTenant(tenant.id, {
        slug: slug.trim().toLowerCase(),
        name: name.trim(),
        displayName: displayName.trim() || null,
        customDomain: customDomain.trim() || null,
      });
      await onSaved();
    } catch (err) {
      // slug_taken, domain_taken, domain_reserved, invalid_custom_domain:
      // translated via apiError.* in useErrorText.
      setError(errText(err, t("common.error")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <label className="block">
        <span className="text-ui-sm text-ink-secondary">{t("super.tdSlug")}</span>
        <input
          type="text"
          value={slug}
          onChange={(e) =>
            setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))
          }
          minLength={2}
          maxLength={40}
          className="mt-1 w-full h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle text-ui text-ink-primary font-mono focus:border-accent focus:outline-none"
        />
        <span className="block mt-1 text-ui-xs text-ink-tertiary">
          Wird zur Subdomain. Kleinbuchstaben, Ziffern, Bindestriche.
          {slugChanged && (
            <span className="block mt-0.5 text-semantic-warning">
              {t("super.tdSlugWarning")}
            </span>
          )}
        </span>
      </label>
      <label className="block">
        <span className="text-ui-sm text-ink-secondary">{t("super.tdNameInternal")}</span>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="mt-1 w-full h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle text-ui text-ink-primary focus:border-accent focus:outline-none"
        />
      </label>
      <label className="block">
        <span className="text-ui-sm text-ink-secondary">
          {t("super.tdPublicDisplayName")}
        </span>
        <input
          type="text"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          maxLength={120}
          placeholder={`Leer = ${name || tenant.name}`}
          className="mt-1 w-full h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle text-ui text-ink-primary focus:border-accent focus:outline-none"
        />
        <span className="block mt-1 text-ui-xs text-ink-tertiary">
          {t("super.tdPublicDisplayHint")}
        </span>
      </label>
      <label className="block">
        <span className="text-ui-sm text-ink-secondary">{t("super.tdCustomDomain")}</span>
        <input
          type="text"
          value={customDomain}
          onChange={(e) => setCustomDomain(e.target.value.toLowerCase())}
          className="mt-1 w-full h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle text-ui text-ink-primary font-mono focus:border-accent focus:outline-none"
        />
      </label>
      {error && <div className="text-ui-sm text-semantic-danger">{error}</div>}
      <div className="flex gap-2 justify-end">
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="h-8 px-3 rounded border border-line-strong text-ui-sm text-ink-secondary"
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          onClick={save}
          disabled={busy || !name.trim() || slug.length < 2}
          className="h-8 px-3 rounded bg-accent text-accent-contrast text-ui-sm disabled:opacity-50"
        >
          {busy ? "Speichert…" : "Speichern"}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Billing-Block
// ---------------------------------------------------------------------------
// Stripe-Subscription-Uebersicht im Tenant-Detail. Ziel: typische
// Support-Fragen ohne Tab-Wechsel zu Stripe beantworten koennen.
//
// Gezeigt:
//  - Plan + monatlicher/jaehrlicher Preis
//  - Status (mit Farbcoding bei past_due/unpaid)
//  - Trial-Ende, sofern noch im Trial
//  - Aktuelle Periode + cancelAtPeriodEnd-Hinweis
//  - Storage-Auslastung mit Progress-Bar gegen Plan-Limit
//  - Galerie-Zaehlung
//  - Read-Only-Flag falls eskaliert
//  - Deep-Links zum Stripe-Dashboard (Customer + Subscription)
function BillingBlock({
  subscription,
  tenantId,
  onChanged,
}: {
  subscription: SuperTenantSubscription;
  tenantId: string;
  onChanged: () => void;
}) {
  const notify = useNotify();
  const confirm = useConfirm();
  const errText = useErrorText();
  const t = useT();
  const fmt = useFormat();
  const plan = subscription.plan;
  const [extendOpen, setExtendOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [marketingEnabled, setMarketingEnabled] = useState(
    subscription.marketingEmailsEnabled
  );
  const [marketingSaving, setMarketingSaving] = useState(false);
  // Stripe-verwaltete Abos werden nicht manuell angefasst (Server blockt).
  const stripeManaged = Boolean(subscription.stripeSubscriptionId);

  async function toggleMarketingEmails() {
    setMarketingSaving(true);
    try {
      const r = await api.superSetTenantMarketingEmails(tenantId, !marketingEnabled);
      setMarketingEnabled(r.enabled);
    } catch {
      // ignore — state bleibt
    } finally {
      setMarketingSaving(false);
    }
  }

  async function removeSubscription() {
    if (
      !(await confirm({ message: t("super.tdRemoveSubscriptionConfirm") }))
    )
      return;
    setRemoving(true);
    try {
      await api.superDeleteSubscription(tenantId);
      onChanged();
    } catch (err) {
      notify(errText(err, t("super.tdRemoveFailed")));
    } finally {
      setRemoving(false);
    }
  }

  const price = (() => {
    if (subscription.billingInterval === "yearly" && plan.priceYearlyCents !== null) {
      return formatPrice(fmt, plan.priceYearlyCents, plan.currency) + " / Jahr";
    }
    if (plan.priceMonthlyCents !== null) {
      return formatPrice(fmt, plan.priceMonthlyCents, plan.currency) + " / Monat";
    }
    return null;
  })();

  const storageGib = subscription.storageBytesUsed / (1024 ** 3);
  const totalStorageGib =
    plan.storageGib !== null
      ? plan.storageGib + subscription.storageAddonGib
      : null;
  const storagePct =
    totalStorageGib && totalStorageGib > 0
      ? Math.min(100, (storageGib / totalStorageGib) * 100)
      : null;

  // Stripe-Dashboard-Links. Wir koennen nicht zwischen Live/Test
  // unterscheiden ohne extra Config, also default auf Live — der
  // Super-Admin sieht im Stripe-Dashboard selbst ob er im richtigen
  // Mode ist. Acceptance-Test reicht.
  const stripeCustomerUrl = subscription.stripeCustomerId
    ? `https://dashboard.stripe.com/customers/${subscription.stripeCustomerId}`
    : null;
  const stripeSubUrl = subscription.stripeSubscriptionId
    ? `https://dashboard.stripe.com/subscriptions/${subscription.stripeSubscriptionId}`
    : null;

  return (
    <div className="space-y-4">
      {/* Status-Warnungen prominent oben */}
      {(subscription.status === "past_due" ||
        subscription.status === "unpaid" ||
        subscription.status === "incomplete" ||
        subscription.status === "incomplete_expired") && (
        <div className="rounded-md border border-semantic-danger/30 bg-semantic-danger/8 px-3 py-2 text-ui-sm">
          <span className="font-medium text-semantic-danger">
            Zahlungsproblem: {subscription.status}
          </span>
        </div>
      )}

      {/* Read-Only-Hinweis für JEDEN gesperrten Account (canceled,
          past_due, unpaid, Trial abgelaufen). Vorher steckte er im
          Zahlungsproblem-Banner und war damit an past_due/unpaid/
          incomplete gekoppelt — ein gekündigtes, read-only gesetztes
          Abo (status=canceled) blieb dadurch im Super-Admin unsichtbar. */}
      {subscription.readOnlySince && (
        <div className="rounded-md border border-semantic-warning/30 bg-semantic-warning/8 px-3 py-2 text-ui-sm">
          <span className="font-medium text-semantic-warning">{t("super.tdReadOnly")}</span>
          <span className="text-ink-tertiary">
            {" "}
            · seit{" "}
            {new Date(subscription.readOnlySince).toLocaleDateString(fmt.bcp47)}
          </span>
        </div>
      )}

      {subscription.cancelAtPeriodEnd && subscription.currentPeriodEnd && (
        <div className="rounded-md border border-semantic-warning/30 bg-semantic-warning/8 px-3 py-2 text-ui-sm">
          <span className="font-medium">{t("super.tdCancelledOn")} </span>
          {new Date(subscription.currentPeriodEnd).toLocaleDateString(fmt.bcp47)}{" "}
          — danach automatisch beendet.
        </div>
      )}

      <dl className="text-ui-sm grid grid-cols-[140px_1fr] gap-y-1.5">
        <Label>Plan</Label>
        <span>
          {plan.name} <span className="text-ink-tertiary">({plan.slug})</span>
          {subscription.comped && (
            <span className="ml-2 inline-block rounded px-1.5 py-0.5 text-ui-xs bg-semantic-success/15 text-semantic-success font-medium">
              {t("super.tdFreeComped")}
            </span>
          )}
        </span>

        <Label>{t("super.tdPrice")}</Label>
        <span>{price ?? <span className="text-ink-tertiary">—</span>}</span>

        <Label>Status</Label>
        <span>
          <SubscriptionStatusBadge status={subscription.status} />
        </span>

        <Label>{t("super.tdBilling")}</Label>
        <span>
          {subscription.billingInterval === "yearly"
            ? t("super.tdYearly")
            : t("super.tdMonthly")}
        </span>

        {subscription.status === "trialing" && subscription.trialEndsAt && (
          <>
            <Label>{t("super.tdTrialEnd")}</Label>
            <span className="flex items-center gap-3 flex-wrap">
              <span>
                {new Date(subscription.trialEndsAt).toLocaleDateString(
                  fmt.bcp47,
                  {
                    day: "2-digit",
                    month: "long",
                    year: "numeric",
                  }
                )}{" "}
                <span className="text-ink-tertiary">
                  ({daysUntil(subscription.trialEndsAt)})
                </span>
              </span>
              <button
                type="button"
                onClick={() => setExtendOpen(true)}
                className="text-ui-xs text-accent hover:underline"
              >
                {t("super.tdExtend")}
              </button>
            </span>
          </>
        )}

        {subscription.currentPeriodStart && subscription.currentPeriodEnd && (
          <>
            <Label>{t("super.tdCurrentPeriod")}</Label>
            <span>
              {new Date(
                subscription.currentPeriodStart
              ).toLocaleDateString(fmt.bcp47)}
              {" – "}
              {new Date(
                subscription.currentPeriodEnd
              ).toLocaleDateString(fmt.bcp47)}
            </span>
          </>
        )}

        <Label>{t("super.tdStorage")}</Label>
        <span>
          {storageGib.toFixed(2)} GiB
          {totalStorageGib !== null && ` von ${totalStorageGib} GiB`}
          {subscription.storageAddonGib > 0 &&
            ` (${plan.storageGib} Plan + ${subscription.storageAddonGib} Add-On)`}
          {storagePct !== null && (
            <div className="h-1.5 bg-surface-sunken rounded mt-1 overflow-hidden">
              <div
                className={
                  "h-full " +
                  (storagePct >= 95
                    ? "bg-semantic-danger"
                    : storagePct >= 80
                      ? "bg-semantic-warning"
                      : "bg-accent")
                }
                style={{ width: `${storagePct}%` }}
              />
            </div>
          )}
        </span>

        <Label>{t("super.tdGalleries")}</Label>
        <span>
          {subscription.galleriesCount}
          {plan.galleriesMax !== null && ` von ${plan.galleriesMax}`}
        </span>
      </dl>

      <div className="pt-3 border-t border-line-subtle flex items-start justify-between gap-4 text-ui-sm">
        <div>
          <span className="font-medium text-ink-primary">{t("super.tdMarketingMails")}</span>
          <p className="text-ink-tertiary mt-0.5 text-ui-xs">
            {t("super.tdMarketingMailsHint")}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={marketingEnabled}
          disabled={marketingSaving}
          onClick={() => void toggleMarketingEmails()}
          className={
            "relative inline-flex shrink-0 mt-0.5 h-6 w-11 items-center rounded-full px-0.5 transition-colors disabled:opacity-50 " +
            (marketingEnabled ? "bg-accent" : "bg-line-strong")
          }
        >
          <span
            className={
              "inline-block h-5 w-5 transform rounded-full bg-white shadow-sm transition-transform " +
              (marketingEnabled ? "translate-x-5" : "translate-x-0")
            }
          />
        </button>
      </div>

      {(stripeCustomerUrl || stripeSubUrl) && (
        <div className="pt-3 border-t border-line-subtle flex gap-3 text-ui-sm">
          {stripeCustomerUrl && (
            <a
              href={stripeCustomerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent hover:text-accent-hover"
            >
              {t("super.tdStripeCustomer")}
            </a>
          )}
          {stripeSubUrl && (
            <a
              href={stripeSubUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent hover:text-accent-hover"
            >
              {t("super.tdStripeSubscription")}
            </a>
          )}
        </div>
      )}

      <div className="pt-3 border-t border-line-subtle flex items-center gap-3 text-ui-sm">
        {stripeManaged ? (
          <span className="text-ink-tertiary">
            {t("super.tdManagedByStripe")}
          </span>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setAssignOpen(true)}
              className="text-sm px-3 py-1.5 rounded-md border border-line-subtle hover:bg-surface-sunken"
            >
              {t("super.tdAssignOrChangePlan")}
            </button>
            <button
              type="button"
              onClick={removeSubscription}
              disabled={removing}
              className="text-sm px-3 py-1.5 rounded-md border border-semantic-danger/40 text-semantic-danger hover:bg-semantic-danger/8 disabled:opacity-50"
            >
              {removing ? "Entfernt…" : "Abo entfernen"}
            </button>
          </>
        )}
      </div>

      {extendOpen && (
        <ExtendTrialDialog
          tenantId={tenantId}
          currentTrialEnd={subscription.trialEndsAt}
          onClose={() => setExtendOpen(false)}
          onExtended={() => {
            setExtendOpen(false);
            onChanged();
          }}
        />
      )}

      {assignOpen && (
        <AssignPlanDialog
          tenantId={tenantId}
          currentPlanSlug={plan.slug}
          currentInterval={subscription.billingInterval}
          currentStorageAddonGib={subscription.storageAddonGib}
          onClose={() => setAssignOpen(false)}
          onAssigned={() => {
            setAssignOpen(false);
            onChanged();
          }}
        />
      )}
    </div>
  );
}

// Tenant ohne Subscription (z.B. vom Super-Admin angelegt ohne Plan).
// Läuft auf Trial-Limits; hier kann manuell ein Plan zugewiesen werden.
function NoSubscriptionBlock({
  tenantId,
  onChanged,
}: {
  tenantId: string;
  onChanged: () => void;
}) {
  const t = useT();
  const [assignOpen, setAssignOpen] = useState(false);
  return (
    <div className="space-y-3">
      <div className="text-ui-sm text-ink-secondary">
        {t("super.tdNoSubscription")}
      </div>
      <button
        type="button"
        onClick={() => setAssignOpen(true)}
        className="text-sm px-3 py-1.5 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover"
      >
        {t("super.tdAssignPlan")}
      </button>
      {assignOpen && (
        <AssignPlanDialog
          tenantId={tenantId}
          currentPlanSlug={null}
          currentInterval="monthly"
          currentStorageAddonGib={0}
          onClose={() => setAssignOpen(false)}
          onAssigned={() => {
            setAssignOpen(false);
            onChanged();
          }}
        />
      )}
    </div>
  );
}

const ASSIGNABLE_PLANS: { slug: "start" | "solo" | "studio" | "pro"; label: string }[] = [
  { slug: "start", label: "Start" },
  { slug: "solo", label: "Solo" },
  { slug: "studio", label: "Studio" },
  { slug: "pro", label: "Pro" },
];

// Manuelle Plan-Zuweisung / -Wechsel. Immer als Gratis-Abo (comped) ohne
// Stripe — zahlende Kunden gehen den Stripe-Self-Service.
function AssignPlanDialog({
  tenantId,
  currentPlanSlug,
  currentInterval,
  currentStorageAddonGib,
  onClose,
  onAssigned,
}: {
  tenantId: string;
  currentPlanSlug: string | null;
  currentInterval: string;
  currentStorageAddonGib: number;
  onClose: () => void;
  onAssigned: () => void;
}) {
  const errText = useErrorText();
  const t = useT();
  const initialPlan = ASSIGNABLE_PLANS.some((p) => p.slug === currentPlanSlug)
    ? (currentPlanSlug as "start" | "solo" | "studio" | "pro")
    : "pro";
  const [plan, setPlan] = useState<"start" | "solo" | "studio" | "pro">(
    initialPlan
  );
  const [billInterval, setBillInterval] = useState<"monthly" | "yearly">(
    currentInterval === "yearly" ? "yearly" : "monthly"
  );
  const [storageAddonGib, setStorageAddonGib] = useState(
    currentStorageAddonGib
  );
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.superAssignSubscription(tenantId, {
        plan,
        interval: billInterval,
        storageAddonGib,
        reason: reason.trim() || undefined,
      });
      onAssigned();
    } catch (err) {
      setError(errText(err, "Fehler"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[100]"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={submit}
        className="w-full max-w-md bg-surface-raised border border-line-subtle shadow-2xl rounded-lg p-6 space-y-4"
      >
        <h2 className="text-lg font-semibold">{t("super.tdAssignPlan")}</h2>

        <div>
          <label htmlFor="assign-plan" className="text-sm font-medium block mb-1">
            Plan
          </label>
          <select
            id="assign-plan"
            value={plan}
            onChange={(e) =>
              setPlan(e.target.value as "start" | "solo" | "studio" | "pro")
            }
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm bg-surface-raised"
          >
            {ASSIGNABLE_PLANS.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.label} ({p.slug})
              </option>
            ))}
          </select>
        </div>

        <div className="rounded-md border border-line-subtle bg-surface-sunken px-3 py-2 text-ui-xs text-ink-secondary">
          {t("super.tdAssignedAs")}{" "}
          <strong>{t("super.tdFreeSubscription")}</strong>
          {t("super.tdFreeSubscriptionHint")}
        </div>

        <div>
          <label htmlFor="assign-interval" className="text-sm font-medium block mb-1">
            Abrechnungsintervall{" "}
            <span className="text-ink-tertiary">{t("super.tdCosmeticOnly")}</span>
          </label>
          <select
            id="assign-interval"
            value={billInterval}
            onChange={(e) =>
              setBillInterval(e.target.value as "monthly" | "yearly")
            }
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm bg-surface-raised"
          >
            <option value="monthly">{t("super.tdMonthly")}</option>
            <option value="yearly">{t("super.tdYearly")}</option>
          </select>
        </div>

        <div>
          <label htmlFor="assign-storage" className="text-sm font-medium block mb-1">
            Zusatz-Speicher{" "}
            <span className="text-ink-tertiary">{t("super.tdGibOptional")}</span>
          </label>
          <input
            id="assign-storage"
            type="number"
            min={0}
            max={100000}
            value={storageAddonGib}
            onChange={(e) =>
              setStorageAddonGib(Math.max(0, Number(e.target.value) || 0))
            }
            className="w-32 rounded-md border border-line-subtle px-3 py-2 text-sm"
          />
        </div>

        <div>
          <label htmlFor="assign-reason" className="text-sm font-medium block mb-1">
            {t("super.tdReason")} <span className="text-ink-tertiary">{t("super.tdOptionalInternal")}</span>
          </label>
          <input
            id="assign-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            placeholder={t("super.tdReasonPlaceholder")}
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
          />
        </div>

        {error && <div className="text-sm text-semantic-danger">{error}</div>}

        <div className="flex justify-end gap-2 pt-2 border-t border-line-subtle">
          <button
            type="button"
            onClick={onClose}
            className="text-sm px-3 py-2 rounded-md border border-line-subtle hover:bg-surface-sunken"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="text-sm px-3 py-2 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50"
          >
            {submitting ? "Speichert…" : "Zuweisen"}
          </button>
        </div>
      </form>
    </div>
  );
}

function ExtendTrialDialog({
  tenantId,
  currentTrialEnd,
  onClose,
  onExtended,
}: {
  tenantId: string;
  currentTrialEnd: string | null;
  onClose: () => void;
  onExtended: () => void;
}) {
  const errText = useErrorText();
  const t = useT();
  const fmt = useFormat();
  const [days, setDays] = useState(7);
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const projectedEnd =
    currentTrialEnd && days > 0
      ? new Date(
          new Date(currentTrialEnd).getTime() + days * 24 * 60 * 60 * 1000
        )
      : null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.superExtendTrial(
        tenantId,
        days,
        reason.trim() || undefined
      );
      onExtended();
    } catch (err) {
      setError(errText(err, "Fehler"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[100]"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={submit}
        className="w-full max-w-md bg-surface-raised border border-line-subtle shadow-2xl rounded-lg p-6 space-y-4"
      >
        <h2 className="text-lg font-semibold">{t("super.tdExtendTrial")}</h2>

        <div>
          <label className="text-sm font-medium block mb-2">{t("super.tdExtendByDays")}</label>
          <div className="flex flex-wrap gap-1.5">
            {[1, 7, 14, 30].map((opt) => (
              <button
                key={opt}
                type="button"
                onClick={() => setDays(opt)}
                className={
                  days === opt
                    ? "px-3 py-1.5 text-sm rounded border border-accent bg-accent/10 text-accent font-medium"
                    : "px-3 py-1.5 text-sm rounded border border-line-subtle hover:bg-surface-sunken"
                }
              >
                {opt}
              </button>
            ))}
            <input
              type="number"
              min={1}
              max={90}
              value={days}
              onChange={(e) =>
                setDays(Math.max(1, Math.min(90, Number(e.target.value) || 1)))
              }
              className="w-20 px-2 py-1.5 text-sm rounded border border-line-subtle"
            />
          </div>
        </div>

        {projectedEnd && (
          <div className="text-sm text-ink-secondary">
            Neues Trial-Ende:{" "}
            <strong>
              {projectedEnd.toLocaleDateString(fmt.bcp47, {
                day: "2-digit",
                month: "long",
                year: "numeric",
              })}
            </strong>
          </div>
        )}

        <div>
          <label htmlFor="extend-reason" className="text-sm font-medium block mb-1">
            {t("super.tdReason")} <span className="text-ink-tertiary">{t("super.tdOptionalInternal")}</span>
          </label>
          <input
            id="extend-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            placeholder={t("super.tdExtendReasonPlaceholder")}
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
          />
        </div>

        {error && (
          <div className="text-sm text-semantic-danger">{error}</div>
        )}

        <div className="flex justify-end gap-2 pt-2 border-t border-line-subtle">
          <button
            type="button"
            onClick={onClose}
            className="text-sm px-3 py-2 rounded-md border border-line-subtle hover:bg-surface-sunken"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="text-sm px-3 py-2 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50"
          >
            {submitting
              ? t("super.tdExtending")
              : t("super.tdExtendByDaysAction", { days })}
          </button>
        </div>
      </form>
    </div>
  );
}

function SubscriptionStatusBadge({ status }: { status: string }) {
  const tone = (() => {
    switch (status) {
      case "active":
        return "bg-semantic-success/15 text-semantic-success";
      case "trialing":
        return "bg-accent/15 text-accent";
      case "past_due":
      case "unpaid":
      case "incomplete":
      case "incomplete_expired":
        return "bg-semantic-danger/15 text-semantic-danger";
      case "canceled":
        return "bg-surface-sunken text-ink-tertiary";
      default:
        return "bg-surface-sunken text-ink-secondary";
    }
  })();
  return (
    <span
      className={`inline-block px-2 py-0.5 rounded text-ui-xs font-medium ${tone}`}
    >
      {status}
    </span>
  );
}

function formatPrice(fmt: Formatters, cents: number, currency: string): string {
  return fmt.currencyFromMinor(cents, currency);
}

function daysUntil(iso: string): string {
  const days = calendarDaysUntil(iso);
  if (days === null) return "abgelaufen";
  if (days === 0) return "heute";
  if (days === 1) return "morgen";
  return `in ${days} Tagen`;
}

// ---------------------------------------------------------------------------
// Notes-Section
// ---------------------------------------------------------------------------
// Interne Stichpunkte des Super-Admin pro Tenant. NIEMALS im Studio
// sichtbar. Append-only Timeline plus Delete-per-Entry. Bewusst keine
// Edits — eine Note ist ein Zeitpunkts-Snapshot ("hat heute angerufen").
// Wenn der User nachjustieren will, schreibt er eine neue Note.
function NotesSection({ tenantId }: { tenantId: string }) {
  const errText = useErrorText();
  const t = useT();
  const fmt = useFormat();
  type Note = Awaited<
    ReturnType<typeof api.superListTenantNotes>
  >["notes"][number];

  const [notes, setNotes] = useState<Note[] | null>(null);
  const [body, setBody] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(
    null
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .superListTenantNotes(tenantId)
      .then((r) => setNotes(r.notes))
      .catch(() => setNotes([]));
  }, [tenantId]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!body.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.superCreateTenantNote(tenantId, body.trim());
      setNotes((curr) => [res.note, ...(curr ?? [])]);
      setBody("");
    } catch (err) {
      setError(errText(err, "Fehler"));
    } finally {
      setSubmitting(false);
    }
  }

  async function deleteNote(noteId: string) {
    if (confirmingDeleteId !== noteId) {
      setConfirmingDeleteId(noteId);
      setTimeout(
        () =>
          setConfirmingDeleteId((curr) => (curr === noteId ? null : curr)),
        4000
      );
      return;
    }
    setConfirmingDeleteId(null);
    try {
      await api.superDeleteTenantNote(tenantId, noteId);
      setNotes((curr) => (curr ?? []).filter((n) => n.id !== noteId));
    } catch (err) {
      setError(
        errText(err, t("super.tdDeleteErrorShort"))
      );
    }
  }

  return (
    <Section title={t("super.tdNotesTitle")}>
      <form onSubmit={submit} className="mb-4">
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={2}
          maxLength={2000}
          placeholder={t("super.tdNotesPlaceholder")}
          className="w-full rounded-md border border-line-subtle px-3 py-2 text-ui-sm bg-surface-base"
        />
        <div className="flex items-center justify-between mt-2">
          <span className="text-ui-xs text-ink-tertiary">
            {t("super.tdNotesHint")}
          </span>
          <button
            type="submit"
            disabled={!body.trim() || submitting}
            className="h-8 px-3 rounded bg-accent text-accent-contrast text-ui-sm disabled:opacity-50"
          >
            {submitting ? t("super.tdSaving") : t("super.tdAddNote")}
          </button>
        </div>
        {error && (
          <div className="mt-2 text-ui-xs text-semantic-danger">{error}</div>
        )}
      </form>

      {notes === null ? (
        <div className="text-ui-sm text-ink-tertiary">{t("common.loading")}</div>
      ) : notes.length === 0 ? (
        <div className="text-ui-sm text-ink-tertiary italic">
          {t("super.tdNotesEmpty")}
        </div>
      ) : (
        <ul className="space-y-2">
          {notes.map((n) => (
            <li
              key={n.id}
              className="rounded-md border border-line-subtle bg-surface-base px-3 py-2"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="text-ui-sm whitespace-pre-wrap min-w-0">
                  {n.body}
                </div>
                <button
                  onClick={() => deleteNote(n.id)}
                  className={
                    confirmingDeleteId === n.id
                      ? "text-ui-xs text-semantic-danger font-medium shrink-0"
                      : "text-ui-xs text-ink-tertiary hover:text-semantic-danger shrink-0"
                  }
                >
                  {confirmingDeleteId === n.id
                    ? t("super.tdSure")
                    : t("super.tdDeleteNote")}
                </button>
              </div>
              <div className="text-ui-xs text-ink-tertiary mt-1">
                {n.authorName ?? n.authorEmail} ·{" "}
                {new Date(n.createdAt).toLocaleString(fmt.bcp47, {
                  day: "2-digit",
                  month: "short",
                  year: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Password-Reset-Button (pro User in der User-Liste)
// ---------------------------------------------------------------------------
// Zwei-Klick-Confirm. Nach erfolgreichem Trigger wird der Reset-Link
// kurz angezeigt mit Copy-Button, damit der Support ihn notfalls am
// Telefon durchgeben kann.
function PasswordResetButton({
  tenantId,
  userId,
}: {
  tenantId: string;
  userId: string;
}) {
  const errText = useErrorText();
  const t = useT();
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "confirming" }
    | { kind: "submitting" }
    | { kind: "done"; resetUrl: string; mailSent: boolean }
    | { kind: "error"; message: string }
  >({ kind: "idle" });
  const [copied, setCopied] = useState(false);

  async function onClick() {
    if (state.kind === "idle") {
      setState({ kind: "confirming" });
      setTimeout(() => {
        setState((curr) =>
          curr.kind === "confirming" ? { kind: "idle" } : curr
        );
      }, 4000);
      return;
    }
    if (state.kind !== "confirming") return;

    setState({ kind: "submitting" });
    try {
      const res = await api.superTriggerPasswordReset(tenantId, userId);
      setState({ kind: "done", resetUrl: res.resetUrl, mailSent: res.mailSent });
    } catch (err) {
      setState({
        kind: "error",
        message: errText(err, "Fehler"),
      });
    }
  }

  async function copy() {
    if (state.kind !== "done") return;
    try {
      await navigator.clipboard.writeText(state.resetUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Wenn clipboard fehlschlaegt: User sieht den Link ohnehin und
      // kann ihn manuell markieren+kopieren.
    }
  }

  if (state.kind === "done") {
    return (
      <div className="flex flex-col items-end gap-1 max-w-[260px]">
        <div
          className={`text-ui-xs ${state.mailSent ? "text-semantic-success" : "text-semantic-danger text-right"}`}
        >
          {state.mailSent ? t("super.tdResetMailSent") : t("super.invMailFailed")}
        </div>
        <div className="text-ui-xs text-ink-tertiary truncate w-full text-right font-mono">
          {state.resetUrl}
        </div>
        <button
          type="button"
          onClick={copy}
          className="text-ui-xs text-accent hover:underline"
        >
          {copied ? "Kopiert ✓" : "Link kopieren"}
        </button>
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <div className="text-ui-xs text-semantic-danger max-w-[200px] text-right">
        {state.message}
        <button
          type="button"
          onClick={() => setState({ kind: "idle" })}
          className="block ml-auto text-ui-xs text-ink-tertiary hover:underline mt-0.5"
        >
          {t("super.tdRetry")}
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={state.kind === "submitting"}
      className={
        state.kind === "confirming"
          ? "text-ui-xs px-2 py-1 rounded border border-semantic-warning text-semantic-warning font-medium whitespace-nowrap"
          : "text-ui-xs px-2 py-1 rounded border border-line-subtle hover:bg-surface-sunken whitespace-nowrap"
      }
    >
      {state.kind === "submitting"
        ? "Sendet…"
        : state.kind === "confirming"
          ? "Sicher? Nochmal klicken"
          : "Passwort-Reset"}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Impersonate-Button
// ---------------------------------------------------------------------------
// Vor dem eigentlichen Impersonate ein kleines Modal mit Pflicht-
// Grundeingabe (datenschutz-relevant). Nach Bestaetigung: Backend-Call
// setzt den Lumio-Session-Cookie, dann navigieren wir in einem neuen
// Tab zum Studio des Tenants. Neuer Tab damit der Super-Admin-Bereich
// nicht 'verschwindet'.
function ImpersonateButton({
  tenantId,
  userId,
  userLabel,
  studioName,
}: {
  tenantId: string;
  userId: string;
  userLabel: string;
  studioName: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-ui-xs px-2 py-1 rounded border border-line-subtle hover:bg-surface-sunken whitespace-nowrap"
      >
        {t("super.tdImpersonate")}
      </button>
      {open && (
        <ImpersonateDialog
          tenantId={tenantId}
          userId={userId}
          userLabel={userLabel}
          studioName={studioName}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ImpersonateDialog({
  tenantId,
  userId,
  userLabel,
  studioName,
  onClose,
}: {
  tenantId: string;
  userId: string;
  userLabel: string;
  studioName: string;
  onClose: () => void;
}) {
  const errText = useErrorText();
  const t = useT();
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (reason.trim().length < 3) {
      setError(t("super.tdReasonRequired"));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.superImpersonate(tenantId, userId, reason.trim());
      // Backend liefert die fertige Tenant-Subdomain-URL inkl.
      // Intent-Token. Wir oeffnen sie in einem neuen Tab. Auf der
      // Tenant-Subdomain setzt /auth/impersonate-complete den Session-
      // Cookie und redirected zu /.
      window.open(res.redirectUrl, "_blank", "noopener");
      onClose();
    } catch (err) {
      setError(errText(err, "Fehler"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[100]"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={submit}
        className="w-full max-w-md bg-surface-raised border border-line-subtle shadow-2xl rounded-lg p-6 space-y-4"
      >
        <div>
          <h2 className="text-lg font-semibold">{t("super.tdImpersonateActivate")}</h2>
          <p className="text-ui-sm text-ink-secondary mt-1">
            {t("super.tdImpersonateAs", {
              user: userLabel,
              studio: studioName,
            })}
          </p>
        </div>

        <div className="rounded-md border border-semantic-warning/30 bg-semantic-warning/8 p-3 text-ui-sm">
          <strong className="block mb-1">{t("super.tdGdprNotice")}</strong>
          {t("super.tdGdprHint")}
        </div>

        <div>
          <label htmlFor="imp-reason" className="text-sm font-medium block mb-1">
            {t("super.tdReason")} <span className="text-semantic-danger">*</span>
          </label>
          <input
            id="imp-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            required
            minLength={3}
            maxLength={500}
            autoFocus
            placeholder={t("super.tdNotesPlaceholderAlt")}
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
          />
        </div>

        {error && <div className="text-sm text-semantic-danger">{error}</div>}

        <div className="flex justify-end gap-2 pt-2 border-t border-line-subtle">
          <button
            type="button"
            onClick={onClose}
            className="text-sm px-3 py-2 rounded-md border border-line-subtle hover:bg-surface-sunken"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={submitting || reason.trim().length < 3}
            className="text-sm px-3 py-2 rounded-md bg-semantic-warning text-white hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? "Wird gestartet…" : "Im neuen Tab impersonen"}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Feature-Flags-Section
// ---------------------------------------------------------------------------
// Liste aller registrierten Flags mit Toggle pro Tenant. Effective-Wert
// = Override (falls vorhanden) ODER Default. Toggle setzt Override.
// Wenn Toggle wieder auf Default zurueck-gestellt wird, loescht das
// Backend den Override automatisch (Sauberkeit).
function FeatureFlagsSection({ tenantId }: { tenantId: string }) {
  const errText = useErrorText();
  const t = useT();
  type Flag = Awaited<
    ReturnType<typeof api.superGetTenantFeatureFlags>
  >["flags"][number];

  const [flags, setFlags] = useState<Flag[] | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    try {
      const r = await api.superGetTenantFeatureFlags(tenantId);
      setFlags(r.flags);
    } catch (err) {
      setError(errText(err, "Fehler"));
    }
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  async function toggle(flag: Flag) {
    setBusyKey(flag.key);
    setError(null);
    try {
      await api.superSetTenantFeatureFlag(
        tenantId,
        flag.key,
        !flag.effectiveValue
      );
      await load();
    } catch (err) {
      setError(errText(err, "Fehler"));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <Section title={t("super.tdFlagsTitle")}>
      {error && (
        <div className="text-sm text-semantic-danger mb-3">{error}</div>
      )}
      {!flags ? (
        <div className="text-sm text-ink-tertiary">{t("common.loading")}</div>
      ) : (
        <div className="space-y-2">
          {flags.map((f) => (
            <FlagRow
              key={f.key}
              flag={f}
              busy={busyKey === f.key}
              onToggle={() => toggle(f)}
            />
          ))}
          <p className="text-xs text-ink-tertiary pt-2 border-t border-line-subtle">
            {t("super.tdFlagDefaultHint")}
          </p>
        </div>
      )}
    </Section>
  );
}

function FlagRow({
  flag,
  busy,
  onToggle,
}: {
  flag: {
    key: string;
    name: string;
    description: string;
    defaultValue: boolean;
    badge?: "beta" | "experimental" | "deprecated";
    effectiveValue: boolean;
    hasOverride: boolean;
    overrideSetBy: string | null;
    overrideSetAt: string | null;
  };
  busy: boolean;
  onToggle: () => void;
}) {
  const ct = useCatalogText();
  const fmt = useFormat();
  const badgeColor = (() => {
    switch (flag.badge) {
      case "beta":
        return "bg-accent/15 text-accent";
      case "experimental":
        return "bg-semantic-warning/15 text-semantic-warning";
      case "deprecated":
        return "bg-semantic-danger/15 text-semantic-danger";
      default:
        return "";
    }
  })();

  return (
    <div className="rounded-md border border-line-subtle bg-surface-base px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap mb-0.5">
            <strong className="text-sm">{flag.name}</strong>
            {flag.badge && (
              <span
                className={`text-xs px-1.5 py-0.5 rounded font-mono ${badgeColor}`}
              >
                {flag.badge}
              </span>
            )}
            <span className="text-xs text-ink-tertiary font-mono">
              {flag.key}
            </span>
          </div>
          <div className="text-xs text-ink-secondary">
            {ct("Flag", flag.key, "Desc", flag.description)}
          </div>
          {flag.hasOverride && (
            <div className="text-xs text-ink-tertiary mt-1">
              Override durch {flag.overrideSetBy}
              {flag.overrideSetAt && (
                <>
                  {" "}
                  am{" "}
                  {new Date(flag.overrideSetAt).toLocaleDateString(fmt.bcp47, {
                    day: "2-digit",
                    month: "short",
                    year: "numeric",
                  })}
                </>
              )}
            </div>
          )}
          {!flag.hasOverride && (
            <div className="text-xs text-ink-tertiary mt-1 italic">
              Default ({flag.defaultValue ? "an" : "aus"})
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={onToggle}
          disabled={busy}
          className={
            flag.effectiveValue
              ? "shrink-0 inline-flex items-center h-6 w-11 rounded-full bg-semantic-success transition-colors disabled:opacity-50"
              : "shrink-0 inline-flex items-center h-6 w-11 rounded-full bg-surface-sunken transition-colors disabled:opacity-50"
          }
          aria-label={flag.effectiveValue ? "Deaktivieren" : "Aktivieren"}
        >
          <span
            className={
              flag.effectiveValue
                ? "inline-block h-5 w-5 rounded-full bg-white shadow translate-x-5 transition-transform"
                : "inline-block h-5 w-5 rounded-full bg-white shadow translate-x-0.5 transition-transform"
            }
          />
        </button>
      </div>
    </div>
  );
}
