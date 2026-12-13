"use client";

/**
 * Kunden an einem persönlichen Zugang (#100, Teil 2).
 *
 * Ein Zugang kann Kundenkonten oder Firmen zugeordnet werden. Angemeldete
 * Kunden öffnen die Galerie dann über ihr Portal, ohne Link und Passwort,
 * und arbeiten mit der Auswahl dieses Zugangs. Kunden, deren E-Mail am
 * Zugang hinterlegt ist, stehen als Vorschlag oben.
 */
import { useMemo, useState } from "react";

import { api, type CustomerGrant, type CustomerPick, type GalleryAccess } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useErrorText } from "@/lib/error-i18n";

export function AccessCustomers({
  access,
  grants,
  pick,
  onAdded,
  onRemoved,
}: {
  access: GalleryAccess;
  /** Grants of this access only. */
  grants: CustomerGrant[];
  pick: CustomerPick;
  onAdded: (g: CustomerGrant) => void;
  onRemoved: (id: string) => void;
}) {
  const t = useT();
  const errText = useErrorText();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const options = useMemo(() => {
    const taken = new Set(grants.map((g) => g.customerId ?? g.orgId));
    const mails = new Set(access.emails.map((e) => e.toLowerCase()));
    const customers = pick.customers.filter((c) => !taken.has(c.id));
    const suggested = customers.filter((c) => mails.has(c.email.toLowerCase()));
    // Firmen der vorgeschlagenen Kontakte passen ebenfalls.
    const suggestedOrgs = new Set(suggested.map((c) => c.orgId).filter(Boolean));
    return {
      suggested,
      suggestedOrgs: pick.orgs.filter((o) => !taken.has(o.id) && suggestedOrgs.has(o.id)),
      orgs: pick.orgs.filter((o) => !taken.has(o.id) && !suggestedOrgs.has(o.id)),
      customers: customers.filter((c) => !mails.has(c.email.toLowerCase())),
    };
  }, [grants, pick, access.emails]);

  const nothingLeft =
    options.suggested.length +
      options.suggestedOrgs.length +
      options.orgs.length +
      options.customers.length ===
    0;

  async function add(value: string) {
    if (!value) return;
    const [kind, id] = value.split(":");
    setBusy(true);
    setError(null);
    try {
      const { grant } = await api.addCustomerGrant({
        galleryAccessId: access.id,
        ...(kind === "org" ? { orgId: id } : { customerId: id }),
      });
      onAdded(grant);
      setAdding(false);
    } catch (err) {
      setError(errText(err, t("common.error")));
    } finally {
      setBusy(false);
    }
  }

  async function remove(g: CustomerGrant) {
    setError(null);
    try {
      await api.removeCustomerGrant(g.id);
      onRemoved(g.id);
    } catch (err) {
      setError(errText(err, t("common.error")));
    }
  }

  const customerLabel = (c: { name: string | null; email: string }) =>
    c.name ? `${c.name} (${c.email})` : c.email;

  if (grants.length === 0 && nothingLeft) return null;

  return (
    <div className="flex items-center gap-1.5 flex-wrap text-xs pt-0.5">
      <span className="text-ink-tertiary">{t("share.customers")}</span>
      {grants.map((g) => (
        <span
          key={g.id}
          title={
            g.viaFolderGrant
              ? t("share.viaFolder", { folder: g.viaFolderGrant.folder?.name ?? "" })
              : undefined
          }
          className={`inline-flex items-center gap-1 h-6 pl-2 rounded-xs bg-surface-sunken border border-line-subtle text-ink-secondary ${
            g.viaFolderGrant ? "pr-2" : "pr-1"
          }`}
        >
          {g.org ? <OrgGlyph /> : <PersonGlyph />}
          <span className="truncate max-w-[180px]">
            {g.org ? g.org.name : g.customer?.name ?? g.customer?.email}
          </span>
          {g.viaFolderGrant ? (
            // Kommt aus einer Ordner-Zuordnung: Entfernen hier wäre
            // wirkungslos (der Ordner gibt den Zugang beim nächsten
            // Öffnen wieder) — geändert wird das am Kunden.
            <span className="inline-flex items-center gap-1 text-ink-tertiary ml-0.5 pl-1.5 border-l border-line-subtle">
              <FolderGlyph />
              <span className="truncate max-w-[120px]">{g.viaFolderGrant.folder?.name}</span>
            </span>
          ) : (
          <button
            type="button"
            onClick={() => remove(g)}
            aria-label={t("customers.removeGrant")}
            title={t("customers.removeGrant")}
            className="w-4 h-4 inline-flex items-center justify-center rounded-xs hover:bg-black/10 dark:hover:bg-white/10"
          >
            <svg viewBox="0 0 16 16" className="w-2.5 h-2.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
          )}
        </span>
      ))}
      {!nothingLeft &&
        (adding ? (
          <select
            autoFocus
            disabled={busy}
            defaultValue=""
            onChange={(e) => void add(e.target.value)}
            onBlur={() => !busy && setAdding(false)}
            aria-label={t("share.addCustomer")}
            className="h-6 max-w-[260px] rounded-xs border border-line-subtle bg-surface-sunken px-1.5 text-xs text-ink-primary focus:outline-none focus:border-accent"
          >
            <option value="">{t("share.chooseCustomer")}</option>
            {(options.suggested.length > 0 || options.suggestedOrgs.length > 0) && (
              <optgroup label={t("share.suggested")}>
                {options.suggestedOrgs.map((o) => (
                  <option key={o.id} value={`org:${o.id}`}>{o.name}</option>
                ))}
                {options.suggested.map((c) => (
                  <option key={c.id} value={`customer:${c.id}`}>{customerLabel(c)}</option>
                ))}
              </optgroup>
            )}
            {options.orgs.length > 0 && (
              <optgroup label={t("pages.customersOrgs")}>
                {options.orgs.map((o) => (
                  <option key={o.id} value={`org:${o.id}`}>{o.name}</option>
                ))}
              </optgroup>
            )}
            {options.customers.length > 0 && (
              <optgroup label={t("pages.customersPeople")}>
                {options.customers.map((c) => (
                  <option key={c.id} value={`customer:${c.id}`}>{customerLabel(c)}</option>
                ))}
              </optgroup>
            )}
          </select>
        ) : (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="inline-flex items-center gap-1 h-6 px-2 rounded-xs text-ink-tertiary hover:text-ink-secondary border border-dashed border-line-subtle hover:border-line-strong transition-colors duration-motion"
          >
            <svg viewBox="0 0 16 16" className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M8 3v10M3 8h10" />
            </svg>
            {t("share.addCustomer")}
          </button>
        ))}
      {error && <span className="text-semantic-danger">{error}</span>}
    </div>
  );
}

function FolderGlyph() {
  return (
    <svg viewBox="0 0 24 24" className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function OrgGlyph() {
  return (
    <svg viewBox="0 0 24 24" className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16" />
      <path d="M15 10h4a1 1 0 0 1 1 1v10M3 21h18" />
    </svg>
  );
}

function PersonGlyph() {
  return (
    <svg viewBox="0 0 24 24" className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </svg>
  );
}
