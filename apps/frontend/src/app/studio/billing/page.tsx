"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  api,
  ApiError,
  type BillingUsage,
  type BillingPlan,
  type BillingPlansResponse,
  type BillingSubscriptionInfo,
  type AccountStorage,
} from "@/lib/api";
import { PageHeader } from "@/components/studio/PageHeader";
import { StoragePackCard } from "@/components/studio/StoragePackCard";
import { useT, useFormat} from "@/lib/i18n";
import { Button, Card } from "@/components/ui";
import { useCatalogText } from "@/lib/catalog-i18n";
import { useErrorText } from "@/lib/error-i18n";
import { useBillingOnly } from "@/components/studio/BillingOnlyContext";
import { checkoutWait, isPlanBooked, mustPayFirst } from "@/lib/billing-only";

/**
 * Plan & Speicher — Studio-Seite zum aktuellen Plan, Verbrauch und
 * den Limits.
 *
 * Sprint 1: rein read-only. Zeigt die Daten an. Der Upgrade-/Downgrade-
 * Button führt heute noch nirgendwohin (Stripe-Checkout-Integration
 * kommt in Sprint 2).
 */
export default function BillingPage() {
  const errText = useErrorText();
  const ct = useCatalogText();
  const fmt = useFormat();
  const t = useT();
  const [usage, setUsage] = useState<BillingUsage | null>(null);
  // Self-Hosted-Modus (BILLING_ENABLED=false): statt Plänen zeigen wir
  // eine Info-Karte + den Speicherverbrauch (GitHub-Feedback: vorher
  // lief die Seite in "Route not found").
  const [selfHosted, setSelfHosted] = useState(false);
  const [storage, setStorage] = useState<AccountStorage | null>(null);
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [taxInclusive, setTaxInclusive] = useState(false);
  const [storageAddon, setStorageAddon] = useState<
    BillingPlansResponse["storageAddon"] | null
  >(null);
  const [sub, setSub] = useState<BillingSubscriptionInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  // UI-Zustand für monatlich/jährlich-Toggle in der Plan-Auswahl.
  // Initial vom Server (existing Subscription) oder Default monthly.
  const [interval, setInterval] = useState<"monthly" | "yearly">("monthly");
  // busy-State für die Action-Buttons (Plan-Wechsel + Portal). Wir
  // disablen während Stripe-Calls laufen, sonst doppelte Checkouts.
  const [busyAction, setBusyAction] = useState<string | null>(null);
  // Bestätigungs-Modal fürs Trial-Sofort-Beenden. In-Page-Modal, weil
  // window.confirm auf manchen Geräten (iPad) still blockiert wird.
  const [showEndTrial, setShowEndTrial] = useState(false);
  const router = useRouter();
  // Suspended by billing: this is the only page the owner can open.
  const billingOnly = useBillingOnly();
  const paymentPending = useReactivation(billingOnly);

  const load = useCallback(async () => {
    try {
      // Erst fragen, wie die Instanz läuft — self-hosted ohne Billing hat
      // die /billing/*-Routen gar nicht registriert.
      const info = await api.getInstanceInfo();
      if (!info.billingEnabled) {
        setSelfHosted(true);
        setStorage(await api.getAccountStorage());
        return;
      }
      // Subscription-Get ist optional — wenn der Tenant noch keine hat
      // (alte Self-Host-Installation ohne Billing), bleibt sub null.
      const [u, p, s] = await Promise.all([
        api.getBillingUsage(),
        api.getBillingPlans(),
        api.getBillingSubscription().catch(() => null),
      ]);
      setUsage(u);
      setPlans(p.plans);
      setTaxInclusive(p.taxInclusive);
      setStorageAddon(p.storageAddon);
      setSub(s);
      if (s?.billingInterval === "yearly" || s?.billingInterval === "monthly") {
        setInterval(s.billingInterval);
      }
    } catch (e) {
      // From the link in a mail, without a session.
      if (e instanceof ApiError && e.status === 401) {
        router.replace("/login");
        return;
      }
      setErr(errText(e, t("common.error")));
    } finally {
      setLoading(false);
    }
  }, []);

  /** Plan-Wechsel oder erstmaliges Abo. Backend entscheidet ob in-place-
   * Update (existing sub) oder Checkout-Session. */
  const handleSelectPlan = useCallback(
    async (planSlug: "solo" | "studio" | "pro") => {
      setBusyAction(`plan:${planSlug}`);
      try {
        const result = await api.startSubscription({
          plan: planSlug,
          interval,
        });
        if ("checkoutUrl" in result) {
          window.location.href = result.checkoutUrl;
        } else {
          // upgraded === true. Page reloaden um den neuen Plan zu sehen.
          window.location.reload();
        }
      } catch (e) {
        setErr(errText(e, "Plan-Wechsel fehlgeschlagen"));
        setBusyAction(null);
      }
    },
    [interval]
  );

  const handleOpenPortal = useCallback(async () => {
    setBusyAction("portal");
    try {
      const { portalUrl } = await api.startBillingPortal(
        window.location.pathname
      );
      window.location.href = portalUrl;
    } catch (e) {
      setErr(errText(e, t("billing.portalFailed")));
      setBusyAction(null);
    }
  }, []);

  /** Beendet die laufende Trial sofort → Stripe bucht die erste Zahlung
   * umgehend ab. Nach Erfolg reloaden wir, damit der neue Status (active)
   * und die verschwundene Trial-Anzeige sichtbar werden. */
  const handleEndTrial = useCallback(async () => {
    setBusyAction("endTrial");
    try {
      await api.endTrialNow();
      window.location.reload();
    } catch (e) {
      setErr(errText(e, t("billing.startNowFailed")));
      setBusyAction(null);
      setShowEndTrial(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <>
        <PageHeader breadcrumb={[{ label: t("nav.studio"), href: "/studio" }, { label: t("billing.title") }]} title={t("billing.title")} />
        <div className="px-6 sm:px-8 lg:px-12 py-6 text-ui-sm text-ink-tertiary">{t("common.loading")}</div>
      </>
    );
  }

  if (selfHosted) {
    const fmt = (b: number): string => {
      if (b < 1024) return `${b} B`;
      const units = ["KB", "MB", "GB", "TB"];
      let v = b;
      let i = -1;
      do {
        v /= 1024;
        i++;
      } while (v >= 1024 && i < units.length - 1);
      return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
    };
    return (
      <>
        <PageHeader breadcrumb={[{ label: t("nav.studio"), href: "/studio" }, { label: t("billing.title") }]} title={t("billing.title")} />
        <div className="px-6 sm:px-8 lg:px-12 py-6 space-y-4 max-w-3xl">
          <Card className="p-5">
            <h2 className="text-ui-md font-semibold mb-1">
              {t("billing.selfHostedTitle")}
            </h2>
            <p className="text-ui-sm text-ink-secondary">
              {t("billing.selfHostedInfo")}
            </p>
          </Card>
          {storage && (
            <Card className="p-5">
              <h3 className="text-ui-sm font-semibold mb-3">
                {t("billing.storageUsed")}
              </h3>
              <div className="text-2xl font-semibold mb-3">
                {fmt(storage.totalBytes)}
              </div>
              <dl className="text-ui-sm text-ink-secondary space-y-1">
                <div className="flex justify-between gap-4">
                  <dt>{t("billing.storageOriginals")}</dt>
                  <dd className="tabular-nums">{fmt(storage.originalsBytes)}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt>{t("billing.storageRenditions")}</dt>
                  <dd className="tabular-nums">{fmt(storage.renditionsBytes)}</dd>
                </div>
              </dl>
            </Card>
          )}
        </div>
      </>
    );
  }

  // A failed action must not hide the page: the way out (another plan, the
  // Stripe portal) is on it.
  if (!usage) {
    return (
      <>
        <PageHeader breadcrumb={[{ label: t("nav.studio"), href: "/studio" }, { label: t("billing.title") }]} title={t("billing.title")} />
        <div className="px-6 sm:px-8 lg:px-12 py-6">
          <Card className="p-4 border-semantic-danger/30 bg-semantic-danger/5">
            <div className="text-semantic-danger text-ui-sm">
              {err ?? t("billing.noData")}
            </div>
          </Card>
        </div>
      </>
    );
  }

  const storageUsedBytes = BigInt(usage.storage.usedBytes);
  const storageLimitBytes = BigInt(usage.storage.limitBytes);
  const storagePct =
    Number((storageUsedBytes * 1000n) / (storageLimitBytes || 1n)) / 10;
  const galleriesPct =
    usage.plan.activeGalleries === null
      ? 0
      : (usage.galleries.active / usage.plan.activeGalleries) * 100;

  return (
    <>
      <PageHeader breadcrumb={[{ label: t("nav.studio"), href: "/studio" }, { label: t("billing.title") }]} title={t("billing.title")} />
      <div className="px-6 sm:px-8 lg:px-12 py-6 max-w-5xl space-y-6">

      {err && (
        <Card className="p-4 border-semantic-danger/30 bg-semantic-danger/5">
          <div role="alert" className="text-semantic-danger text-ui-sm">
            {err}
          </div>
        </Card>
      )}

      {billingOnly && (
        <Card className="p-5 border-semantic-danger/30 bg-semantic-danger/5">
          <div role="status">
            <div className="text-ui-md font-medium text-ink-primary">
              {t(paymentPending ? "billing.reactivationTitle" : "billing.suspendedTitle")}
            </div>
            <div className="text-ui-sm text-ink-secondary mt-1">
              {t(
                paymentPending === "slow"
                  ? "billing.reactivationSlow"
                  : paymentPending
                    ? "billing.reactivationInfo"
                    : "billing.suspendedInfo"
              )}
            </div>
          </div>
        </Card>
      )}

      {/* Banner: geplante Kündigung — User kann hier rückgängig machen */}
      {!billingOnly && sub?.cancelAtPeriodEnd && sub.currentPeriodEnd && (
        <Card className="p-5 border-amber-300 bg-amber-50">
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div>
              <div className="font-medium text-amber-900">
                {t("billing.subEndsOn", { date: new Date(sub.currentPeriodEnd).toLocaleDateString(fmt.bcp47) })}
              </div>
              <div className="text-ui-sm text-amber-800 mt-1 max-w-2xl">
                {t("billing.cancelInfo")}
              </div>
            </div>
            <button
              onClick={async () => {
                setBusyAction("reactivate");
                setErr(null);
                try {
                  await api.reactivateSubscription();
                  await load();
                } catch (e) {
                  setErr(errText(e, String(e)));
                } finally {
                  setBusyAction(null);
                }
              }}
              disabled={busyAction !== null}
              className="shrink-0 px-4 py-2 rounded-md bg-amber-600 text-white text-ui-sm font-medium hover:bg-amber-700 disabled:opacity-50"
            >
              {busyAction === "reactivate"
                ? t("billing.reactivating")
                : t("billing.continueSubscription")}
            </button>
          </div>
        </Card>
      )}

      {/* Aktueller Plan + Status */}
      <Card className="p-5">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <div className="text-ui-xs text-ink-tertiary uppercase tracking-wide">{t("billing.currentPlan")}</div>
            <div className="text-2xl font-medium text-ink-primary mt-1">
              {usage.plan.name}
            </div>
            <div className="text-ui-sm text-ink-secondary mt-1">
              {ct("Plan", usage.plan.slug ?? "", "Desc", usage.plan.description)}
            </div>
            <StatusBadge status={usage.subscriptionStatus} />
            {sub?.status === "active" &&
              sub.hasStripeId &&
              !sub.cancelAtPeriodEnd &&
              sub.currentPeriodEnd && (
                <div className="text-ui-xs text-ink-tertiary mt-2">
                  {t("billing.renewsOn", {
                    date: new Date(sub.currentPeriodEnd).toLocaleDateString(fmt.bcp47),
                  })}
                </div>
              )}
          </div>
          {usage.trialEndsAt && (
            <div className="flex flex-col items-end gap-2 text-right">
              <div className="text-ui-xs text-ink-tertiary">
                {t("billing.trialEndsOn")}
                <div className="text-ui-sm text-ink-primary font-medium">
                  {new Date(usage.trialEndsAt).toLocaleDateString(fmt.bcp47)}
                </div>
              </div>
              {!billingOnly && sub?.status === "trialing" && sub.hasStripeId && (
                <div className="flex flex-col items-end gap-1">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => setShowEndTrial(true)}
                    disabled={busyAction !== null}
                  >
                    {t("billing.startTrialNow")}
                  </Button>
                  <div className="text-ui-xs text-ink-tertiary max-w-[16rem]">
                    {t("billing.startTrialNowHint")}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </Card>

      {/* Read-only Warnung wenn Karenz Tag 30+ */}
      {!billingOnly && usage.readOnlySince && (
        <Card className="p-4 border-semantic-danger/30 bg-semantic-danger/5">
          <div className="text-semantic-danger font-medium">{t("billing.readOnlyTitle")}</div>
          <div className="text-ui-sm text-ink-secondary mt-1">
            {t("billing.readOnlyInfo")}
          </div>
        </Card>
      )}

      {/* Storage-Bar */}
      <Card className="p-5">
        <div className="flex items-baseline justify-between mb-2">
          <h3 className="text-ui-md font-medium">{t("billing.storage")}</h3>
          <div className="text-ui-xs text-ink-tertiary tabular-nums">
            {t("billing.usedOf", { used: formatBytes(storageUsedBytes), limit: formatBytes(storageLimitBytes) })}
          </div>
        </div>
        <UsageBar
          pct={storagePct}
          danger={storagePct > 95}
          warning={storagePct > 80}
        />
        <div className="grid grid-cols-2 gap-4 mt-3 text-ui-xs text-ink-tertiary">
          <div>
            {t("billing.originals")}{" "}
            <span className="text-ink-secondary tabular-nums">
              {formatBytes(BigInt(usage.storage.breakdown.originalsBytes))}
            </span>
          </div>
          <div>
            {t("billing.previews")}{" "}
            <span className="text-ink-secondary tabular-nums">
              {formatBytes(BigInt(usage.storage.breakdown.renditionsBytes))}
            </span>
          </div>
        </div>
        {usage.storageAddonGib > 0 && (
          <div className="text-ui-xs text-ink-tertiary mt-2">
            {t("billing.addonStorage", { n: usage.storageAddonGib })}
          </div>
        )}
      </Card>

      {/* Only for a paid plan: in the trial the storage would be free. */}
      {storageAddon && !billingOnly && sub?.hasStripeId && sub.status === "active" && (
        <StoragePackCard
          key={usage.storageAddonGib}
          addon={storageAddon}
          bookedGib={usage.storageAddonGib}
          yearly={sub.billingInterval === "yearly"}
          taxInclusive={taxInclusive}
          onChanged={load}
        />
      )}
      {storageAddon && !billingOnly && (!sub?.hasStripeId || sub.status === "trialing") && (
        <Card className="p-5">
          <h3 className="text-ui-md font-medium">{t("billing.packTitle")}</h3>
          <p className="text-ui-sm text-ink-secondary mt-1">{t("apiError.noPaidPlan")}</p>
        </Card>
      )}

      {/* Aktive Galerien */}
      <Card className="p-5">
        <div className="flex items-baseline justify-between mb-2">
          <h3 className="text-ui-md font-medium">{t("billing.activeGalleries")}</h3>
          <div className="text-ui-xs text-ink-tertiary tabular-nums">
            {usage.galleries.active}
            {usage.plan.activeGalleries !== null && (
              <> {t("billing.ofN", { n: usage.plan.activeGalleries })}</>
            )}
          </div>
        </div>
        {usage.plan.activeGalleries !== null ? (
          <UsageBar
            pct={galleriesPct}
            danger={galleriesPct > 95}
            warning={galleriesPct > 80}
          />
        ) : (
          <div className="text-ui-xs text-ink-tertiary">{t("billing.unlimited")}</div>
        )}
        {usage.galleries.total > usage.galleries.active && (
          <div className="text-ui-xs text-ink-tertiary mt-2">
            {t("billing.archivedGalleries", { n: usage.galleries.total - usage.galleries.active })}
          </div>
        )}
      </Card>

      {/* Features-Übersicht */}
      <Card className="p-5">
        <h3 className="text-ui-md font-medium mb-3">{t("billing.featuresTitle")}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-ui-sm">
          <FeatureRow
            label={t("billing.featBranding")}
            value={usage.plan.brandings > 0 ? t(usage.plan.brandings > 1 ? "billing.profileMany" : "billing.profileOne", { n: usage.plan.brandings }) : null}
          />
          <FeatureRow
            label={t("billing.featCustomDomain")}
            value={
              usage.plan.customDomains === null
                ? "Unbegrenzt"
                : usage.plan.customDomains > 0
                ? `${usage.plan.customDomains} Domain${usage.plan.customDomains > 1 ? "s" : ""}`
                : null
            }
          />
          <FeatureRow
            label={t("billing.featWatermark")}
            value={usage.plan.watermarkAllowed ? t("billing.available") : null}
          />
          <FeatureRow
            label={t("billing.featTeam")}
            value={usage.plan.teamMembers > 1 ? t("billing.upToN", { n: usage.plan.teamMembers }) : null}
          />
        </div>
      </Card>

      {/* Plan-Vergleich für Upgrade */}
      <Card className="p-5">
        <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
          <h3 className="text-ui-md font-medium">{t("billing.otherPlans")}</h3>
          {/* Monthly / Yearly Toggle. Yearly = 17% Rabatt (10 Monate
              statt 12) — wir zeigen das als Badge an. */}
          <div className="inline-flex rounded border border-line-subtle p-0.5">
            <button
              onClick={() => setInterval("monthly")}
              className={`text-ui-sm px-3 h-7 rounded transition-colors ${
                interval === "monthly"
                  ? "bg-surface-canvas text-ink-primary"
                  : "text-ink-tertiary hover:text-ink-secondary"
              }`}
            >{t("billing.monthly")}</button>
            <button
              onClick={() => setInterval("yearly")}
              className={`text-ui-sm px-3 h-7 rounded transition-colors flex items-center gap-1 ${
                interval === "yearly"
                  ? "bg-surface-canvas text-ink-primary"
                  : "text-ink-tertiary hover:text-ink-secondary"
              }`}
            >{t("billing.yearly")}<span className="text-ui-xs bg-accent/15 text-accent px-1.5 py-0.5 rounded">
                −17 %
              </span>
            </button>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {plans.map((p) => {
            const isCurrent =
              p.slug === usage.plan.slug &&
              (sub?.billingInterval ?? "monthly") === interval;
            // „Aktueller Plan" (ohne Button) nur bei echtem Stripe-Abo.
            // Gratis-/Trial-Abo (kein Stripe) → buchbar lassen, damit der
            // Kunde denselben Plan auch zahlend buchen kann.
            // An ended subscription can be bought again.
            const isPaidCurrent = isCurrent && isPlanBooked(sub);
            const priceCents =
              interval === "yearly" ? p.priceYearlyCents : p.priceMonthlyCents;
            const slug = p.slug as "solo" | "studio" | "pro";
            return (
              <div
                key={p.slug}
                className={`rounded-lg border p-4 ${
                  isCurrent
                    ? "border-accent bg-accent/5"
                    : "border-line-subtle"
                }`}
              >
                <div className="font-medium text-ink-primary">{p.name}</div>
                <div className="text-2xl font-medium text-ink-primary mt-2">
                  {(priceCents / 100).toFixed(0)} €
                  <span className="text-ui-xs text-ink-tertiary font-normal">
                    {" "}
                    / {interval === "yearly" ? t("billing.perYear") : t("billing.perMonth")}
                  </span>
                </div>
                {interval === "yearly" && (
                  <div className="text-ui-xs text-ink-tertiary mt-0.5">
                    {t("billing.approxPerMonth", { price: (priceCents / 1200).toFixed(0) })}
                  </div>
                )}
                <div className="text-ui-xs text-ink-secondary mt-3 space-y-1">
                  <div>{t("billing.gbStorage", { n: p.storageGib })}</div>
                  <div>
                    {p.activeGalleries === null
                      ? t("billing.unlimitedGalleries")
                      : t("billing.nActiveGalleries", { n: p.activeGalleries })}
                  </div>
                  {p.brandings > 0 && (
                    <div>
                      {t(p.brandings > 1 ? "billing.brandingProfileCardMany" : "billing.brandingProfileCardOne", { n: p.brandings })}
                    </div>
                  )}
                  {p.customDomains !== 0 && (
                    <div>
                      {p.customDomains === null
                        ? t("billing.unlimitedCustomDomains")
                        : t(p.customDomains !== 1 ? "billing.customDomainCardMany" : "billing.customDomainCardOne", { n: p.customDomains })}
                    </div>
                  )}
                  {p.teamMembers > 1 && (
                    <div>
                      {t("billing.upToTeamMembers", { n: p.teamMembers })}
                    </div>
                  )}
                </div>
                <div className="mt-4">
                  {isPaidCurrent ? (
                    <div className="text-ui-sm text-accent font-medium">{t("billing.currentPlan")}</div>
                  ) : (
                    <button
                      onClick={() => handleSelectPlan(slug)}
                      disabled={busyAction !== null || paymentPending !== null}
                      className="w-full text-ui-sm h-9 rounded bg-accent text-accent-contrast font-medium hover:opacity-90 disabled:opacity-50 transition-opacity"
                    >
                      {busyAction === `plan:${slug}`
                        ? t("billing.preparing")
                        : isCurrent
                        ? t("billing.bookNow")
                        : sub?.planSlug === p.slug
                        ? t(interval === "yearly" ? "billing.switchToYearly" : "billing.switchToMonthly")
                        : t("billing.selectPlan")}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {sub?.hasStripeId && (
          <div className="text-ui-xs text-ink-tertiary mt-3">
            {t(mustPayFirst(sub) ? "billing.payFirstInfo" : "billing.prorationInfo")}
          </div>
        )}
      </Card>

      <p className="text-ui-xs text-ink-tertiary">
        {t(taxInclusive ? "billing.taxIncluded" : "billing.taxExcluded")}{" "}
        {t("billing.autoRenewNote")}
      </p>

      {/* Stripe Customer Portal — Karte, Rechnungen, Cancel */}
      {sub?.hasStripeId && (
        <Card className="p-5">
          <h3 className="text-ui-md font-medium mb-1">
            {t("billing.managePortalTitle")}
          </h3>
          <p className="text-ui-sm text-ink-secondary mb-3">
            {t("billing.managePortalInfo")}
          </p>
          <button
            onClick={handleOpenPortal}
            disabled={busyAction !== null}
            className="text-ui-sm h-9 px-4 rounded border border-line-strong text-ink-primary font-medium hover:bg-surface-sunken disabled:opacity-50 transition-colors"
          >
            {busyAction === "portal" ? t("billing.openingPortal") : t("billing.openPortal")}
          </button>
        </Card>
      )}
      </div>

      {showEndTrial && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => busyAction !== "endTrial" && setShowEndTrial(false)}
        >
          <div
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-ui-md font-medium text-ink-primary">
              {t("billing.startNowConfirmTitle")}
            </h3>
            <p className="text-ui-sm text-ink-secondary mt-2">
              {t("billing.startNowConfirmBody")}
            </p>
            <div className="flex gap-2 justify-end mt-5">
              <Button
                variant="ghost"
                onClick={() => setShowEndTrial(false)}
                disabled={busyAction === "endTrial"}
              >
                {t("billing.startNowCancel")}
              </Button>
              <Button
                variant="primary"
                onClick={handleEndTrial}
                disabled={busyAction === "endTrial"}
              >
                {busyAction === "endTrial"
                  ? t("billing.startingNow")
                  : t("billing.startNowConfirm")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** How long to wait for Stripe to report the payment. */
const REACTIVATION_POLLS = 40;
const REACTIVATION_POLL_MS = 3_000;

/**
 * The owner of a suspended studio comes back from Stripe, but the studio is
 * only released when Stripe reports the payment, usually seconds later. Asks
 * for a while and then opens the studio.
 */
function useReactivation(billingOnly: boolean): ReturnType<typeof checkoutWait> {
  const [wait, setWait] = useState<ReturnType<typeof checkoutWait>>(null);
  useEffect(() => {
    if (!billingOnly) return;
    setWait(checkoutWait(window.location.search, false));
    let left = REACTIVATION_POLLS;
    const timer = window.setInterval(async () => {
      if (left-- <= 0) {
        window.clearInterval(timer);
        setWait(checkoutWait(window.location.search, true));
        return;
      }
      const me = await api.me().catch(() => null);
      if (me && !me.billingOnly) window.location.replace("/studio");
    }, REACTIVATION_POLL_MS);
    return () => window.clearInterval(timer);
  }, [billingOnly]);
  return wait;
}

function StatusBadge({ status }: { status: string }) {
  const t = useT();
  const map: Record<string, { label: string; cls: string }> = {
    active: { label: t("billing.statusActive"), cls: "bg-semantic-success/15 text-semantic-success" },
    trialing: { label: t("billing.statusTrialing"), cls: "bg-accent/15 text-accent" },
    past_due: {
      label: t("billing.statusPastDue"),
      cls: "bg-semantic-warning/15 text-semantic-warning",
    },
    canceled: { label: t("billing.statusCanceled"), cls: "bg-ink-tertiary/15 text-ink-tertiary" },
    unpaid: {
      label: t("billing.statusUnpaid"),
      cls: "bg-semantic-danger/15 text-semantic-danger",
    },
  };
  const conf = map[status] ?? { label: status, cls: "bg-ink-tertiary/15 text-ink-tertiary" };
  return (
    <span
      className={`inline-block mt-2 px-2 py-0.5 rounded-full text-ui-xs font-medium ${conf.cls}`}
    >
      {conf.label}
    </span>
  );
}

function UsageBar({
  pct,
  danger,
  warning,
}: {
  pct: number;
  danger?: boolean;
  warning?: boolean;
}) {
  const clamped = Math.min(100, Math.max(0, pct));
  const bg = danger
    ? "bg-semantic-danger"
    : warning
    ? "bg-semantic-warning"
    : "bg-accent";
  return (
    <div className="h-2 w-full rounded-full bg-surface-overlay/40 overflow-hidden">
      <div
        className={`h-full ${bg} transition-all duration-motion`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

function FeatureRow({
  label,
  value,
}: {
  label: string;
  value: string | null;
}) {
  return (
    <div className="flex items-center gap-2">
      <span
        className={
          value ? "text-semantic-success" : "text-ink-tertiary opacity-50"
        }
      >
        {value ? "✓" : "—"}
      </span>
      <span className="text-ink-secondary">{label}</span>
      {value && (
        <span className="text-ink-tertiary text-ui-xs ml-auto">{value}</span>
      )}
    </div>
  );
}

function formatBytes(bytes: bigint): string {
  const n = Number(bytes);
  const gb = n / (1024 * 1024 * 1024);
  if (gb >= 10) return `${gb.toFixed(0)} GB`;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = n / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(0)} MB`;
  const kb = n / 1024;
  return `${kb.toFixed(0)} KB`;
}
