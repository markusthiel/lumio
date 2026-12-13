"use client";

/**
 * Kundenportal (#100) — Ziel des Anmelde-Links.
 *
 * Der Token steht im Fragment (#…): er geht so weder in Server-Logs noch in
 * einen Referer. Eingelöst wird er erst mit dem Klick auf „Anmelden“, weil
 * Mail-Scanner in Firmen Links vorab aufrufen und ihn sonst verbrauchen.
 */
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { api, ApiError, type CustomerPortalInfo } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { GalleryShell } from "@/components/gallery/GalleryShell";
import { PortalCard } from "@/components/customer/CustomerPortal";

export default function CustomerAuthPage() {
  const t = useT();
  const router = useRouter();
  const [token, setToken] = useState<string | null>(null);
  const [info, setInfo] = useState<CustomerPortalInfo | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "pending" | "invalid" | "unavailable">(
    "loading"
  );

  useEffect(() => {
    const raw = window.location.hash.replace(/^#/, "");
    // Token aus der Adresszeile nehmen, damit er nicht im Verlauf bleibt.
    if (raw) window.history.replaceState(null, "", window.location.pathname);
    setToken(raw || null);
    api
      .customerPortalInfo()
      .then((i) => {
        setInfo(i);
        setState(raw ? "ready" : "invalid");
      })
      .catch(() => setState("unavailable"));
  }, []);

  async function signIn() {
    if (!token) return;
    setState("pending");
    try {
      await api.customerPortalAuth(token);
      router.replace("/c");
    } catch (err) {
      setState(err instanceof ApiError && err.status === 400 ? "invalid" : "ready");
    }
  }

  if (state === "loading" || state === "unavailable") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-surface-canvas px-6">
        <div className="text-ui text-ink-tertiary text-center">
          {state === "loading" ? t("common.loading") : t("customerPortal.unavailable")}
        </div>
      </div>
    );
  }

  return (
    <GalleryShell branding={info?.branding ?? null} faviconUrl={info?.faviconUrl ?? null}>
      <div className="w-full min-h-[70vh] flex items-center justify-center px-4 py-16">
        <PortalCard>
          {state === "invalid" ? (
            <div className="space-y-4">
              <h1 className="font-heading text-2xl">{t("customerPortal.linkInvalidTitle")}</h1>
              <p className="text-ui opacity-80">{t("customerPortal.linkInvalidBody")}</p>
              <a
                href="/c"
                className="inline-flex items-center justify-center w-full h-11 bg-brand-accent text-brand-accent-contrast text-ui font-medium rounded hover:opacity-90 transition-opacity duration-motion"
              >
                {t("customerPortal.requestNew")}
              </a>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="space-y-2">
                <p className="text-ui-sm uppercase tracking-widest opacity-60">
                  {info?.studioName
                    ? t("customerPortal.areaOf", { studio: info.studioName })
                    : t("customerPortal.area")}
                </p>
                <h1 className="font-heading text-2xl">{t("customerPortal.confirmTitle")}</h1>
                <p className="text-ui-sm opacity-75">{t("customerPortal.confirmDesc")}</p>
              </div>
              <button
                type="button"
                onClick={signIn}
                disabled={state === "pending"}
                autoFocus
                className="w-full h-11 bg-brand-accent text-brand-accent-contrast text-ui font-medium rounded hover:opacity-90 disabled:opacity-50 transition-opacity duration-motion"
              >
                {state === "pending" ? t("customerPortal.signingIn") : t("customerPortal.signIn")}
              </button>
            </div>
          )}
        </PortalCard>
      </div>
    </GalleryShell>
  );
}
