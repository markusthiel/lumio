"use client";

/**
 * Lumio Studio — Kunden (#100)
 *
 * Kundenkonten: Kunden melden sich per E-Mail-Link im Portal /c an und
 * sehen dort alles, was ihnen oder ihrer Firma zugeordnet ist: Seiten und
 * Galerie-Zugänge. Owner und Admin legen hier Firmen und Kontakte an,
 * laden ein und ordnen zu. Schalter pro Studio, Standard aus.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";

import {
  api,
  ApiError,
  type CustomerAccount,
  type CustomerGrant,
  type CustomerOrg,
  type CustomerSettings,
  type Gallery,
  type GalleryAccess,
  type GalleryFolder,
  type StudioLandingPageListItem,
} from "@/lib/api";
import { useFormat, useT } from "@/lib/i18n";
import { useErrorText } from "@/lib/error-i18n";
import { PageHeader } from "@/components/studio/PageHeader";
import { Button } from "@/components/ui";
import { CheckIcon } from "@/components/ui/CheckIcon";
import { DialogActions, Modal } from "@/components/ui/Modal";
import { useConfirm } from "@/components/ui/dialogs";

type Subject = { kind: "customer"; id: string } | { kind: "org"; id: string };

export default function CustomersPage() {
  const t = useT();
  const errText = useErrorText();
  const confirm = useConfirm();
  const [settings, setSettings] = useState<CustomerSettings | null>(null);
  const [orgs, setOrgs] = useState<CustomerOrg[]>([]);
  const [customers, setCustomers] = useState<CustomerAccount[]>([]);
  const [grants, setGrants] = useState<CustomerGrant[]>([]);
  const [pages, setPages] = useState<StudioLandingPageListItem[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savingToggle, setSavingToggle] = useState(false);

  const [customerDialog, setCustomerDialog] = useState<
    { mode: "create"; orgId: string | null } | { mode: "edit"; customer: CustomerAccount } | null
  >(null);
  const [orgDialog, setOrgDialog] = useState<
    { mode: "create" } | { mode: "edit"; org: CustomerOrg } | null
  >(null);
  const [grantDialog, setGrantDialog] = useState<Subject | null>(null);
  const [linkResult, setLinkResult] = useState<{ email: string; url: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, list] = await Promise.all([
        api.getCustomerSettings(),
        api.listCustomers(),
      ]);
      setSettings(s);
      setOrgs(list.orgs);
      setCustomers(list.customers);
      setGrants(list.grants);
      setError(null);
    } catch (err) {
      setError(errText(err, t("common.error")));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Seiten nur laden, wenn Pages im Studio verfügbar sind (Feature-Flag).
  useEffect(() => {
    api
      .listPages()
      .then((r) => setPages(r.pages))
      .catch(() => setPages([]));
  }, []);

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), 3500);
    return () => clearTimeout(id);
  }, [notice]);

  const grantsFor = useCallback(
    (s: Subject) =>
      grants.filter((g) =>
        s.kind === "customer" ? g.customerId === s.id : g.orgId === s.id
      ),
    [grants]
  );

  const subjectName = (sub: Subject) =>
    sub.kind === "org"
      ? orgs.find((o) => o.id === sub.id)?.name ?? ""
      : (() => {
          const c = customers.find((x) => x.id === sub.id);
          return c?.name || c?.email || "";
        })();

  const singles = useMemo(
    () => customers.filter((c) => !c.orgId || !orgs.some((o) => o.id === c.orgId)),
    [customers, orgs]
  );

  async function toggle(enabled: boolean) {
    setSavingToggle(true);
    try {
      await api.updateCustomerSettings(enabled);
      setSettings((s) => (s ? { ...s, enabled } : s));
    } catch (err) {
      setError(errText(err, t("common.error")));
    } finally {
      setSavingToggle(false);
    }
  }

  async function invite(c: CustomerAccount) {
    try {
      const r = await api.inviteCustomer(c.id);
      if (r.sent) setNotice(t("customers.inviteSent", { email: c.email }));
      else if (r.url) setLinkResult({ email: c.email, url: r.url });
    } catch (err) {
      setError(errText(err, t("common.error")));
    }
  }

  async function removeGrant(g: CustomerGrant) {
    try {
      await api.removeCustomerGrant(g.id);
      setGrants((prev) => prev.filter((x) => x.id !== g.id));
    } catch (err) {
      setError(errText(err, t("common.error")));
    }
  }

  async function deleteCustomer(c: CustomerAccount) {
    const ok = await confirm({
      message: t("customers.deleteCustomerConfirm", { name: c.name ?? c.email }),
      confirmLabel: t("common.delete"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await api.deleteCustomer(c.id);
      await load();
    } catch (err) {
      setError(errText(err, t("common.error")));
    }
  }

  async function deleteOrg(o: CustomerOrg) {
    const ok = await confirm({
      message: t("customers.deleteOrgConfirm", { name: o.name }),
      confirmLabel: t("common.delete"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await api.deleteCustomerOrg(o.id);
      await load();
    } catch (err) {
      setError(errText(err, t("common.error")));
    }
  }

  async function setStatus(c: CustomerAccount, status: "active" | "disabled") {
    try {
      await api.updateCustomer(c.id, { status });
      await load();
    } catch (err) {
      setError(errText(err, t("common.error")));
    }
  }

  const planOk = settings?.plan.customerAccounts ?? true;
  const orgsOk = settings?.plan.customerOrgs ?? true;

  const rowProps = {
    onGrant: (s: Subject) => setGrantDialog(s),
    onRemoveGrant: removeGrant,
    onInvite: invite,
    onEdit: (c: CustomerAccount) => setCustomerDialog({ mode: "edit", customer: c }),
    onDelete: deleteCustomer,
    onStatus: setStatus,
    grantsFor,
  };

  return (
    <>
      <PageHeader
        breadcrumb={[{ label: t("nav.studio"), href: "/studio" }, { label: t("customers.title") }]}
        title={t("customers.title")}
        description={t("customers.desc")}
        actions={
          planOk && (
            <div className="flex gap-2">
              {orgsOk && (
                <Button variant="secondary" size="sm" onClick={() => setOrgDialog({ mode: "create" })}>
                  {t("customers.addOrg")}
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                onClick={() => setCustomerDialog({ mode: "create", orgId: null })}
              >
                {t("customers.addCustomer")}
              </Button>
            </div>
          )
        }
      />
      <div className="px-6 sm:px-8 lg:px-12 py-6 max-w-5xl space-y-6">
        {error && (
          <div className="rounded-md border border-semantic-danger/30 bg-semantic-danger/8 px-4 py-3 text-ui-sm text-semantic-danger">
            {error}
          </div>
        )}

        {settings && (
          <section className="rounded-md border border-line-subtle bg-surface-raised p-5 space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h2 className="text-ui-md font-medium text-ink-primary">
                  {t("customers.toggleTitle")}
                </h2>
                <p className="text-ui-sm text-ink-tertiary mt-1">
                  {t("customers.toggleDesc")}
                </p>
              </div>
              <Switch
                checked={settings.enabled}
                disabled={savingToggle || !planOk}
                onChange={toggle}
                label={t("customers.toggleTitle")}
              />
            </div>
            {!planOk && (
              <p className="text-ui-sm text-semantic-warning">{t("customers.planRequired")}</p>
            )}
            {settings.enabled && (
              <div className="flex items-center gap-2 text-ui-sm text-ink-secondary flex-wrap">
                <span>{t("customers.portalAt")}</span>
                <a
                  href={settings.portalUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-ui-xs px-2 py-1 rounded-xs bg-surface-sunken border border-line-subtle text-ink-primary hover:border-line-strong"
                >
                  {settings.portalUrl.replace(/^https?:\/\//, "")}
                </a>
              </div>
            )}
            {!settings.mailConfigured && (
              <p className="text-ui-sm text-ink-tertiary">{t("customers.noMailHint")}</p>
            )}
          </section>
        )}

        {loading ? (
          <div className="text-ui-sm text-ink-tertiary py-8 text-center">{t("common.loading")}</div>
        ) : customers.length === 0 && orgs.length === 0 ? (
          <div className="rounded-md border border-dashed border-line-subtle px-6 py-10 text-center">
            <p className="text-ui text-ink-primary">{t("customers.emptyTitle")}</p>
            <p className="text-ui-sm text-ink-tertiary mt-1 max-w-md mx-auto">
              {t("customers.emptyDesc")}
            </p>
          </div>
        ) : (
          <>
            {orgs.map((o) => {
              const members = customers.filter((c) => c.orgId === o.id);
              const orgGrants = grantsFor({ kind: "org", id: o.id });
              return (
                <section
                  key={o.id}
                  className="rounded-md border border-line-subtle bg-surface-raised"
                >
                  <div className="px-4 py-3 border-b border-line-subtle flex items-start gap-3">
                    <OrgIcon />
                    <div className="min-w-0 flex-1">
                      <div className="text-ui text-ink-primary font-medium truncate">{o.name}</div>
                      {o.note && (
                        <div className="text-ui-xs text-ink-tertiary mt-0.5 line-clamp-2">{o.note}</div>
                      )}
                      <GrantChips
                        grants={orgGrants}
                        onRemove={removeGrant}
                        onAdd={() => setGrantDialog({ kind: "org", id: o.id })}
                        hint={t("customers.orgGrantsHint")}
                      />
                    </div>
                    <div className="flex gap-1 shrink-0">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setCustomerDialog({ mode: "create", orgId: o.id })}
                      >
                        {t("customers.addContact")}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setOrgDialog({ mode: "edit", org: o })}>
                        {t("common.edit")}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => deleteOrg(o)}>
                        {t("common.delete")}
                      </Button>
                    </div>
                  </div>
                  {members.length === 0 ? (
                    <div className="px-4 py-3 text-ui-sm text-ink-tertiary">
                      {t("customers.orgNoContacts")}
                    </div>
                  ) : (
                    <div className="divide-y divide-line-subtle">
                      {members.map((c) => (
                        <CustomerRow key={c.id} customer={c} {...rowProps} />
                      ))}
                    </div>
                  )}
                </section>
              );
            })}

            {singles.length > 0 && (
              <section>
                {orgs.length > 0 && (
                  <h2 className="text-ui-xs font-medium uppercase tracking-wider text-ink-tertiary mb-2">
                    {t("customers.singles")}
                  </h2>
                )}
                <div className="rounded-md border border-line-subtle bg-surface-raised divide-y divide-line-subtle">
                  {singles.map((c) => (
                    <CustomerRow key={c.id} customer={c} {...rowProps} />
                  ))}
                </div>
              </section>
            )}
          </>
        )}

      </div>

      {notice && (
        <div
          role="status"
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-lg bg-surface-overlay border border-line-strong text-ui-sm text-ink-primary shadow-lg inline-flex items-center gap-2"
        >
          <CheckIcon className="w-4 h-4 text-semantic-success" strokeWidth={2.5} />
          {notice}
        </div>
      )}

      {customerDialog && (
        <CustomerDialog
          state={customerDialog}
          orgs={orgsOk ? orgs : []}
          mailConfigured={settings?.mailConfigured ?? true}
          onClose={() => setCustomerDialog(null)}
          onSaved={async (result) => {
            setCustomerDialog(null);
            if (result?.url) setLinkResult(result as { email: string; url: string });
            else if (result?.sent) setNotice(t("customers.inviteSent", { email: result.email }));
            await load();
          }}
        />
      )}
      {orgDialog && (
        <OrgDialog
          state={orgDialog}
          onClose={() => setOrgDialog(null)}
          onSaved={async () => {
            setOrgDialog(null);
            await load();
          }}
        />
      )}
      {grantDialog && (
        <GrantDialog
          subject={grantDialog}
          subjectName={subjectName(grantDialog)}
          pages={pages}
          existing={grantsFor(grantDialog)}
          onClose={() => setGrantDialog(null)}
          onAdded={(g) => setGrants((prev) => [...prev, g])}
        />
      )}
      {linkResult && (
        <LinkDialog email={linkResult.email} url={linkResult.url} onClose={() => setLinkResult(null)} />
      )}
    </>
  );
}

// -----------------------------------------------------------------------------

function CustomerRow({
  customer: c,
  grantsFor,
  onGrant,
  onRemoveGrant,
  onInvite,
  onEdit,
  onDelete,
  onStatus,
}: {
  customer: CustomerAccount;
  grantsFor: (s: Subject) => CustomerGrant[];
  onGrant: (s: Subject) => void;
  onRemoveGrant: (g: CustomerGrant) => void;
  onInvite: (c: CustomerAccount) => void;
  onEdit: (c: CustomerAccount) => void;
  onDelete: (c: CustomerAccount) => void;
  onStatus: (c: CustomerAccount, s: "active" | "disabled") => void;
}) {
  const t = useT();
  const fmt = useFormat();
  const disabled = c.status === "disabled";
  return (
    <div className={`flex items-start gap-3 px-4 py-3 ${disabled ? "opacity-60" : ""}`}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-ui text-ink-primary truncate">{c.name ?? c.email}</span>
          {disabled && (
            <span className="text-ui-xs px-1.5 py-0.5 rounded-xs border bg-semantic-danger/15 text-semantic-danger border-semantic-danger/30">
              {t("customers.statusDisabled")}
            </span>
          )}
        </div>
        <div className="text-ui-xs text-ink-tertiary mt-0.5 truncate">
          {c.name ? c.email : null}
          {c.name ? " · " : null}
          {c.lastLoginAt
            ? t("customers.lastLogin", {
                date: new Date(c.lastLoginAt).toLocaleDateString(fmt.bcp47),
              })
            : t("customers.neverLoggedIn")}
        </div>
        <GrantChips
          grants={grantsFor({ kind: "customer", id: c.id })}
          onRemove={onRemoveGrant}
          onAdd={() => onGrant({ kind: "customer", id: c.id })}
        />
      </div>
      <div className="flex gap-1 shrink-0 flex-wrap justify-end">
        {!disabled && (
          <Button variant="ghost" size="sm" onClick={() => onInvite(c)}>
            {t("customers.sendLink")}
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={() => onEdit(c)}>
          {t("common.edit")}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => onStatus(c, disabled ? "active" : "disabled")}>
          {disabled ? t("customers.enable") : t("customers.disable")}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => onDelete(c)}>
          {t("common.delete")}
        </Button>
      </div>
    </div>
  );
}

function GrantChips({
  grants,
  onRemove,
  onAdd,
  hint,
}: {
  grants: CustomerGrant[];
  onRemove: (g: CustomerGrant) => void;
  onAdd?: () => void;
  hint?: string;
}) {
  const t = useT();
  if (grants.length === 0 && !onAdd) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {grants.map((g) => {
        const label = g.landingPage
          ? g.landingPage.title
          : g.galleryAccess
            ? g.galleryAccess.gallery.title
            : g.folder
              ? g.folder.name
              : null;
        if (!label) return null;
        return (
          <span
            key={g.id}
            title={
              g.galleryAccess
                ? t("customers.viaAccess", { label: g.galleryAccess.label })
                : g.folder
                  ? folderRightsText(t, g)
                  : undefined
            }
            className="inline-flex items-center gap-1.5 h-6 pl-2 pr-1 rounded-xs text-ui-xs bg-surface-sunken border border-line-subtle text-ink-secondary"
          >
            {g.landingPage ? <PageIcon /> : g.folder ? <FolderIcon /> : <GalleryIcon />}
            <span className="truncate max-w-[200px]">{label}</span>
            <button
              type="button"
              onClick={() => onRemove(g)}
              aria-label={t("customers.removeGrant")}
              title={t("customers.removeGrant")}
              className="w-4 h-4 inline-flex items-center justify-center rounded-xs hover:bg-black/10 dark:hover:bg-white/10"
            >
              <svg viewBox="0 0 16 16" className="w-2.5 h-2.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </span>
        );
      })}
      {onAdd && (
        <button
          type="button"
          onClick={onAdd}
          className="inline-flex items-center gap-1 h-6 px-2 rounded-xs text-ui-xs text-ink-tertiary hover:text-ink-secondary border border-dashed border-line-subtle hover:border-line-strong transition-colors duration-motion"
        >
          <svg viewBox="0 0 16 16" className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M8 3v10M3 8h10" />
          </svg>
          {t("customers.addGrant")}
        </button>
      )}
      {hint && grants.length > 0 && (
        <span className="text-ui-xs text-ink-tertiary">{hint}</span>
      )}
    </div>
  );
}

function CustomerDialog({
  state,
  orgs,
  mailConfigured,
  onClose,
  onSaved,
}: {
  state: { mode: "create"; orgId: string | null } | { mode: "edit"; customer: CustomerAccount };
  orgs: CustomerOrg[];
  mailConfigured: boolean;
  onClose: () => void;
  onSaved: (invite: { email: string; sent: boolean; url?: string } | null) => Promise<void>;
}) {
  const t = useT();
  const errText = useErrorText();
  const editing = state.mode === "edit" ? state.customer : null;
  const [email, setEmail] = useState(editing?.email ?? "");
  const [name, setName] = useState(editing?.name ?? "");
  const [orgId, setOrgId] = useState<string>(
    (editing ? editing.orgId : state.mode === "create" ? state.orgId : null) ?? ""
  );
  const [invite, setInvite] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (editing) {
        await api.updateCustomer(editing.id, { name: name.trim() || null, orgId: orgId || null });
        await onSaved(null);
      } else {
        const r = await api.createCustomer({
          email: email.trim(),
          name: name.trim() || null,
          orgId: orgId || null,
          invite,
        });
        await onSaved(r.invite ? { email: r.customer.email, ...r.invite } : null);
      }
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "email_taken"
          ? t("customers.emailTaken")
          : errText(err, t("common.error"))
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose} labelledBy="customer-dialog-title">
      <form onSubmit={submit} className="space-y-4">
        <h2 id="customer-dialog-title" className="text-lg font-medium text-ink-primary">
          {editing ? t("customers.editCustomer") : t("customers.addCustomer")}
        </h2>
        <Field label={t("customers.email")}>
          <input
            type="email"
            required
            autoFocus={!editing}
            disabled={!!editing}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className={inputCls}
          />
        </Field>
        <Field label={t("customers.name")}>
          <input
            type="text"
            autoFocus={!!editing}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputCls}
            maxLength={160}
          />
        </Field>
        {orgs.length > 0 && (
          <Field label={t("customers.org")}>
            <select value={orgId} onChange={(e) => setOrgId(e.target.value)} className={inputCls}>
              <option value="">{t("customers.noOrg")}</option>
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        {!editing && (
          <label className="flex items-start gap-2 text-ui-sm text-ink-secondary cursor-pointer">
            <input
              type="checkbox"
              checked={invite}
              onChange={(e) => setInvite(e.target.checked)}
              className="mt-0.5 accent-[rgb(var(--accent))]"
            />
            <span>
              {t("customers.inviteNow")}
              {!mailConfigured && (
                <span className="block text-ui-xs text-ink-tertiary">{t("customers.inviteNoMail")}</span>
              )}
            </span>
          </label>
        )}
        {error && <p className="text-ui-sm text-semantic-danger">{error}</p>}
        <DialogActions>
          <Button variant="ghost" size="sm" type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" size="sm" type="submit" disabled={busy}>
            {editing ? t("common.save") : t("customers.create")}
          </Button>
        </DialogActions>
      </form>
    </Modal>
  );
}

function OrgDialog({
  state,
  onClose,
  onSaved,
}: {
  state: { mode: "create" } | { mode: "edit"; org: CustomerOrg };
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const t = useT();
  const errText = useErrorText();
  const editing = state.mode === "edit" ? state.org : null;
  const [name, setName] = useState(editing?.name ?? "");
  const [note, setNote] = useState(editing?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (editing) await api.updateCustomerOrg(editing.id, { name: name.trim(), note: note.trim() || null });
      else await api.createCustomerOrg({ name: name.trim(), note: note.trim() || null });
      await onSaved();
    } catch (err) {
      setError(errText(err, t("common.error")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose} labelledBy="org-dialog-title">
      <form onSubmit={submit} className="space-y-4">
        <h2 id="org-dialog-title" className="text-lg font-medium text-ink-primary">
          {editing ? t("customers.editOrg") : t("customers.addOrg")}
        </h2>
        <Field label={t("customers.orgName")}>
          <input
            type="text"
            required
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputCls}
            maxLength={160}
          />
        </Field>
        <Field label={t("customers.orgNote")} hint={t("customers.orgNoteHint")}>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            className={`${inputCls} h-auto py-2`}
            maxLength={2000}
          />
        </Field>
        {error && <p className="text-ui-sm text-semantic-danger">{error}</p>}
        <DialogActions>
          <Button variant="ghost" size="sm" type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" size="sm" type="submit" disabled={busy || !name.trim()}>
            {editing ? t("common.save") : t("customers.create")}
          </Button>
        </DialogActions>
      </form>
    </Modal>
  );
}

function GrantDialog({
  subject,
  subjectName,
  pages,
  existing,
  onClose,
  onAdded,
}: {
  subject: Subject;
  subjectName: string;
  pages: StudioLandingPageListItem[] | null;
  existing: CustomerGrant[];
  onClose: () => void;
  onAdded: (g: CustomerGrant) => void;
}) {
  const t = useT();
  const pagesOn = pages !== null && pages.length > 0;
  const [tab, setTab] = useState<"galleries" | "folders" | "pages">("galleries");
  const [error, setError] = useState<string | null>(null);
  const [granted, setGranted] = useState<CustomerGrant[]>(existing);

  function added(g: CustomerGrant) {
    setGranted((prev) => [...prev, g]);
    onAdded(g);
  }
  const subjectRef =
    subject.kind === "customer" ? { customerId: subject.id } : { orgId: subject.id };

  return (
    <Modal onClose={onClose} labelledBy="grant-dialog-title">
      <h2 id="grant-dialog-title" className="text-lg font-medium text-ink-primary">
        {t("customers.grantTitle", { name: subjectName })}
      </h2>
      <p className="text-ui-sm text-ink-tertiary mt-1">{t("customers.grantDesc")}</p>

      <div role="tablist" className="mt-4 inline-flex rounded-md border border-line-subtle p-0.5 bg-surface-sunken">
        {(["galleries", "folders", "pages"] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            onClick={() => setTab(k)}
            className={`h-7 px-3 rounded text-ui-sm transition-colors duration-motion ${
              tab === k
                ? "bg-surface-raised text-ink-primary shadow-sm"
                : "text-ink-tertiary hover:text-ink-secondary"
            }`}
          >
            {k === "galleries"
              ? t("customers.tabGalleries")
              : k === "folders"
                ? t("customers.tabFolders")
                : t("customers.tabPages")}
          </button>
        ))}
      </div>

      {tab === "galleries" ? (
        <GalleryGrantPicker
          subjectRef={subjectRef}
          subjectName={subjectName}
          granted={granted}
          onAdded={added}
          onError={setError}
        />
      ) : tab === "folders" ? (
        <FolderGrantPicker
          subjectRef={subjectRef}
          granted={granted}
          onAdded={added}
          onError={setError}
        />
      ) : pagesOn ? (
        <PageGrantPicker
          pages={pages!}
          subjectRef={subjectRef}
          granted={granted}
          onAdded={added}
          onError={setError}
        />
      ) : (
        <p className="mt-4 text-ui-sm text-ink-tertiary">
          {t("customers.noPagesHint")}{" "}
          <Link href="/studio/pages" className="text-accent hover:underline">
            {t("customers.toPages")}
          </Link>
        </p>
      )}

      {error && <p className="mt-2 text-sm text-semantic-danger">{error}</p>}
      <DialogActions>
        <Button variant="primary" size="sm" onClick={onClose}>
          {t("common.done")}
        </Button>
      </DialogActions>
    </Modal>
  );
}

type SubjectRef = { customerId: string } | { orgId: string };

function GrantedMark() {
  const t = useT();
  return (
    <span className="inline-flex items-center gap-1 text-xs text-semantic-success shrink-0">
      <CheckIcon className="w-3.5 h-3.5" strokeWidth={2.5} />
      {t("customers.granted")}
    </span>
  );
}

function PageGrantPicker({
  pages,
  subjectRef,
  granted,
  onAdded,
  onError,
}: {
  pages: StudioLandingPageListItem[];
  subjectRef: SubjectRef;
  granted: CustomerGrant[];
  onAdded: (g: CustomerGrant) => void;
  onError: (e: string | null) => void;
}) {
  const t = useT();
  const errText = useErrorText();
  const [busyId, setBusyId] = useState<string | null>(null);
  const done = useMemo(() => new Set(granted.map((g) => g.landingPage?.id)), [granted]);

  async function add(pageId: string) {
    setBusyId(pageId);
    onError(null);
    try {
      const { grant } = await api.addCustomerGrant({ landingPageId: pageId, ...subjectRef });
      onAdded(grant);
    } catch (err) {
      onError(errText(err, t("common.error")));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <ul className="mt-3 max-h-80 overflow-y-auto divide-y divide-line-subtle -mx-1 px-1">
      {pages.map((p) => (
        <li key={p.id} className="flex items-center gap-3 py-2">
          <div className="min-w-0 flex-1">
            <div className="text-sm truncate text-ink-primary">{p.title}</div>
            <div className="text-xs text-ink-tertiary">
              {t(p.galleryCount === 1 ? "customers.pageGalleriesOne" : "customers.pageGalleriesMany", { count: p.galleryCount })}
            </div>
          </div>
          {done.has(p.id) ? (
            <GrantedMark />
          ) : (
            <Button size="sm" onClick={() => add(p.id)} disabled={busyId !== null}>
              {t("customers.grant")}
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Ordner zuordnen: der Kunde sieht alles darin, auch Unterordner und
 * Galerien, die später dazukommen. Öffnet er eine Galerie daraus zum ersten
 * Mal, entsteht ein Zugang mit den hier gewählten Rechten.
 */
function FolderGrantPicker({
  subjectRef,
  granted,
  onAdded,
  onError,
}: {
  subjectRef: SubjectRef;
  granted: CustomerGrant[];
  onAdded: (g: CustomerGrant) => void;
  onError: (e: string | null) => void;
}) {
  const t = useT();
  const errText = useErrorText();
  const [folders, setFolders] = useState<GalleryFolder[] | null>(null);
  const [rights, setRights] = useState({ canDownload: true, canSelect: true, canComment: true });
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    api
      .listFolders()
      .then((r) => setFolders(r.folders))
      .catch(() => setFolders([]));
  }, []);

  const done = useMemo(() => new Set(granted.map((g) => g.folder?.id).filter(Boolean)), [granted]);

  // Baum in Lesereihenfolge, mit Tiefe für die Einrückung.
  const rows = useMemo(() => {
    if (!folders) return [];
    const byParent = new Map<string | null, GalleryFolder[]>();
    for (const f of folders) {
      const k = f.parentId && folders.some((x) => x.id === f.parentId) ? f.parentId : null;
      byParent.set(k, [...(byParent.get(k) ?? []), f]);
    }
    const out: Array<{ f: GalleryFolder; depth: number; coveredBy: boolean }> = [];
    const walk = (parent: string | null, depth: number, covered: boolean) => {
      const kids = (byParent.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name));
      for (const f of kids) {
        out.push({ f, depth, coveredBy: covered });
        if (depth < 32) walk(f.id, depth + 1, covered || done.has(f.id));
      }
    };
    walk(null, 0, false);
    return out;
  }, [folders, done]);

  async function add(folderId: string) {
    setBusy(folderId);
    onError(null);
    try {
      const { grant } = await api.addCustomerGrant({ folderId, ...rights, ...subjectRef });
      onAdded(grant);
    } catch (err) {
      onError(errText(err, t("common.error")));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-3">
      <fieldset className="rounded-md border border-line-subtle px-3 py-2.5">
        <legend className="px-1 text-ui-xs text-ink-secondary">{t("customers.folderRights")}</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-1.5">
          {(
            [
              ["canDownload", "customers.rightDownload"],
              ["canSelect", "customers.rightSelect"],
              ["canComment", "customers.rightComment"],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="inline-flex items-center gap-2 text-ui-sm text-ink-primary cursor-pointer">
              <input
                type="checkbox"
                checked={rights[k]}
                onChange={(e) => setRights((r) => ({ ...r, [k]: e.target.checked }))}
                className="accent-[rgb(var(--accent))]"
              />
              {t(label)}
            </label>
          ))}
        </div>
        <p className="text-ui-xs text-ink-tertiary mt-1.5">{t("customers.folderRightsHint")}</p>
      </fieldset>
      <ul className="mt-3 max-h-72 overflow-y-auto divide-y divide-line-subtle -mx-1 px-1">
        {folders === null ? (
          <li className="py-3 text-ui-sm text-ink-tertiary">{t("common.loading")}</li>
        ) : rows.length === 0 ? (
          <li className="py-3 text-ui-sm text-ink-tertiary">{t("customers.noFolders")}</li>
        ) : (
          rows.map(({ f, depth, coveredBy }) => (
            <li key={f.id} className="flex items-center gap-3 py-1.5" style={{ paddingLeft: depth * 18 }}>
              <span className="text-ink-tertiary"><FolderIcon /></span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm truncate text-ink-primary">{f.name}</span>
                <span className="block text-xs text-ink-tertiary">
                  {t(f.totalGalleryCount === 1 ? "customers.pageGalleriesOne" : "customers.pageGalleriesMany", {
                    count: f.totalGalleryCount,
                  })}
                </span>
              </span>
              {done.has(f.id) ? (
                <GrantedMark />
              ) : coveredBy ? (
                <span className="text-xs text-ink-tertiary shrink-0">{t("customers.coveredByParent")}</span>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => add(f.id)} disabled={busy !== null}>
                  {t("customers.grant")}
                </Button>
              )}
            </li>
          ))
        )}
      </ul>
    </div>
  );
}

/**
 * Galerie zuordnen: Galerie suchen, dann einen vorhandenen persönlichen
 * Zugang wählen (gemeinsame Auswahl mit allen, die ihn nutzen) oder einen
 * neuen Zugang nur für diesen Kunden bzw. diese Firma anlegen.
 */
function GalleryGrantPicker({
  subjectRef,
  subjectName,
  granted,
  onAdded,
  onError,
}: {
  subjectRef: SubjectRef;
  subjectName: string;
  granted: CustomerGrant[];
  onAdded: (g: CustomerGrant) => void;
  onError: (e: string | null) => void;
}) {
  const t = useT();
  const errText = useErrorText();
  const [galleries, setGalleries] = useState<Gallery[] | null>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [accesses, setAccesses] = useState<Record<string, GalleryAccess[]>>({});
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    api
      .listGalleries()
      .then((r) => setGalleries(r.galleries.filter((g) => g.status !== "archived")))
      .catch(() => setGalleries([]));
  }, []);

  const grantedAccess = useMemo(
    () => new Set(granted.map((g) => g.galleryAccess?.id).filter(Boolean)),
    [granted]
  );
  const grantedGallery = useMemo(
    () => new Set(granted.map((g) => g.galleryAccess?.gallery.id).filter(Boolean)),
    [granted]
  );

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = galleries ?? [];
    return (q ? list.filter((g) => g.title.toLowerCase().includes(q)) : list).slice(0, 50);
  }, [galleries, query]);

  async function toggle(g: Gallery) {
    if (open === g.id) return setOpen(null);
    setOpen(g.id);
    if (!accesses[g.id]) {
      try {
        const r = await api.listAccesses(g.id);
        setAccesses((prev) => ({ ...prev, [g.id]: r.accesses }));
      } catch (err) {
        onError(errText(err, t("common.error")));
      }
    }
  }

  async function add(key: string, input: { galleryAccessId: string } | { galleryId: string }) {
    setBusy(key);
    onError(null);
    try {
      const { grant } = await api.addCustomerGrant({ ...input, ...subjectRef });
      onAdded(grant);
      if ("galleryId" in input && grant.galleryAccess) {
        // Den neu angelegten Zugang gleich in der Liste zeigen.
        const ga = grant.galleryAccess;
        setAccesses((prev) => ({
          ...prev,
          [input.galleryId]: [
            { id: ga.id, label: ga.label } as GalleryAccess,
            ...(prev[input.galleryId] ?? []),
          ],
        }));
      }
    } catch (err) {
      onError(errText(err, t("common.error")));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-3">
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("customers.searchGalleries")}
        aria-label={t("customers.searchGalleries")}
        className={inputCls}
      />
      <ul className="mt-2 max-h-80 overflow-y-auto divide-y divide-line-subtle -mx-1 px-1">
        {galleries === null ? (
          <li className="py-3 text-ui-sm text-ink-tertiary">{t("common.loading")}</li>
        ) : shown.length === 0 ? (
          <li className="py-3 text-ui-sm text-ink-tertiary">{t("customers.noGalleries")}</li>
        ) : (
          shown.map((g) => {
            const isOpen = open === g.id;
            const list = accesses[g.id];
            return (
              <li key={g.id} className="py-1">
                <button
                  type="button"
                  onClick={() => toggle(g)}
                  aria-expanded={isOpen}
                  className="w-full flex items-center gap-3 py-1.5 text-left rounded hover:bg-black/[0.03] dark:hover:bg-white/[0.03]"
                >
                  <svg viewBox="0 0 16 16" className={`w-3.5 h-3.5 shrink-0 text-ink-tertiary transition-transform duration-motion ${isOpen ? "rotate-90" : ""}`} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M6 3l5 5-5 5" />
                  </svg>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm truncate text-ink-primary">{g.title}</span>
                    {g.status !== "live" && (
                      <span className="block text-xs text-ink-tertiary">{t("customers.galleryNotLive")}</span>
                    )}
                  </span>
                  {grantedGallery.has(g.id) && <GrantedMark />}
                </button>
                {isOpen && (
                  <div className="ml-6 mb-2 mt-1 space-y-1">
                    {list === undefined ? (
                      <p className="text-ui-xs text-ink-tertiary py-1">{t("common.loading")}</p>
                    ) : (
                      list.map((a) => (
                        <div key={a.id} className="flex items-center gap-3 py-1">
                          <span className="min-w-0 flex-1 text-ui-sm text-ink-secondary truncate">
                            {t("customers.existingAccess", { label: a.label })}
                          </span>
                          {grantedAccess.has(a.id) ? (
                            <GrantedMark />
                          ) : (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => add(a.id, { galleryAccessId: a.id })}
                              disabled={busy !== null}
                            >
                              {t("customers.grant")}
                            </Button>
                          )}
                        </div>
                      ))
                    )}
                    {list !== undefined && (
                      <div className="flex items-center gap-3 pt-1">
                        <span className="min-w-0 flex-1 text-ui-xs text-ink-tertiary">
                          {t("customers.newAccessHint")}
                        </span>
                        <Button
                          size="sm"
                          onClick={() => add(`new:${g.id}`, { galleryId: g.id })}
                          disabled={busy !== null}
                        >
                          {t("customers.newAccess", { name: subjectName })}
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}

function LinkDialog({ email, url, onClose }: { email: string; url: string; onClose: () => void }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  }
  return (
    <Modal onClose={onClose}>
      <h2 className="text-lg font-medium text-ink-primary">{t("customers.linkTitle")}</h2>
      <p className="text-ui-sm text-ink-secondary mt-2">{t("customers.linkBody", { email })}</p>
      <div className="mt-3 rounded bg-surface-sunken border border-line-subtle px-3 py-2 font-mono text-ui-xs text-ink-primary break-all">
        {url}
      </div>
      <DialogActions>
        <Button variant="ghost" size="sm" onClick={onClose}>
          {t("common.close")}
        </Button>
        <Button variant="primary" size="sm" onClick={copy}>
          {copied ? t("customers.copied") : t("customers.copyLink")}
        </Button>
      </DialogActions>
    </Modal>
  );
}

function Switch({
  checked,
  disabled,
  onChange,
  label,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-motion disabled:opacity-50 ${
        checked ? "bg-accent" : "bg-line-strong"
      }`}
    >
      <span
        className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform duration-motion ${
          checked ? "translate-x-[22px]" : "translate-x-0.5"
        }`}
      />
    </button>
  );
}

function OrgIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-5 h-5 mt-0.5 text-ink-tertiary shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16" />
      <path d="M15 10h4a1 1 0 0 1 1 1v10" />
      <path d="M3 21h18M8 8h3M8 12h3M8 16h3" />
    </svg>
  );
}

function folderRightsText(
  t: ReturnType<typeof useT>,
  g: CustomerGrant
): string {
  const rights = [
    g.canDownload ? t("customers.rightDownload") : null,
    g.canSelect ? t("customers.rightSelect") : null,
    g.canComment ? t("customers.rightComment") : null,
  ].filter(Boolean);
  return t("customers.folderChipTitle", {
    rights: rights.length ? rights.join(", ") : t("customers.rightsViewOnly"),
  });
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function GalleryIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="9" cy="10" r="1.75" />
      <path d="m21 16-5-5-9 9" />
    </svg>
  );
}

function PageIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M3 9h18" />
    </svg>
  );
}

const inputCls =
  "w-full h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle hover:border-line-strong focus:border-accent text-ui text-ink-primary focus:outline-none transition-colors duration-motion disabled:opacity-50";

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <label className="text-ui-xs text-ink-secondary block">{label}</label>
      {children}
      {hint && <p className="text-ui-xs text-ink-tertiary">{hint}</p>}
    </div>
  );
}
