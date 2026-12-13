"use client";

/**
 * Seiten-Editor: „Kunden mit Zugriff“ (#100).
 *
 * Welche Kundenkonten (einzelne Kontakte oder ganze Firmen) diese Seite
 * im Portal sehen. Bei einer Seite mit Passwort brauchen zugeordnete,
 * angemeldete Kunden kein Passwort. Nur sichtbar, wenn Kundenkonten im
 * Studio eingeschaltet sind.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";

import {
  api,
  type CustomerAccount,
  type CustomerGrant,
  type CustomerOrg,
} from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useErrorText } from "@/lib/error-i18n";
import { Button } from "@/components/ui";

const SECTION = "rounded-lg border border-line-subtle bg-surface-raised p-4 space-y-3";

export function LandingPageCustomers({ pageId }: { pageId: string }) {
  const t = useT();
  const errText = useErrorText();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [grants, setGrants] = useState<CustomerGrant[]>([]);
  const [orgs, setOrgs] = useState<CustomerOrg[]>([]);
  const [customers, setCustomers] = useState<CustomerAccount[]>([]);
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api.getCustomerSettings();
      setEnabled(s.enabled);
      if (!s.enabled) return;
      const [g, list] = await Promise.all([
        api.listPageCustomerGrants(pageId),
        api.listCustomers(),
      ]);
      setGrants(g.grants);
      setOrgs(list.orgs);
      setCustomers(list.customers);
    } catch {
      setEnabled(false);
    }
  }, [pageId]);

  useEffect(() => {
    void load();
  }, [load]);

  const options = useMemo(() => {
    const taken = new Set(grants.map((g) => g.orgId ?? g.customerId));
    return {
      orgs: orgs.filter((o) => !taken.has(o.id)),
      customers: customers.filter((c) => c.status === "active" && !taken.has(c.id)),
    };
  }, [grants, orgs, customers]);

  if (!enabled) return null;

  async function add() {
    if (!choice) return;
    const [kind, id] = choice.split(":");
    setBusy(true);
    setError(null);
    try {
      await api.addCustomerGrant({
        landingPageId: pageId,
        ...(kind === "org" ? { orgId: id } : { customerId: id }),
      });
      setChoice("");
      await load();
    } catch (err) {
      setError(errText(err, t("common.error")));
    } finally {
      setBusy(false);
    }
  }

  async function remove(g: CustomerGrant) {
    try {
      await api.removeCustomerGrant(g.id);
      setGrants((prev) => prev.filter((x) => x.id !== g.id));
    } catch (err) {
      setError(errText(err, t("common.error")));
    }
  }

  const nothingToAdd = options.orgs.length === 0 && options.customers.length === 0;

  return (
    <section className={SECTION}>
      <div>
        <h2 className="text-sm font-medium">{t("pages.customersHeading")}</h2>
        <p className="text-xs text-ink-tertiary mt-1 leading-relaxed">{t("pages.customersDesc")}</p>
      </div>

      {grants.length > 0 && (
        <ul className="divide-y divide-line-subtle rounded-md border border-line-subtle">
          {grants.map((g) => (
            <li key={g.id} className="flex items-center gap-3 px-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="block text-sm truncate">
                  {g.org ? g.org.name : g.customer?.name ?? g.customer?.email}
                </span>
                <span className="block text-xs text-ink-tertiary truncate">
                  {g.org ? t("pages.customersOrgLabel") : g.customer?.name ? g.customer.email : t("pages.customersPersonLabel")}
                </span>
              </span>
              <Button variant="ghost" size="sm" onClick={() => remove(g)}>
                {t("pages.remove")}
              </Button>
            </li>
          ))}
        </ul>
      )}

      {customers.length === 0 && orgs.length === 0 ? (
        <p className="text-xs text-ink-tertiary">
          {t("pages.customersNone")}{" "}
          <Link href="/studio/customers" className="text-accent hover:underline">
            {t("pages.customersManage")}
          </Link>
        </p>
      ) : (
        !nothingToAdd && (
          <div className="flex items-center gap-2">
            <select
              value={choice}
              onChange={(e) => setChoice(e.target.value)}
              aria-label={t("pages.customersAdd")}
              className="flex-1 min-w-0 h-8 px-2.5 rounded bg-surface-sunken border border-line-subtle hover:border-line-strong focus:border-accent text-sm text-ink-primary focus:outline-none"
            >
              <option value="">{t("pages.customersChoose")}</option>
              {options.orgs.length > 0 && (
                <optgroup label={t("pages.customersOrgs")}>
                  {options.orgs.map((o) => (
                    <option key={o.id} value={`org:${o.id}`}>
                      {o.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {options.customers.length > 0 && (
                <optgroup label={t("pages.customersPeople")}>
                  {options.customers.map((c) => (
                    <option key={c.id} value={`customer:${c.id}`}>
                      {c.name ? `${c.name} (${c.email})` : c.email}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <Button size="sm" onClick={add} disabled={!choice || busy}>
              {t("pages.customersAdd")}
            </Button>
          </div>
        )
      )}
      {error && <p className="text-xs text-semantic-danger">{error}</p>}
    </section>
  );
}
