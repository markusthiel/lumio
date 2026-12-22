"use client";

/**
 * Kundenportal (#100) — /c
 *
 * Nicht angemeldet: E-Mail eingeben, Anmelde-Link anfordern (die Antwort
 * ist immer gleich, ob es ein Konto gibt oder nicht). Angemeldet: alle
 * Seiten, die dem Kunden oder seiner Firma zugeordnet sind. Im Look des
 * Studios (GalleryShell), wie Galerien und Seiten.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";

import {
  api,
  ApiError,
  type CustomerPortalFolder,
  type CustomerPortalGallery,
  type CustomerPortalInfo,
  type CustomerPortalMe,
} from "@/lib/api";
import { useFormat, useT } from "@/lib/i18n";
import { GalleryShell } from "@/components/gallery/GalleryShell";
import { rememberPortalPage } from "@/components/customer/portalReturn";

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
  const q = query.trim().toLowerCase();
  const pages = useMemo(
    () => (q ? me.pages.filter((p) => p.title.toLowerCase().includes(q)) : me.pages),
    [me.pages, q]
  );
  const galleries = useMemo(
    () => (q ? me.galleries.filter((g) => g.title.toLowerCase().includes(q)) : me.galleries),
    [me.galleries, q]
  );
  const folders = useMemo(
    () => (q ? me.folders.filter((f) => f.name.toLowerCase().includes(q)) : me.folders),
    [me.folders, q]
  );
  const total = me.pages.length + me.galleries.length + me.folders.length;

  useEffect(() => rememberPortalPage("/c"), []);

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

      {total >= SEARCH_MIN && (
        <div className="mt-10">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("customerPortal.search")}
            aria-label={t("customerPortal.search")}
            className="h-10 w-full sm:w-80 px-4 rounded-full border bg-transparent text-ui focus:outline-none"
            style={{ borderColor: "var(--brand-border)", color: "var(--brand-fg)" }}
          />
        </div>
      )}

      {total === 0 ? (
        <p className="mt-12 text-ui py-12 text-center rounded-md border border-dashed" style={{ color: "var(--brand-fg-subtle)", borderColor: "var(--brand-border)" }}>
          {t("customerPortal.empty")}
        </p>
      ) : q && pages.length === 0 && galleries.length === 0 && folders.length === 0 ? (
        <p className="mt-12 text-ui py-12 text-center" style={{ color: "var(--brand-fg-subtle)" }}>
          {t("customerPortal.searchEmpty", { query: query.trim() })}
        </p>
      ) : (
        <>
          {folders.length > 0 && (
            <section className={total >= SEARCH_MIN ? "mt-8" : "mt-12"}>
              <SectionTitle>{t("customerPortal.yourFolders")}</SectionTitle>
              <ul className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                {folders.map((f) => (
                  <li key={f.id}>
                    <FolderCard folder={f} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {galleries.length > 0 && (
            <section className={folders.length > 0 ? "mt-12" : total >= SEARCH_MIN ? "mt-8" : "mt-12"}>
              <SectionTitle>{t("customerPortal.yourGalleries")}</SectionTitle>
              <ul className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                {galleries.map((g) => (
                  <li key={g.slug}>
                    <GalleryCard gallery={g} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {pages.length > 0 && (
            <section className="mt-12">
              <SectionTitle>{t("customerPortal.yourPages")}</SectionTitle>
              <ul className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {pages.map((p) => (
                  <li key={p.slug}>
                    <PageCard page={p} />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}

export function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="text-ui-sm font-medium uppercase tracking-wider" style={{ color: "var(--brand-fg-subtle)" }}>
      {children}
    </h2>
  );
}

export function GalleryCard({ gallery: g }: { gallery: CustomerPortalGallery }) {
  const t = useT();
  const fmt = useFormat();
  const [imgFailed, setImgFailed] = useState(false);
  const date = new Date(g.createdAt).toLocaleDateString(fmt.bcp47, {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  return (
    <Link href={`/g/${g.slug}`} prefetch={false} className="group block">
      <div
        className="relative aspect-[3/2] rounded-md overflow-hidden"
        style={{ background: "color-mix(in srgb, var(--brand-fg) 6%, transparent)" }}
      >
        {g.cover && !imgFailed ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={g.cover.url}
            alt=""
            loading="lazy"
            onError={() => setImgFailed(true)}
            className="absolute inset-0 w-full h-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
          />
        ) : (
          <span className="absolute inset-0 flex items-center justify-center" style={{ color: "var(--brand-fg-subtle)" }}>
            <svg viewBox="0 0 24 24" className="w-8 h-8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <circle cx="9" cy="10" r="1.75" />
              <path d="m21 16-5-5-9 9" />
            </svg>
          </span>
        )}
        <SelectionBadge state={g.selection} />
      </div>
      <div className="mt-3 min-w-0">
        <div className="text-ui font-medium truncate" style={{ color: "var(--brand-fg)" }}>
          {g.title}
        </div>
        <div className="text-ui-xs mt-0.5" style={{ color: "var(--brand-fg-subtle)" }}>
          {date} · {t(g.fileCount === 1 ? "customerPortal.photosOne" : "customerPortal.photosMany", { count: g.fileCount })}
        </div>
      </div>
    </Link>
  );
}

/** Ordner-Karte: Cover der neuesten Galerie darin, Plakette mit Inhalt. */
export function FolderCard({ folder: f }: { folder: CustomerPortalFolder }) {
  const t = useT();
  const [imgFailed, setImgFailed] = useState(false);
  const parts = [
    f.folderCount > 0
      ? t(f.folderCount === 1 ? "customerPortal.foldersOne" : "customerPortal.foldersMany", { count: f.folderCount })
      : null,
    t(f.galleryCount === 1 ? "customerPortal.galleriesOne" : "customerPortal.galleriesMany", { count: f.galleryCount }),
  ].filter(Boolean);
  return (
    <Link href={`/c/f/${f.id}`} prefetch={false} className="group block">
      <div className="relative">
        {/* Zwei angedeutete Blätter dahinter: liest sich als Stapel/Ordner. */}
        <span
          aria-hidden="true"
          className="absolute inset-x-3 -top-2 h-4 rounded-t-md"
          style={{ background: "color-mix(in srgb, var(--brand-fg) 10%, transparent)" }}
        />
        <span
          aria-hidden="true"
          className="absolute inset-x-1.5 -top-1 h-4 rounded-t-md"
          style={{ background: "color-mix(in srgb, var(--brand-fg) 16%, transparent)" }}
        />
        <div
          className="relative aspect-[3/2] rounded-md overflow-hidden"
          style={{ background: "color-mix(in srgb, var(--brand-fg) 6%, transparent)" }}
        >
          {f.cover && !imgFailed ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={f.cover.url}
              alt=""
              loading="lazy"
              onError={() => setImgFailed(true)}
              className="absolute inset-0 w-full h-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
            />
          ) : (
            <span className="absolute inset-0 flex items-center justify-center" style={{ color: "var(--brand-fg-subtle)" }}>
              <FolderGlyph className="w-9 h-9" />
            </span>
          )}
          <span
            className="absolute left-3 bottom-3 inline-flex items-center gap-1.5 h-7 pl-2 pr-2.5 rounded-full text-ui-xs font-medium backdrop-blur-md"
            style={{ background: "rgba(0,0,0,0.55)", color: "#fff" }}
          >
            <FolderGlyph className="w-3.5 h-3.5" />
            {parts.join(" · ")}
          </span>
        </div>
      </div>
      <div className="mt-3 text-ui font-medium truncate" style={{ color: "var(--brand-fg)" }}>
        {f.name}
      </div>
    </Link>
  );
}

export function FolderGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

/** Stand der Auswahl als Plakette auf dem Cover. */
function SelectionBadge({ state }: { state: CustomerPortalGallery["selection"] }) {
  const t = useT();
  if (state.kind === "none") return null;
  const done = state.kind === "done";
  const label =
    state.kind === "open"
      ? t("customerPortal.selOpen")
      : state.kind === "done"
        ? t("customerPortal.selDone", { count: state.selected })
        : state.limit
          ? t("customerPortal.selProgressLimit", { count: state.selected, limit: state.limit })
          : t("customerPortal.selProgress", { count: state.selected, total: state.total });
  return (
    <span
      className="absolute left-3 bottom-3 inline-flex items-center gap-1.5 h-7 pl-2 pr-2.5 rounded-full text-ui-xs font-medium backdrop-blur-md"
      style={{
        background: done
          ? "color-mix(in srgb, rgb(var(--brand-accent)) 92%, transparent)"
          : "rgba(0,0,0,0.55)",
        color: done ? "rgb(var(--brand-accent-contrast))" : "#fff",
      }}
    >
      {done ? (
        <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.5 8.5l3 3 6-7" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          {state.kind === "progress" && <circle cx="8" cy="8" r="2.5" fill="currentColor" stroke="none" />}
        </svg>
      )}
      {label}
    </span>
  );
}

function PageCard({ page: p }: { page: CustomerPortalMe["pages"][number] }) {
  const t = useT();
  return (
    <Link
      href={p.isStudioDefault ? "/" : `/p/${p.slug}`}
      prefetch={false}
      className="group flex items-center gap-4 rounded-md border px-5 py-4 transition-colors duration-motion"
      style={{ borderColor: "var(--brand-border)", background: "var(--brand-surface)" }}
    >
      <span
        className="flex items-center justify-center w-10 h-10 rounded-full shrink-0"
        style={{ background: "color-mix(in srgb, rgb(var(--brand-accent)) 14%, transparent)", color: "rgb(var(--brand-accent))" }}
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
  );
}

// ---------------------------------------------------------------------------

function LoginForm({ studioName }: { studioName: string | null }) {
  const t = useT();
  // Uncontrolled on purpose: React copies a controlled value into the `value`
  // attribute, and the custom CSS of a branding can match on attributes.
  const emailRef = useRef<HTMLInputElement>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const email = emailRef.current?.value.trim() ?? "";
    setPending(true);
    setError(null);
    try {
      await api.customerPortalLogin(email);
      setSentTo(email);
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
                ref={emailRef}
                id="portal-email"
                type="email"
                autoComplete="email"
                autoFocus
                required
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
      style={{ background: "color-mix(in srgb, rgb(var(--brand-accent)) 14%, transparent)", color: "rgb(var(--brand-accent))" }}
    >
      <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="m3.5 6.5 8.5 6.5 8.5-6.5" />
      </svg>
    </span>
  );
}
