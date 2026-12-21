"use client";

/**
 * Lumio — confirmation page after a print-shop checkout.
 *
 * The order number alone does not open the order (#134): the URL carries
 * the confirmation token from the checkout. Links without it (all links
 * from before the token existed), or with a wrong one, show no order data
 * but ask for the e-mail address the order was placed with. The data that
 * check returns is kept in memory only; a reload asks again.
 */
import { use, useEffect, useState } from "react";
import Link from "next/link";
import { api, ApiError, type GalleryPrintOrder } from "@/lib/api";
import { useT, useFormat} from "@/lib/i18n";
import type { Formatters } from "@/lib/i18n/format";
import { useErrorText } from "@/lib/error-i18n";

type Order = GalleryPrintOrder;

export default function PrintOrderConfirmationPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; orderNumber: string }>;
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const errText = useErrorText();
  const fmt = useFormat();
  const { slug, orderNumber } = use(params);
  const { token: rawToken } = use(searchParams);
  const token = typeof rawToken === "string" ? rawToken : "";
  const t = useT();
  const [order, setOrder] = useState<Order | null>(null);
  const [error, setError] = useState<string | null>(null);
  // No usable token: ask for the buyer's e-mail instead.
  const [needsLookup, setNeedsLookup] = useState(!token);

  useEffect(() => {
    if (!token) return;
    (async () => {
      try {
        const r = await api.getGalleryPrintOrder(slug, orderNumber, token);
        setOrder(r);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          setNeedsLookup(true);
        } else {
          setError(errText(err, t("common.error")));
        }
      }
    })();
  }, [slug, orderNumber, token]);

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-sm text-semantic-danger">{error}</div>
      </div>
    );
  }
  if (!order && needsLookup) {
    return (
      <EmailLookup slug={slug} orderNumber={orderNumber} onFound={setOrder} />
    );
  }
  if (!order) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-sm text-ink-tertiary">{t("common.loading")}</div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-surface-canvas">
      <div className="max-w-2xl mx-auto px-4 sm:px-6 py-10">
        <div className="rounded-md border border-line-subtle bg-surface-raised p-6 mb-6">
          <div className="text-center mb-6">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-semantic-success/15 text-semantic-success text-2xl mb-3">
              ✓
            </div>
            <h1 className="text-xl font-semibold mb-1">
              {t("orderPage.thanks", { name: order.guestName })}
            </h1>
            <p className="text-sm text-ink-tertiary">
              {t("orderPage.received")}
            </p>
          </div>

          <div className="text-center mb-6">
            <div className="text-xs text-ink-tertiary uppercase tracking-wide mb-1">
              {t("orderPage.orderNumber")}
            </div>
            <div className="text-lg font-mono">{order.orderNumber}</div>
          </div>

          <div className="bg-surface-sunken rounded p-3 text-sm text-center mb-6">
            {order.paymentMode === "offline_invoice" ? (
              <>
                {t("orderPage.invoiceComing")}
              </>
            ) : order.paymentMode === "cash_on_delivery" && !order.paidAt ? (
              <>
                {t("orderPage.payOnDelivery", {
                  amount: formatPrice(fmt, order.totals.totalCents, order.currency),
                })}
              </>
            ) : (
              <>
                {t("orderPage.paymentReceived")}
              </>
            )}
          </div>

          {/* Artikel-Liste */}
          <h2 className="text-sm font-semibold mb-2">{t("orderPage.items")}</h2>
          <ul className="divide-y divide-line-subtle text-sm mb-3">
            {order.items.map((it, i) => (
              <li key={i} className="py-2 flex justify-between gap-3">
                <div>
                  <strong>
                    {it.quantity}× {it.variantName}
                  </strong>
                  <div className="text-xs text-ink-tertiary">
                    {it.productName} · {it.widthMm}×{it.heightMm} mm
                    {it.finishName && ` · ${it.finishName}`}
                  </div>
                </div>
                <div className="tabular-nums">
                  {formatPrice(fmt, it.totalPriceCents, order.currency)}
                </div>
              </li>
            ))}
          </ul>

          <dl className="text-sm pt-3 border-t border-line-subtle space-y-1">
            <div className="flex justify-between">
              <dt className="text-ink-tertiary">{t("orderPage.subtotal")}</dt>
              <dd className="tabular-nums">
                {formatPrice(fmt, order.totals.subtotalCents, order.currency)}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-ink-tertiary">
                {t("orderPage.shipping")}{order.shippingMethod && ` (${order.shippingMethod})`}
              </dt>
              <dd className="tabular-nums">
                {formatPrice(fmt, order.totals.shippingCents, order.currency)}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-ink-tertiary">{t("orderPage.vat")}</dt>
              <dd className="tabular-nums">
                {formatPrice(fmt, order.totals.taxCents, order.currency)}
              </dd>
            </div>
            <div className="flex justify-between pt-2 border-t border-line-subtle font-semibold">
              <dt>{t("orderPage.total")}</dt>
              <dd className="tabular-nums">
                {formatPrice(fmt, order.totals.totalCents, order.currency)}
              </dd>
            </div>
          </dl>
        </div>

        {order.trackingNumber && (
          <div className="rounded-md border border-line-subtle bg-surface-raised p-4 mb-6">
            <h2 className="text-sm font-semibold mb-2">{t("orderPage.shipping")}</h2>
            <div className="text-sm">
              {t("orderPage.trackingNumber")}{" "}
              <strong className="font-mono">{order.trackingNumber}</strong>
              {order.trackingCarrier && ` (${order.trackingCarrier})`}
            </div>
            {order.trackingUrl && (
              <a
                href={order.trackingUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sm text-accent hover:underline"
              >
                {t("orderPage.trackPackage")}
              </a>
            )}
          </div>
        )}

        <div className="text-center">
          <Link
            href={`/g/${slug}`}
            className="text-sm text-accent hover:underline"
          >
            {t("orderPage.backToGallery")}
          </Link>
        </div>
      </div>
    </div>
  );
}

function formatPrice(fmt: Formatters, cents: number, currency = "EUR"): string {
  return fmt.currencyFromMinor(cents, currency);
}

function EmailLookup({
  slug,
  orderNumber,
  onFound,
}: {
  slug: string;
  orderNumber: string;
  onFound: (order: Order) => void;
}) {
  const t = useT();
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  // "failed": one generic text for every refusal, like the API's single
  // 404. "tooMany": the per-IP limit (429), which says nothing about the order.
  const [failed, setFailed] = useState<null | "failed" | "tooMany">(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFailed(null);
    try {
      onFound(await api.lookupGalleryPrintOrder(slug, orderNumber, email));
    } catch (err) {
      setFailed(
        err instanceof ApiError && err.status === 429 ? "tooMany" : "failed"
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-surface-canvas">
      <div className="max-w-md mx-auto px-4 sm:px-6 py-10">
        <form
          onSubmit={submit}
          className="rounded-md border border-line-subtle bg-surface-raised p-6 space-y-4"
        >
          <h1 className="text-lg font-semibold">{t("orderPage.lookupTitle")}</h1>
          <p className="text-sm text-ink-tertiary">
            {t("orderPage.lookupIntro", { orderNumber })}
          </p>
          <label className="block text-sm">
            {t("orderPage.lookupEmailLabel")}
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full rounded border border-line-subtle bg-surface-raised px-3 py-2 text-sm"
            />
          </label>
          {failed && (
            <div className="rounded-md border border-semantic-danger/30 bg-semantic-danger/8 px-3 py-2 text-sm text-semantic-danger">
              {failed === "tooMany"
                ? t("orderPage.lookupTooMany")
                : t("orderPage.lookupFailed")}
            </div>
          )}
          <button
            type="submit"
            disabled={busy || !email.trim()}
            className="w-full px-4 py-2 rounded bg-accent text-white font-medium disabled:opacity-50"
          >
            {t("orderPage.lookupSubmit")}
          </button>
        </form>
        <div className="text-center mt-6">
          <Link href={`/g/${slug}`} className="text-sm text-accent hover:underline">
            {t("orderPage.backToGallery")}
          </Link>
        </div>
      </div>
    </div>
  );
}
