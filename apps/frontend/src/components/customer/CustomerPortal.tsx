"use client";

/**
 * Kundenportal (#100) — /c
 *
 * Nicht angemeldet: E-Mail eingeben, Anmelde-Link anfordern (die Antwort
 * ist immer gleich, ob es ein Konto gibt oder nicht). Angemeldet: alle
 * Seiten, die dem Kunden oder seiner Firma zugeordnet sind. Im Look des
 * Studios (GalleryShell), wie Galerien und Seiten.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";

import {
  api,
  ApiError,
  type CustomerPortalInfo,
  type CustomerPortalMe,
} from "@/lib/api";
import { useT } from "@/lib/i18n";
import { GalleryShell } from "@/components/gallery/GalleryShell";

const SEARCH_MIN = 8;

export function CustomerPortal() {
  const t = useT();
  const [me, setMe] = useState<CustomerPortalMe | null>(null);
  const [info, setInfo] = useState<CustomerPortalInfo | null>(null);
  const [status, setStatus] = useState<"loading" | "portal" | "login" | "unavailable">("loading");

  const load = useCallback(async () => {
    try {
      setMe(await api.customerPortalMe());
      setStatus("portal");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        try {
          setInfo(await api.customerPortalInfo());
          setStatus("login");
        } catch {
          setStatus("unavailable");
        }
      } else {
        setStatus("unavailable");
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (status === "loading" || status === "unavailable") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-surface-canvas px-6">
        <div className="text-ui text-ink-tertiary text-center">
          {status === "loading" ? t("common.loading") : t("customerPortal.unavailable")}
        </div>
      </div>
    );
  }

  const look = status === "portal" ? me! : info!;
  return (
    <GalleryShell branding={look.branding} faviconUrl={look.faviconUrl}>
      {status === "portal" && me ? (
        <Portal me={me} onLoggedOut={load} />
      ) : (
        <LoginForm studioName={info?.studioName ?? null} />
      )}
    </GalleryShell>
  );
}

// ---------------------------------------------------------------------------

function Portal({ me, onLoggedOut }: { me: CustomerPortalMe; onLoggedOut: () => Promise<void> }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const pages = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? me.pages.filter((p) => p.title.toLowerCase().includes(q)) : me.pages;
  }, [me.pages, query]);

  async function logout() {
    setBusy(true);
    try {
      await api.customerPortalLogout();
    } finally {
      await onLoggedOut();
      setBusy(false);
    }
  }

  const name = me.customer.name ?? me.customer.email;
  return (
    <div className="w-full min-h-[70vh] max-w-5xl mx-auto px-4 sm:px-6 md:px-12 pt-14 sm:pt-20 pb-16">
      <div className="flex items-start justify-between gap-6 flex-wrap">
        <div className="min-w-0">
          <p className="text-ui-sm uppercase tracking-widest" style={{ color: "var(--brand-fg-subtle)" }}>
            {me.studioName
              ? t("customerPortal.areaOf", { studio: me.studioName })
              : t("customerPortal.area")}
          </p>
          <h1 className="font-heading text-3xl sm:text-4xl mt-2" style={{ color: "var(--brand-fg)" }}>
            {t("customerPortal.hello", { name })}
          </h1>
          {me.customer.org && (
            <p className="text-ui mt-2" style={{ color: "var(--brand-fg-muted)" }}>
              {me.customer.org.name}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={logout}
          disabled={busy}
          className="h-9 px-4 rounded-full border text-ui-sm transition-opacity duration-motion hover:opacity-80 disabled:opacity-50"
          style={{ borderColor: "var(--brand-border)", color: "var(--brand-fg)" }}
        >
          {t("customerPortal.logout")}
        </button>
      </div>

      <div className="mt-12 flex items-end justify-between gap-4 flex-wrap">
        <h2 className="text-ui-sm font-medium uppercase tracking-wider" style={{ color: "var(--brand-fg-subtle)" }}>
          {t("customerPortal.yourPages")}
        </h2>
        {me.pages.length >= SEARCH_MIN && (
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("customerPortal.search")}
            aria-label={t("customerPortal.search")}
            className="h-10 w-full sm:w-72 px-4 rounded-full border bg-transparent text-ui focus:outline-none"
            style={{ borderColor: "var(--brand-border)", color: "var(--brand-fg)" }}
          />
        )}
      </div>

      {me.pages.length === 0 ? (
        <p className="mt-6 text-ui py-12 text-center rounded-md border border-dashed" style={{ color: "var(--brand-fg-subtle)", borderColor: "var(--brand-border)" }}>
          {t("customerPortal.empty")}
        </p>
      ) : pages.length === 0 ? (
        <p className="mt-6 text-ui py-12 text-center" style={{ color: "var(--brand-fg-subtle)" }}>
          {t("customerPortal.searchEmpty", { query: query.trim() })}
        </p>
      ) : (
        <ul className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {pages.map((p) => (
            <li key={p.slug}>
              <Link
                href={p.isStudioDefault ? "/" : `/p/${p.slug}`}
                prefetch={false}
                className="group flex items-center gap-4 rounded-md border px-5 py-4 transition-colors duration-motion"
                style={{ borderColor: "var(--brand-border)", background: "var(--brand-surface)" }}
              >
                <span
                  className="flex items-center justify-center w-10 h-10 rounded-full shrink-0"
                  style={{ background: "color-mix(in srgb, var(--brand-accent) 14%, transparent)", color: "var(--brand-accent)" }}
                >
                  <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <path d="M3 9h18" />
                    <rect x="6.5" y="12" width="4.5" height="5" rx="0.75" />
                    <rect x="13" y="12" width="4.5" height="5" rx="0.75" />
                  </svg>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-ui font-medium truncate" style={{ color: "var(--brand-fg)" }}>
                    {p.title}
                  </span>
                  <span className="block text-ui-xs mt-0.5" style={{ color: "var(--brand-fg-subtle)" }}>
                    {t(p.galleryCount === 1 ? "customerPortal.galleriesOne" : "customerPortal.galleriesMany", { count: p.galleryCount })}
                  </span>
                </span>
                <svg viewBox="0 0 16 16" className="w-4 h-4 shrink-0 transition-transform duration-motion group-hover:translate-x-0.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" style={{ color: "var(--brand-fg-subtle)" }} aria-hidden="true">
                  <path d="M6 3l5 5-5 5" />
                </svg>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function LoginForm({ studioName }: { studioName: string | null }) {
  const t = useT();
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      await api.customerPortalLogin(email.trim());
      setSentTo(email.trim());
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 429
          ? t("customerPortal.tooMany")
          : t("customerPortal.requestFailed")
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="w-full min-h-[70vh] flex items-center justify-center px-4 py-16">
      <PortalCard>
        {sentTo ? (
          <div className="space-y-4">
            <MailIcon />
            <h1 className="font-heading text-2xl">{t("customerPortal.checkInboxTitle")}</h1>
            <p className="text-ui opacity-80">{t("customerPortal.checkInboxBody", { email: sentTo })}</p>
            <button
              type="button"
              onClick={() => setSentTo(null)}
              className="text-ui-sm underline underline-offset-4 opacity-75 hover:opacity-100"
            >
              {t("customerPortal.otherAddress")}
            </button>
          </div>
        ) : (
          <form onSubmit={onSubmit} className="space-y-5">
            <div className="space-y-2">
              <p className="text-ui-sm uppercase tracking-widest opacity-60">
                {studioName ? t("customerPortal.areaOf", { studio: studioName }) : t("customerPortal.area")}
              </p>
              <h1 className="font-heading text-2xl">{t("customerPortal.loginTitle")}</h1>
              <p className="text-ui-sm opacity-75">{t("customerPortal.loginDesc")}</p>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="portal-email" className="text-ui-sm font-medium opacity-90 block">
                {t("customerPortal.email")}
              </label>
              <input
                id="portal-email"
                type="email"
                autoComplete="email"
                autoFocus
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded bg-transparent px-3 h-11 text-ui placeholder:opacity-50 focus:outline-none focus:ring-2 focus:ring-brand-accent transition-colors duration-motion"
                style={{ border: `1px solid ${LINE}`, color: "inherit" }}
              />
            </div>
            {error && (
              <div className="text-ui-sm text-red-600 bg-red-500/10 border border-red-500/30 rounded-sm px-3 py-2">
                {error}
              </div>
            )}
            <button
              type="submit"
              disabled={pending}
              className="w-full h-11 bg-brand-accent text-brand-accent-contrast text-ui font-medium rounded hover:opacity-90 disabled:opacity-50 transition-opacity duration-motion"
            >
              {pending ? t("customerPortal.sending") : t("customerPortal.sendLink")}
            </button>
          </form>
        )}
      </PortalCard>
    </div>
  );
}

// Farben folgen dem umgebenden Text (currentColor), damit die Karte auf
// hellen wie dunklen Studio-Looks lesbar bleibt — wie das Seiten-Passwort.
export const LINE = "color-mix(in srgb, currentColor 22%, transparent)";

export function PortalCard({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="w-full max-w-md rounded-md p-8 animate-fade-in"
      style={{
        border: `1px solid ${LINE}`,
        background: "color-mix(in srgb, currentColor 4%, transparent)",
        color: "var(--brand-fg)",
      }}
    >
      {children}
    </div>
  );
}

function MailIcon() {
  return (
    <span
      className="flex items-center justify-center w-11 h-11 rounded-full"
      style={{ background: "color-mix(in srgb, var(--brand-accent) 14%, transparent)", color: "var(--brand-accent)" }}
    >
      <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="m3.5 6.5 8.5 6.5 8.5-6.5" />
      </svg>
    </span>
  );
}
