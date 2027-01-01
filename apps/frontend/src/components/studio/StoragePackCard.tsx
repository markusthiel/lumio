"use client";

import { useState } from "react";
import { api, type BillingPlansResponse } from "@/lib/api";
import { Button, Card } from "@/components/ui";
import { useErrorText } from "@/lib/error-i18n";
import { useFormat, useT } from "@/lib/i18n";

/** Same as MAX_STORAGE_PACKS in the API. */
const MAX_PACKS = 50;

/** Books storage packs for a paid subscription, or gives them back. */
export function StoragePackCard({
  addon,
  bookedGib,
  yearly,
  taxInclusive,
  onChanged,
}: {
  addon: BillingPlansResponse["storageAddon"];
  bookedGib: number;
  yearly: boolean;
  taxInclusive: boolean;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const fmt = useFormat();
  const errText = useErrorText();
  const booked = Math.round(bookedGib / addon.gibPerUnit);
  const [packs, setPacks] = useState(booked);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const perPack = yearly ? addon.priceYearlyCents : addon.priceMonthlyCents;
  const price = (n: number) =>
    `${new Intl.NumberFormat(fmt.bcp47, {
      style: "currency",
      currency: "EUR",
      minimumFractionDigits: 0,
    }).format((n * perPack) / 100)} / ${t(yearly ? "billing.perYear" : "billing.perMonth")}`;

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      await api.setStoragePacks(packs);
      await onChanged();
    } catch (e) {
      setErr(errText(e));
      setPacks(booked);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  const step = (by: number) => {
    setErr(null);
    setPacks((n) => Math.min(MAX_PACKS, Math.max(0, n + by)));
  };
  const stepClass =
    "h-9 w-9 rounded border border-line-strong text-ink-primary hover:bg-surface-sunken disabled:opacity-40";

  return (
    <Card className="p-5">
      <h3 className="text-ui-md font-medium">{t("billing.packTitle")}</h3>
      <p className="text-ui-sm text-ink-secondary mt-1">
        {t("billing.packInfo", { gb: addon.gibPerUnit, price: price(1) })}
      </p>
      <div className="flex items-center gap-3 mt-4 flex-wrap">
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={stepClass}
            aria-label={t("billing.packLess")}
            disabled={busy || packs <= 0}
            onClick={() => step(-1)}
          >
            −
          </button>
          <span aria-live="polite" className="min-w-[6rem] text-center text-ui-sm tabular-nums">
            {t("billing.packAmount", { n: packs, gb: packs * addon.gibPerUnit })}
          </span>
          <button
            type="button"
            className={stepClass}
            aria-label={t("billing.packMore")}
            disabled={busy || packs >= MAX_PACKS}
            onClick={() => step(1)}
          >
            +
          </button>
        </div>
        {packs !== booked && (
          <Button variant="primary" size="sm" onClick={() => setConfirming(true)} disabled={busy}>
            {t("billing.packReview")}
          </Button>
        )}
      </div>
      {err && (
        <div role="alert" className="text-ui-sm text-semantic-danger mt-3">
          {err}
        </div>
      )}

      {confirming && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !busy && setConfirming(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="storage-pack-confirm"
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="storage-pack-confirm" className="text-ui-md font-medium text-ink-primary">
              {t("billing.packConfirmTitle")}
            </h3>
            <p className="text-ui-sm text-ink-primary mt-3 tabular-nums">
              {packs === 0
                ? t("billing.packNone")
                : `${t("billing.packAmount", { n: packs, gb: packs * addon.gibPerUnit })}: ${price(packs)}`}
            </p>
            <p className="text-ui-sm text-ink-secondary mt-2">
              {t(packs > booked ? "billing.packConfirmMore" : "billing.packConfirmLess")}{" "}
              {t(taxInclusive ? "billing.taxIncluded" : "billing.taxExcluded")}
            </p>
            <div className="flex gap-2 justify-end mt-5">
              <Button variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>
                {t("common.cancel")}
              </Button>
              <Button variant="primary" onClick={save} disabled={busy}>
                {busy
                  ? t("billing.preparing")
                  : t(packs > booked ? "billing.packBook" : "billing.packReduce")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
