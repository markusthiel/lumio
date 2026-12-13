"use client";

/**
 * Kundenportal (#100) — ein zugeordneter Ordner.
 *
 * Brotkrumen vom Kundenbereich über den zugeordneten Ordner bis hierher
 * (was darüber liegt, sieht der Kunde nicht), dann Unterordner und die
 * Galerien in diesem Ordner, mit Stand der Auswahl.
 */
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";

import { api, ApiError, type CustomerPortalFolderView } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { GalleryShell } from "@/components/gallery/GalleryShell";
import {
  FolderCard,
  GalleryCard,
  SectionTitle,
} from "@/components/customer/CustomerPortal";
import { rememberPortalPage } from "@/components/customer/portalReturn";

const SEARCH_MIN = 8;

export default function CustomerFolderPage() {
  const t = useT();
  const router = useRouter();
  const { id } = useParams<{ id: string }>();
  const [view, setView] = useState<CustomerPortalFolderView | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing">("loading");
  const [query, setQuery] = useState("");

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    setQuery("");
    api
      .customerPortalFolder(id)
      .then((v) => {
        if (cancelled) return;
        setView(v);
        setState("ready");
        rememberPortalPage(`/c/f/${id}`);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) router.replace("/c");
        else setState("missing");
      });
    return () => {
      cancelled = true;
    };
  }, [id, router]);

  const q = query.trim().toLowerCase();
  const folders = useMemo(
    () => (view ? (q ? view.folders.filter((f) => f.name.toLowerCase().includes(q)) : view.folders) : []),
    [view, q]
  );
  const galleries = useMemo(
    () => (view ? (q ? view.galleries.filter((g) => g.title.toLowerCase().includes(q)) : view.galleries) : []),
    [view, q]
  );

  if (state === "loading" && !view) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-surface-canvas px-6">
        <div className="text-ui text-ink-tertiary">{t("common.loading")}</div>
      </div>
    );
  }

  if (state === "missing" || !view) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-4 bg-surface-canvas px-6 text-center">
        <div className="text-ui text-ink-secondary">{t("customerPortal.folderMissing")}</div>
        <Link href="/c" className="text-ui-sm text-accent hover:underline">
          {t("customerPortal.backToPortal")}
        </Link>
      </div>
    );
  }

  const total = view.folders.length + view.galleries.length;
  const parents = view.path.slice(0, -1);

  return (
    <GalleryShell branding={view.branding} faviconUrl={view.faviconUrl}>
      <div className="w-full min-h-[70vh] max-w-5xl mx-auto px-4 sm:px-6 md:px-12 pt-10 sm:pt-14 pb-16">
        <nav aria-label={t("customerPortal.breadcrumb")} className="text-ui-sm">
          <ol className="flex items-center gap-1.5 flex-wrap" style={{ color: "var(--brand-fg-subtle)" }}>
            <li>
              <Link href="/c" className="hover:underline underline-offset-4" style={{ color: "var(--brand-fg-muted)" }}>
                {t("customerPortal.backToPortal")}
              </Link>
            </li>
            {parents.map((p) => (
              <li key={p.id} className="flex items-center gap-1.5 min-w-0">
                <Chevron />
                <Link
                  href={`/c/f/${p.id}`}
                  className="hover:underline underline-offset-4 truncate max-w-[220px]"
                  style={{ color: "var(--brand-fg-muted)" }}
                >
                  {p.name}
                </Link>
              </li>
            ))}
          </ol>
        </nav>

        <h1 className="font-heading text-3xl sm:text-4xl mt-3" style={{ color: "var(--brand-fg)" }}>
          {view.folder.name}
        </h1>

        {total >= SEARCH_MIN && (
          <div className="mt-8">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("customerPortal.searchFolder")}
              aria-label={t("customerPortal.searchFolder")}
              className="h-10 w-full sm:w-80 px-4 rounded-full border bg-transparent text-ui focus:outline-none"
              style={{ borderColor: "var(--brand-border)", color: "var(--brand-fg)" }}
            />
          </div>
        )}

        {total === 0 ? (
          <p
            className="mt-12 text-ui py-12 text-center rounded-md border border-dashed"
            style={{ color: "var(--brand-fg-subtle)", borderColor: "var(--brand-border)" }}
          >
            {t("customerPortal.folderEmpty")}
          </p>
        ) : q && folders.length === 0 && galleries.length === 0 ? (
          <p className="mt-12 text-ui py-12 text-center" style={{ color: "var(--brand-fg-subtle)" }}>
            {t("customerPortal.searchEmpty", { query: query.trim() })}
          </p>
        ) : (
          <>
            {folders.length > 0 && (
              <section className="mt-10">
                <SectionTitle>{t("customerPortal.subfolders")}</SectionTitle>
                <ul className="mt-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                  {folders.map((f) => (
                    <li key={f.id}>
                      <FolderCard folder={f} />
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {galleries.length > 0 && (
              <section className={folders.length > 0 ? "mt-12" : "mt-10"}>
                <SectionTitle>{t("customerPortal.galleriesHeading")}</SectionTitle>
                <ul className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                  {galleries.map((g) => (
                    <li key={g.slug}>
                      <GalleryCard gallery={g} />
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </GalleryShell>
  );
}

function Chevron() {
  return (
    <svg viewBox="0 0 16 16" className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3l5 5-5 5" />
    </svg>
  );
}
