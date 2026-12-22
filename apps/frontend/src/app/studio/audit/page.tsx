"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { api, type AuditEvent, type Gallery } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { PageHeader } from "@/components/studio/PageHeader";
import { Button } from "@/components/ui";

const PAGE_SIZE = 100;

// Hübsche Labels für die meistgenutzten Aktionen. Unbekannte Aktionen
// werden roh angezeigt — das ist ok, weil der Action-Name selbst schon
// punktnotiert und einigermaßen lesbar ist.
const ACTION_LABELS: Record<string, string> = {
  "auth.login": "audit.actLogin",
  "auth.login.failed": "audit.actLoginFailed",
  "auth.login.totp": "audit.actLoginTotp",
  "auth.login.totp.failed": "audit.actTotpFailed",
  "auth.logout": "audit.actLogout",
  "gallery.create": "audit.actGalleryCreate",
  "gallery.update": "audit.actGalleryUpdate",
  "gallery.delete": "audit.actGalleryDelete",
  "gallery.files_linked": "audit.actGalleryFilesLinked",
  "gallery.files_unlinked": "audit.actGalleryFilesUnlinked",
  "tag.merge": "audit.actTagMerge",
  "files.bulk_tags": "audit.actFilesBulkTags",
  "file.delete": "audit.actFileDelete",
  "file.bulk": "audit.actFileBulk",
  "share.create": "audit.actShareCreate",
  "share.delete": "audit.actShareDelete",
  "share.unlock": "audit.actShareUnlock",
  "share.unlock.failed": "audit.actUnlockFailed",
  "selection.finalize": "audit.actSelectionFinalize",
  "branding.create": "audit.actBrandingCreate",
  "branding.update": "audit.actBrandingUpdate",
  "branding.delete": "audit.actBrandingDelete",
  "branding.set_default": "audit.actBrandingDefault",
  "folder.update": "audit.actFolderUpdate",
  "folder.delete": "audit.actFolderDelete",
  "customers.enabled": "audit.actCustomersOn",
  "customers.disabled": "audit.actCustomersOff",
  "customer.created": "audit.actCustomerCreate",
  "customer.invited": "audit.actCustomerInvite",
  "customer.deleted": "audit.actCustomerDelete",
  "customer.login": "audit.actCustomerLogin",
  "customer.login_failed": "audit.actCustomerLoginFailed",
  "customer.grant_added": "audit.actCustomerGrantAdd",
  "customer.grant_removed": "audit.actCustomerGrantRemove",
  "customer_org.created": "audit.actCustomerOrgCreate",
};

const ACTION_OPTIONS = Object.keys(ACTION_LABELS);

export default function AuditPage() {
  const t = useT();
  const router = useRouter();
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [galleries, setGalleries] = useState<Gallery[]>([]);

  // Filter
  const [galleryId, setGalleryId] = useState<string>("");
  const [action, setAction] = useState<string>("");
  const [since, setSince] = useState<string>("");
  const [until, setUntil] = useState<string>("");

  const fetchPage = useCallback(
    async (reset: boolean) => {
      setLoading(true);
      try {
        const res = await api.listAuditEvents({
          galleryId: galleryId || undefined,
          action: action || undefined,
          since: since ? new Date(since).toISOString() : undefined,
          until: until ? new Date(until).toISOString() : undefined,
          limit: PAGE_SIZE,
          cursor: reset ? undefined : nextCursor ?? undefined,
        });
        setEvents((prev) => (reset ? res.events : [...prev, ...res.events]));
        setNextCursor(res.nextCursor);
      } catch (err) {
        if (err instanceof Error && err.message.includes("401")) {
          router.replace("/login");
        }
      } finally {
        setLoading(false);
      }
    },
    [galleryId, action, since, until, nextCursor, router]
  );

  // Galerie-Liste für den Filter
  useEffect(() => {
    void (async () => {
      try {
        const res = await api.listGalleries();
        setGalleries(res.galleries);
      } catch {
        /* nicht-blockierend */
      }
    })();
  }, []);

  // Erste Page beim Mount + bei Filterwechsel. nextCursor MUSS aus den
  // Deps draußen bleiben, sonst löst der reset einen Loop aus.
  useEffect(() => {
    void fetchPage(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [galleryId, action, since, until]);

  function exportCsv() {
    // Client-seitig: nimmt den aktuellen Filtersatz (alle bereits
    // geladenen Events). Für den großen Export auf dem Server gibt's
    // eine TODO-Notiz in der Roadmap.
    const rows = [
      ["timestamp", "action", "actorType", "actorId", "targetType", "targetId", "ipAddress", "payload"],
      ...events.map((e) => [
        e.createdAt,
        e.action,
        e.actorType,
        e.actorId ?? "",
        e.targetType ?? "",
        e.targetId ?? "",
        e.ipAddress ?? "",
        e.payload ? JSON.stringify(e.payload) : "",
      ]),
    ];
    const csv = rows
      .map((r) =>
        r
          .map((cell) => {
            const s = String(cell);
            return /[,"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
          })
          .join(",")
      )
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `lumio-audit-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <>
      <PageHeader
        breadcrumb={[{ label: t("audit.breadcrumbStudio"), href: "/studio" }, { label: t("audit.breadcrumb") }]}
        title={t("audit.title")}
        description={t("audit.description")}
        actions={
          <Button
            variant="secondary"
            onClick={exportCsv}
            disabled={events.length === 0}
          >
            {t("audit.exportCsv", { n: events.length })}
          </Button>
        }
      />

      <div className="px-6 sm:px-8 lg:px-12 py-6 space-y-4 max-w-5xl">
        {/* Filter-Bar */}
        <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-sm">
          <div>
            <label className="block text-xs text-ink-tertiary mb-1">{t("audit.gallery")}</label>
            <select
              value={galleryId}
              onChange={(e) => setGalleryId(e.target.value)}
              className="w-full rounded-md border border-line-subtle px-2 py-1.5 bg-surface-raised"
            >
              <option value="">{t("audit.all")}</option>
              {galleries.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.title}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs text-ink-tertiary mb-1">{t("audit.action")}</label>
            <select
              value={action}
              onChange={(e) => setAction(e.target.value)}
              className="w-full rounded-md border border-line-subtle px-2 py-1.5 bg-surface-raised"
            >
              <option value="">{t("audit.all")}</option>
              {ACTION_OPTIONS.map((a) => (
                <option key={a} value={a}>
                  {ACTION_LABELS[a] ? t(ACTION_LABELS[a]) : a}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs text-ink-tertiary mb-1">{t("audit.from")}</label>
            <input
              type="datetime-local"
              value={since}
              onChange={(e) => setSince(e.target.value)}
              className="w-full rounded-md border border-line-subtle px-2 py-1.5 bg-surface-raised"
            />
          </div>
          <div>
            <label className="block text-xs text-ink-tertiary mb-1">{t("audit.until")}</label>
            <input
              type="datetime-local"
              value={until}
              onChange={(e) => setUntil(e.target.value)}
              className="w-full rounded-md border border-line-subtle px-2 py-1.5 bg-surface-raised"
            />
          </div>
        </section>

        {/* Tabelle */}
        <section className="rounded-lg border border-line-subtle bg-surface-raised overflow-x-auto">
          {events.length === 0 && !loading ? (
            <div className="p-8 text-sm text-ink-tertiary text-center">{t("audit.noEvents")}</div>
          ) : (
            <table className="w-full text-xs">
              <thead className="bg-surface-sunken text-ink-secondary">
                <tr>
                  <th className="text-left p-2 font-medium">{t("audit.colTime")}</th>
                  <th className="text-left p-2 font-medium">{t("audit.colAction")}</th>
                  <th className="text-left p-2 font-medium">{t("audit.colActor")}</th>
                  <th className="text-left p-2 font-medium">{t("audit.colTarget")}</th>
                  <th className="text-left p-2 font-medium">{t("audit.colIp")}</th>
                  <th className="text-left p-2 font-medium">{t("audit.colDetails")}</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <EventRow key={e.id} event={e} galleries={galleries} />
                ))}
              </tbody>
            </table>
          )}
        </section>

        {/* Pagination */}
        <div className="flex items-center justify-center gap-3 pt-2">
          {loading && (
            <div className="text-xs text-ink-tertiary">{t("common.loading")}</div>
          )}
          {nextCursor && !loading && (
            <button
              type="button"
              onClick={() => void fetchPage(false)}
              className="text-sm rounded-md border border-line-subtle px-3 py-1.5 hover:bg-surface-sunken"
            >{t("audit.loadMore")}</button>
          )}
          {!nextCursor && events.length > 0 && !loading && (
            <div className="text-xs text-ink-tertiary">{t("audit.end")}</div>
          )}
        </div>
      </div>
    </>
  );
}

function EventRow({
  event,
  galleries,
}: {
  event: AuditEvent;
  galleries: Gallery[];
}) {
  const t = useT();
  const label = ACTION_LABELS[event.action] ? t(ACTION_LABELS[event.action]) : event.action;

  // Failure-Aktionen rot hinterlegen — die fallen beim Scrollen sofort auf
  const failed = event.action.endsWith(".failed");

  // Galerie-Name aus payload.galleryId oder targetId rekonstruieren
  const galleryId =
    (event.payload as { galleryId?: string } | null)?.galleryId ??
    (event.targetType === "gallery" ? event.targetId : null);
  const gallery = galleryId ? galleries.find((g) => g.id === galleryId) : null;

  return (
    <tr className={`border-t border-line-subtle ${failed ? "bg-rose-50" : ""}`}>
      <td className="p-2 whitespace-nowrap font-mono text-ink-secondary">
        {formatTimestamp(event.createdAt)}
      </td>
      <td className="p-2 whitespace-nowrap">
        <span
          className={`inline-block px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wider font-medium ${
            failed
              ? "bg-rose-100 text-rose-800"
              : "bg-surface-sunken text-ink-secondary"
          }`}
        >
          {label}
        </span>
      </td>
      <td className="p-2 whitespace-nowrap text-ink-secondary">
        {event.actorType}
        {event.actorId && (
          <span className="text-ink-tertiary ml-1 font-mono">
            ({event.actorId.slice(0, 8)}…)
          </span>
        )}
      </td>
      <td className="p-2 whitespace-nowrap text-ink-secondary">
        {gallery ? (
          <Link
            href={`/studio/${gallery.id}`}
            className="text-ink-secondary hover:underline"
          >
            {gallery.title}
          </Link>
        ) : event.targetType ? (
          <span className="text-ink-tertiary">
            {event.targetType}
            {event.targetId ? ` (${event.targetId.slice(0, 8)}…)` : ""}
          </span>
        ) : (
          <span className="text-ink-tertiary">—</span>
        )}
      </td>
      <td className="p-2 whitespace-nowrap font-mono text-ink-tertiary">
        {event.ipAddress ?? "—"}
      </td>
      <td className="p-2 font-mono text-ink-tertiary max-w-md truncate">
        {event.payload ? JSON.stringify(event.payload) : ""}
      </td>
    </tr>
  );
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
