"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  api,
  type SuperUserListItem,
  type SuperTenantSummary,
} from "@/lib/api";
import { SuperShell } from "@/components/super/SuperShell";
import { useT } from "@/lib/i18n";
import { useErrorText } from "@/lib/error-i18n";

export default function SuperUsersPage() {
  return (
    <SuperShell>
      <UsersList />
    </SuperShell>
  );
}

type RoleFilter = "" | "owner" | "admin" | "member";
type StatusFilter = "" | "active" | "invited" | "disabled";

const PAGE_SIZE = 50;

function UsersList() {
  const t = useT();
  const [users, setUsers] = useState<SuperUserListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [role, setRole] = useState<RoleFilter>("");
  const [status, setStatus] = useState<StatusFilter>("");
  const [tenantId, setTenantId] = useState("");
  const [tenants, setTenants] = useState<SuperTenantSummary[]>([]);
  const [editing, setEditing] = useState<SuperUserListItem | null>(null);
  const [emailing, setEmailing] = useState<SuperUserListItem | null>(null);
  const [announcing, setAnnouncing] = useState<SuperUserListItem | null>(null);
  const [creating, setCreating] = useState(false);

  // Tenant-Liste einmal laden — für das Filter-Dropdown.
  useEffect(() => {
    void (async () => {
      try {
        const r = await api.superListTenants();
        setTenants(r.tenants);
      } catch {
        // Filter bleibt dann ohne Tenant-Optionen — kein harter Fehler.
      }
    })();
  }, []);

  // Debounce-Timer für die Suche, damit nicht jeder Tastendruck feuert.
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchPage = useCallback(
    async (offset: number, replace: boolean) => {
      setLoading(true);
      try {
        const r = await api.superListUsers({
          q: q.trim() || undefined,
          role: role || undefined,
          status: status || undefined,
          tenantId: tenantId || undefined,
          limit: PAGE_SIZE,
          offset,
        });
        setTotal(r.total);
        setUsers((prev) => (replace ? r.users : [...prev, ...r.users]));
      } finally {
        setLoading(false);
      }
    },
    [q, role, status, tenantId]
  );

  useEffect(() => {
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => void fetchPage(0, true), 250);
    return () => {
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, [fetchPage]);

  const reload = () => void fetchPage(0, true);

  return (
    <div className="px-4 sm:px-8 py-6 max-w-5xl">
      <div className="flex items-center justify-between mb-6 flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-semibold">{t("super.usersTitle")}</h1>
          <p className="text-ui-sm text-ink-tertiary mt-0.5">
            {t("super.usersSubtitle")}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="h-9 px-4 rounded bg-accent text-accent-contrast font-medium text-ui-sm hover:bg-accent-hover transition-colors"
        >
          {t("super.usersNew")}
        </button>
      </div>

      {/* Filterzeile */}
      <div className="flex flex-wrap gap-2 mb-4">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("super.usersSearchPlaceholder")}
          className="flex-1 min-w-48 h-9 px-3 rounded-md border border-line-subtle bg-surface-raised text-ui-sm"
        />
        <select
          value={role}
          onChange={(e) => setRole(e.target.value as RoleFilter)}
          className="h-9 px-2 rounded-md border border-line-subtle bg-surface-raised text-ui-sm"
        >
          <option value="">{t("super.usersAllRoles")}</option>
          <option value="owner">Owner</option>
          <option value="admin">Admin</option>
          <option value="member">Member</option>
        </select>
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value as StatusFilter)}
          className="h-9 px-2 rounded-md border border-line-subtle bg-surface-raised text-ui-sm"
        >
          <option value="">{t("super.usersAllStatuses")}</option>
          <option value="active">{t("super.usersStatusActive")}</option>
          <option value="invited">{t("super.usersStatusInvited")}</option>
          <option value="disabled">disabled</option>
        </select>
        <select
          value={tenantId}
          onChange={(e) => setTenantId(e.target.value)}
          className="h-9 px-2 rounded-md border border-line-subtle bg-surface-raised text-ui-sm max-w-56"
        >
          <option value="">{t("super.usersAllTenants")}</option>
          {tenants.map((t) => (
            <option key={t.id} value={t.id}>
              {t.displayName ?? t.name} ({t.slug})
            </option>
          ))}
        </select>
      </div>

      {users.length === 0 && !loading ? (
        <div className="rounded-md border border-dashed border-line-subtle bg-surface-sunken p-12 text-center">
          <p className="text-ui text-ink-tertiary">
            {t("super.usersNoneFound")}
          </p>
        </div>
      ) : (
        <div className="border border-line-subtle rounded-md bg-surface-raised overflow-hidden">
          <table className="w-full text-ui-sm">
            <thead className="text-ink-tertiary text-ui-xs uppercase tracking-wide">
              <tr className="border-b border-line-subtle">
                <th className="text-left font-medium px-3 py-2">
                  {t("super.usersColUser")}
                </th>
                <th className="text-left font-medium px-3 py-2">
                  {t("super.usersColTenant")}
                </th>
                <th className="text-left font-medium px-3 py-2">
                  {t("super.usersColRole")}
                </th>
                <th className="text-left font-medium px-3 py-2">
                  {t("super.usersColStatus")}
                </th>
                <th className="text-right font-medium px-3 py-2">
                  {t("super.usersColAction")}
                </th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr
                  key={u.id}
                  className="border-b border-line-subtle last:border-0 hover:bg-surface-sunken/50"
                >
                  <td className="px-3 py-2">
                    <div className="font-medium text-ink-primary">
                      {u.name ?? "—"}
                    </div>
                    <div className="text-ink-tertiary text-ui-xs">{u.email}</div>
                  </td>
                  <td className="px-3 py-2">
                    <Link
                      href={`/super/tenants/${u.tenant.id}`}
                      className="text-accent hover:underline"
                    >
                      {u.tenant.name}
                    </Link>
                    <div className="text-ink-tertiary text-ui-xs">
                      {u.tenant.slug}
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <RoleBadge role={u.role} />
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge status={u.status} />
                  </td>
                  <td className="px-3 py-2 text-right">
                    <button
                      type="button"
                      onClick={() => setEmailing(u)}
                      className="text-ui-xs text-accent hover:underline mr-3"
                    >
                      {t("super.usersEmail")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setAnnouncing(u)}
                      className="text-ui-xs text-accent hover:underline mr-3"
                    >
                      {t("super.usersActionBanner")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditing(u)}
                      className="text-ui-xs text-accent hover:underline"
                    >
                      {t("super.usersActionEdit")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-4 flex items-center justify-between text-ui-xs text-ink-tertiary">
        <span>
          {users.length} von {total}
        </span>
        {users.length < total && (
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchPage(users.length, false)}
            className="text-ui-sm px-3 py-1.5 rounded-md border border-line-subtle hover:bg-surface-sunken disabled:opacity-50"
          >
            {loading ? t("common.loading") : t("super.auditLoadMore")}
          </button>
        )}
      </div>

      {editing && (
        <EditUserDialog
          user={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
      {emailing && (
        <EmailUserDialog
          user={emailing}
          onClose={() => setEmailing(null)}
        />
      )}
      {announcing && (
        <AnnouncementUserDialog
          user={announcing}
          onClose={() => setAnnouncing(null)}
        />
      )}
      {creating && (
        <CreateUserDialog
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            reload();
          }}
        />
      )}
    </div>
  );
}

function EmailUserDialog({
  user,
  onClose,
}: {
  user: SuperUserListItem;
  onClose: () => void;
}) {
  const errText = useErrorText();
  const t = useT();
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.superSendUserEmail(user.id, {
        subject: subject.trim(),
        body: body.trim(),
      });
      setSent(true);
    } catch (err) {
      setError(errText(err, "Senden fehlgeschlagen"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[100]"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={send}
        className="w-full max-w-md bg-surface-raised border border-line-subtle shadow-2xl rounded-lg p-6 space-y-4"
      >
        <div>
          <h2 className="text-lg font-semibold">{t("super.usersMailTitle")}</h2>
          <p className="text-ui-xs text-ink-tertiary mt-0.5">
            {user.email} · {user.tenant.name} ({user.tenant.slug})
          </p>
        </div>

        {sent ? (
          <>
            <p className="text-ui-sm text-semantic-success">
              {t("super.usersMailSent")}
            </p>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="h-9 px-4 rounded bg-accent text-accent-contrast text-ui-sm"
              >
                {t("common.close")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div>
              <label className="text-ui-xs text-ink-secondary block mb-1.5">
                {t("super.usersMailSubject")}
              </label>
              <input
                type="text"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                disabled={busy}
                maxLength={200}
                className="w-full h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle focus:border-accent text-ui text-ink-primary focus:outline-none"
              />
            </div>
            <div>
              <label className="text-ui-xs text-ink-secondary block mb-1.5">
                {t("super.usersMailMessage")}
              </label>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                disabled={busy}
                rows={8}
                className="w-full px-2.5 py-2 rounded bg-surface-sunken border border-line-subtle focus:border-accent text-ui text-ink-primary focus:outline-none resize-y"
              />
              <p className="text-ui-xs text-ink-tertiary mt-1">
                {t("super.usersMailHint")}
                E-Mail-Log protokolliert.
              </p>
            </div>
            {error && (
              <p className="text-ui-sm text-semantic-danger">{error}</p>
            )}
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={onClose}
                disabled={busy}
                className="h-9 px-4 rounded border border-line-subtle text-ui-sm hover:bg-surface-sunken disabled:opacity-50"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                disabled={busy || !subject.trim() || !body.trim()}
                className="h-9 px-4 rounded bg-accent text-accent-contrast text-ui-sm disabled:opacity-50"
              >
                {busy ? "Sende…" : "Senden"}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}

function AnnouncementUserDialog({
  user,
  onClose,
}: {
  user: SuperUserListItem;
  onClose: () => void;
}) {
  const errText = useErrorText();
  const t = useT();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [severity, setSeverity] = useState<"info" | "warning" | "critical">(
    "info"
  );
  const [dismissible, setDismissible] = useState(true);
  const [target, setTarget] = useState<"user" | "tenant">("user");
  const [expiry, setExpiry] = useState<"none" | "7" | "30">("30");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.superSendUserAnnouncement(user.id, {
        title: title.trim(),
        body: body.trim(),
        severity,
        dismissible: severity === "critical" ? false : dismissible,
        target,
        activeUntilDays: expiry === "none" ? null : Number(expiry),
      });
      setDone(true);
    } catch (err) {
      setError(errText(err, "Fehlgeschlagen"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[100]"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={send}
        className="w-full max-w-md bg-surface-raised border border-line-subtle shadow-2xl rounded-lg p-6 space-y-4"
      >
        <div>
          <h2 className="text-lg font-semibold">{t("super.usersBannerTitle")}</h2>
          <p className="text-ui-xs text-ink-tertiary mt-0.5">
            {user.email} · {user.tenant.name} ({user.tenant.slug})
          </p>
        </div>

        {done ? (
          <>
            <p className="text-ui-sm text-semantic-success">
              {t("super.usersBannerCreated")}
            </p>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="h-9 px-4 rounded bg-accent text-accent-contrast text-ui-sm"
              >
                {t("common.close")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div>
              <label className="text-ui-xs text-ink-secondary block mb-1.5">
                {t("super.usersBannerRecipient")}
              </label>
              <div className="flex gap-2">
                {(["user", "tenant"] as const).map((tg) => (
                  <button
                    key={tg}
                    type="button"
                    onClick={() => setTarget(tg)}
                    className={
                      "flex-1 h-9 rounded border text-ui-sm transition-colors " +
                      (target === tg
                        ? "border-accent bg-accent/10 text-ink-primary"
                        : "border-line-subtle text-ink-secondary hover:bg-surface-sunken")
                    }
                  >
                    {tg === "user" ? "Nur dieser User" : "Ganzes Studio"}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="text-ui-xs text-ink-secondary block mb-1.5">
                {t("super.usersBannerHeadline")}
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={busy}
                maxLength={200}
                className="w-full h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle focus:border-accent text-ui text-ink-primary focus:outline-none"
              />
            </div>
            <div>
              <label className="text-ui-xs text-ink-secondary block mb-1.5">
                {t("super.usersBannerText")}
              </label>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                disabled={busy}
                rows={4}
                maxLength={2000}
                className="w-full px-2.5 py-2 rounded bg-surface-sunken border border-line-subtle focus:border-accent text-ui text-ink-primary focus:outline-none resize-y"
              />
            </div>
            <div className="flex gap-3">
              <div className="flex-1">
                <label className="text-ui-xs text-ink-secondary block mb-1.5">
                  {t("super.usersBannerLevel")}
                </label>
                <select
                  value={severity}
                  onChange={(e) =>
                    setSeverity(
                      e.target.value as "info" | "warning" | "critical"
                    )
                  }
                  disabled={busy}
                  className="w-full h-9 px-2 rounded bg-surface-sunken border border-line-subtle text-ui text-ink-primary focus:outline-none focus:border-accent"
                >
                  <option value="info">{t("super.usersBannerLevelInfo")}</option>
                  <option value="warning">{t("super.usersBannerLevelWarning")}</option>
                  <option value="critical">{t("super.usersBannerLevelCritical")}</option>
                </select>
              </div>
              <div className="flex-1">
                <label className="text-ui-xs text-ink-secondary block mb-1.5">
                  {t("super.usersBannerExpires")}
                </label>
                <select
                  value={expiry}
                  onChange={(e) =>
                    setExpiry(e.target.value as "none" | "7" | "30")
                  }
                  disabled={busy}
                  className="w-full h-9 px-2 rounded bg-surface-sunken border border-line-subtle text-ui text-ink-primary focus:outline-none focus:border-accent"
                >
                  <option value="7">{t("super.usersBannerExpires7")}</option>
                  <option value="30">{t("super.usersBannerExpires30")}</option>
                  <option value="none">{t("super.usersBannerExpiresManual")}</option>
                </select>
              </div>
            </div>
            {severity !== "critical" && (
              <label className="flex items-center gap-2 text-ui-sm text-ink-secondary">
                <input
                  type="checkbox"
                  checked={dismissible}
                  onChange={(e) => setDismissible(e.target.checked)}
                  disabled={busy}
                />
                {t("super.usersBannerDismissible")}
              </label>
            )}
            {error && (
              <p className="text-ui-sm text-semantic-danger">{error}</p>
            )}
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={onClose}
                disabled={busy}
                className="h-9 px-4 rounded border border-line-subtle text-ui-sm hover:bg-surface-sunken disabled:opacity-50"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                disabled={busy || !title.trim() || !body.trim()}
                className="h-9 px-4 rounded bg-accent text-accent-contrast text-ui-sm disabled:opacity-50"
              >
                {busy ? "Lege an…" : "Banner anlegen"}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}

function RoleBadge({ role }: { role: string }) {
  const cls =
    role === "owner"
      ? "bg-accent/15 text-accent"
      : role === "admin"
        ? "bg-semantic-success/15 text-semantic-success"
        : "bg-ink-tertiary/15 text-ink-secondary";
  return (
    <span className={`inline-block rounded px-1.5 py-0.5 text-ui-xs ${cls}`}>
      {role}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const cls =
    status === "active"
      ? "bg-semantic-success/15 text-semantic-success"
      : status === "invited"
        ? "bg-accent/15 text-accent"
        : "bg-semantic-danger/15 text-semantic-danger";
  return (
    <span className={`inline-block rounded px-1.5 py-0.5 text-ui-xs ${cls}`}>
      {status}
    </span>
  );
}

function EditUserDialog({
  user,
  onClose,
  onSaved,
}: {
  user: SuperUserListItem;
  onClose: () => void;
  onSaved: () => void;
}) {
  const errText = useErrorText();
  const t = useT();
  const [name, setName] = useState(user.name ?? "");
  const [role, setRole] = useState<"owner" | "admin" | "member">(
    (user.role as "owner" | "admin" | "member") ?? "member"
  );
  // 'invited' bleibt 'invited' bis Setup; hier nur active/disabled umschaltbar.
  const [status, setStatus] = useState<"active" | "disabled">(
    user.status === "disabled" ? "disabled" : "active"
  );
  const [reset, setReset] = useState<{ url: string; mailSent: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.superUpdateUser(user.id, {
        name: name.trim() || null,
        role,
        // invited nie als Update senden — der Status kommt erst durch Setup.
        ...(user.status === "invited" ? {} : { status }),
      });
      onSaved();
    } catch (err) {
      setError(errText(err, "Fehler"));
    } finally {
      setBusy(false);
    }
  }

  async function resetPassword() {
    setError(null);
    setBusy(true);
    try {
      const r = await api.superResetUserPassword(user.id);
      setReset({ url: r.resetUrl, mailSent: r.mailSent });
    } catch (err) {
      setError(errText(err, "Reset fehlgeschlagen"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[100]"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={save}
        className="w-full max-w-md bg-surface-raised border border-line-subtle shadow-2xl rounded-lg p-6 space-y-4"
      >
        <div>
          <h2 className="text-lg font-semibold">{t("super.usersEditTitle")}</h2>
          <p className="text-ui-xs text-ink-tertiary mt-0.5">
            {user.email} · {user.tenant.name} ({user.tenant.slug})
          </p>
        </div>

        <div>
          <label htmlFor="u-name" className="text-sm font-medium block mb-1">
            {t("super.usersEditName")}
          </label>
          <input
            id="u-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
          />
        </div>

        <div>
          <label htmlFor="u-role" className="text-sm font-medium block mb-1">
            {t("super.usersEditRole")}
          </label>
          <select
            id="u-role"
            value={role}
            onChange={(e) =>
              setRole(e.target.value as "owner" | "admin" | "member")
            }
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm bg-surface-raised"
          >
            <option value="owner">Owner</option>
            <option value="admin">Admin</option>
            <option value="member">Member</option>
          </select>
        </div>

        {user.status === "invited" ? (
          <div className="text-ui-xs text-ink-tertiary">
            {t("super.usersInvitedNote")}
          </div>
        ) : (
          <div>
            <label htmlFor="u-status" className="text-sm font-medium block mb-1">
              {t("super.usersEditStatus")}
            </label>
            <select
              id="u-status"
              value={status}
              onChange={(e) =>
                setStatus(e.target.value as "active" | "disabled")
              }
              className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm bg-surface-raised"
            >
              <option value="active">{t("super.usersStatusActive")}</option>
              <option value="disabled">{t("super.usersStatusDisabled")}</option>
            </select>
          </div>
        )}

        {reset && (
          <div className="rounded-md border border-line-subtle bg-surface-sunken p-2 text-ui-xs break-all">
            {reset.mailSent ? t("super.usersResetLink") : t("super.invMailFailed")}
            <div className="font-mono mt-1">{reset.url}</div>
          </div>
        )}

        {error && <div className="text-sm text-semantic-danger">{error}</div>}

        <div className="flex justify-between items-center gap-2 pt-2 border-t border-line-subtle">
          <button
            type="button"
            onClick={resetPassword}
            disabled={busy || user.status !== "active"}
            title={
              user.status !== "active"
                ? t("super.usersActiveOnly")
                : "Passwort-Reset-Link senden"
            }
            className="text-ui-sm px-3 py-2 rounded-md border border-line-subtle hover:bg-surface-sunken disabled:opacity-50"
          >
            {t("super.usersPasswordReset")}
          </button>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="text-sm px-3 py-2 rounded-md border border-line-subtle hover:bg-surface-sunken"
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="text-sm px-3 py-2 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50"
            >
              {busy ? "Speichert…" : "Speichern"}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

function CreateUserDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const errText = useErrorText();
  const t = useT();
  const [tenants, setTenants] = useState<SuperTenantSummary[]>([]);
  const [tenantId, setTenantId] = useState("");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<"owner" | "admin" | "member">("member");
  /** Set when the user was created but the setup mail did not go out. */
  const [setupUrl, setSetupUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const r = await api.superListTenants();
        // Nur aktive Tenants können neue User aufnehmen.
        const active = r.tenants.filter((t) => t.status === "active");
        setTenants(active);
        if (active[0]) setTenantId(active[0].id);
      } catch {
        // Tenant-Liste optional — Fehler unten beim Submit sichtbar.
      }
    })();
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!tenantId) {
      setError(t("super.usersPickTenant"));
      return;
    }
    setBusy(true);
    try {
      const r = await api.superCreateUser(tenantId, {
        email: email.trim(),
        name: name.trim(),
        role,
      });
      if (r.setup.mailSent) onCreated();
      else setSetupUrl(r.setup.url);
    } catch (err) {
      setError(errText(err, "Anlegen fehlgeschlagen"));
    } finally {
      setBusy(false);
    }
  }

  // No backdrop close here: the link is shown only this once.
  if (setupUrl) {
    return (
      <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[100]">
        <div className="w-full max-w-md bg-surface-raised border border-line-subtle shadow-2xl rounded-lg p-6 space-y-4">
          <p className="text-sm text-semantic-danger">{t("super.invMailFailed")}</p>
          <div className="rounded-md border border-line-subtle bg-surface-sunken p-2 text-ui-xs font-mono break-all">
            {setupUrl}
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => navigator.clipboard.writeText(setupUrl)}
              className="text-sm px-3 py-2 rounded-md border border-line-subtle hover:bg-surface-sunken"
            >
              {t("super.copyLink")}
            </button>
            <button
              type="button"
              onClick={onCreated}
              className="text-sm px-3 py-2 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover"
            >
              {t("super.done")}
            </button>
          </div>
        </div>
      </div>
    );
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
        <h2 className="text-lg font-semibold">{t("super.usersCreateTitle")}</h2>
        <p className="text-ui-xs text-ink-tertiary -mt-2">
          {t("super.usersCreateHint")}
        </p>

        <div>
          <label htmlFor="c-tenant" className="text-sm font-medium block mb-1">
            {t("super.usersCreateTenant")}
          </label>
          <select
            id="c-tenant"
            value={tenantId}
            onChange={(e) => setTenantId(e.target.value)}
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm bg-surface-raised"
          >
            {tenants.length === 0 && <option value="">{t("super.usersCreateNoTenant")}</option>}
            {tenants.map((t) => (
              <option key={t.id} value={t.id}>
                {t.displayName ?? t.name} ({t.slug})
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="c-email" className="text-sm font-medium block mb-1">
            {t("super.usersEmail")}
          </label>
          <input
            id="c-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            maxLength={200}
            required
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
          />
        </div>

        <div>
          <label htmlFor="c-name" className="text-sm font-medium block mb-1">
            {t("super.usersEditName")}
          </label>
          <input
            id="c-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            required
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
          />
        </div>

        <div>
          <label htmlFor="c-role" className="text-sm font-medium block mb-1">
            {t("super.usersEditRole")}
          </label>
          <select
            id="c-role"
            value={role}
            onChange={(e) =>
              setRole(e.target.value as "owner" | "admin" | "member")
            }
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm bg-surface-raised"
          >
            <option value="member">Member</option>
            <option value="admin">Admin</option>
            <option value="owner">Owner</option>
          </select>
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
            disabled={busy}
            className="text-sm px-3 py-2 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50"
          >
            {busy ? "Legt an…" : "Anlegen"}
          </button>
        </div>
      </form>
    </div>
  );
}
