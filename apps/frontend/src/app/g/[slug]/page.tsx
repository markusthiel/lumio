"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import Link from "next/link";
import {
  api,
  ApiError,
  type PublicGalleryMeta,
  type PublicFile,
  type MySelection,
} from "@/lib/api";
import { GalleryView } from "@/components/gallery/GalleryView";
import { UnlockForm } from "@/components/gallery/UnlockForm";
import { GalleryShell } from "@/components/gallery/GalleryShell";
import {
  RefreshUrlsProvider,
  usePresignRefresh,
} from "@/lib/presignRefresh";
import { useT } from "@/lib/i18n";
import { PORTAL_RETURN_KEY } from "@/components/customer/portalReturn";
import { useErrorText } from "@/lib/error-i18n";

// Next.js 16 verlangt einen <Suspense>-Boundary um useSearchParams() —
// sonst kann die Page nicht prerendert werden.
export default function PublicGalleryPage() {
  const t = useT();
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-surface-canvas">
          <div className="text-ui text-ink-tertiary">{t("common.loading")}</div>
        </div>
      }
    >
      <PublicGalleryInner />
    </Suspense>
  );
}

function PublicGalleryInner() {
  const errText = useErrorText();
  const params = useParams<{ slug: string }>();
  const search = useSearchParams();
  const slug = params.slug;
  const urlToken = search.get("t") ?? undefined;
  const t = useT();

  const [meta, setMeta] = useState<PublicGalleryMeta | null>(null);
  const [files, setFiles] = useState<PublicFile[] | null>(null);
  const [mySelections, setMySelections] = useState<Record<string, MySelection>>(
    {}
  );
  const [finalizedAt, setFinalizedAt] = useState<string | null>(null);
  const [canSelect, setCanSelect] = useState(false);
  const [canComment, setCanComment] = useState(false);
  const [myCommentFileIds, setMyCommentFileIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Zugang verweigert: Link abgelaufen bzw. Galerie nur mit Freigabe-Link.
  const [accessState, setAccessState] = useState<"expired" | "denied" | null>(
    null
  );
  // Der Freigabe-Link hat ein eigenes Passwort, das noch fehlt.
  const [needsLinkPassword, setNeedsLinkPassword] = useState(false);
  // Print-Shop: prueft ob fuer diese Galerie verfuegbar (Feature-Flag,
  // Tenant-Config, Galerie-Override). Catalog-Call ist der eindeutige
  // Indikator — er liefert 404 wenn nicht verfuegbar oder 401 wenn
  // die Galerie noch nicht freigeschaltet ist. Beides: Banner aus.
  // Effect MUSS hier oben stehen (vor den Early-Returns weiter unten),
  // sonst Hook-Ordering-Bug: 'Rendered more/fewer hooks than during
  // the previous render' → Client-Side Crash.
  const [printShopAvailable, setPrintShopAvailable] = useState(false);

  // Files laden, sobald freigeschaltet
  const loadFiles = useCallback(async () => {
    try {
      const res = await api.listPublicFiles(slug);
      setFiles(res.files);
      setMySelections(res.mySelections ?? {});
      setFinalizedAt(res.finalizedAt);
      setCanSelect(res.canSelect);
      setCanComment(res.canComment ?? false);
      setMyCommentFileIds(res.myCommentFileIds ?? []);
    } catch (err) {
      console.error(err);
    }
  }, [slug]);

  // Presigned Bild-URLs leben 1 h. Bleibt die Galerie länger offen,
  // holen wir die Dateiliste neu (frisch signierte URLs), bevor
  // Slideshow/Lightbox auf abgelaufene URLs laufen (#95). Nur `files`
  // ersetzen — Auswahl/Finalisierung bleiben unangetastet, damit ein
  // Refresh keine gerade gespeicherte Auswahl überschreibt. Wirft bei
  // Fehlern, damit der Hook es beim nächsten Anlass erneut versucht.
  const refreshFiles = useCallback(async () => {
    const res = await api.listPublicFiles(slug);
    setFiles(res.files);
  }, [slug]);
  const refreshUrls = usePresignRefresh(refreshFiles, files !== null);

  // Initial: Meta laden, ggf. automatisch mit URL-Token unlocken
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { gallery } = await api.getPublicGallery(slug);
        if (cancelled) return;
        setMeta(gallery);

        // Auto-Unlock-Logik:
        //
        // - Wenn ein Token in der URL ist, IMMER unlocken — auch wenn schon
        //   ein Visitor-Cookie existiert. Sonst kommen wir nie aus dem
        //   "alter anonymer Besuch"-State raus, wenn der Kunde später einen
        //   personalisierten Link bekommt. Ohne diese Re-Unlock wäre ein
        //   Wechsel von der nackten /g/<slug>-URL auf /g/<slug>?t=<token>
        //   bedeutungslos: das Cookie hat accessId=null und der Server
        //   würde das Token in der URL nie einlösen.
        //
        // - Wenn KEIN Token in der URL ist, aber auch kein Cookie da
        //   (gallery.unlocked === false) und auch kein Passwort gefordert,
        //   silent als anonymer Besucher unlocken (alter Picdrop-Style).
        const needsPassword = gallery.requiresPassword;
        const shouldUnlock =
          !!urlToken || (!gallery.unlocked && !needsPassword);
        if (shouldUnlock) {
          try {
            await api.unlockGallery(slug, {
              token: urlToken,
              // Passwort kommt aus dem UnlockForm — hier nur Token-Pfad
            });
            // Meta neu laden, um unlocked=true zu reflektieren
            const { gallery: g2 } = await api.getPublicGallery(slug);
            if (!cancelled) setMeta(g2);
            if (!cancelled) await loadFiles();
          } catch (e) {
            // Abgelaufener Link bzw. nicht-öffentliche Galerie ohne
            // gültigen Link → eigene Hinweis-Seite. Link mit eigenem
            // Passwort → Passwortformular. Sonst (ungültiges/fehlendes
            // Token bei öffentlicher Galerie) anonym weiter.
            // Auf den stabilen API-Code prüfen, NICHT auf den Text:
            // errText() übersetzt bekannte Codes (z. B. password_required
            // → "Passwort erforderlich."), danach findet includes() den
            // Code nicht mehr. Genau so ging das Passwortfeld bei
            // passwortgeschützten persönlichen Links verloren (#80).
            const msg = errorCode(e);
            if (msg.includes("link_expired")) {
              if (!cancelled) setAccessState("expired");
            } else if (msg.includes("access_required")) {
              if (!cancelled) setAccessState("denied");
            } else if (msg.includes("password_required")) {
              // Link- oder Galerie-Passwort nötig → UnlockForm rendert
              // (meta.unlocked ist false). Bei reinem Link-Passwort muss
              // das Feld erzwungen werden.
              if (!cancelled) setNeedsLinkPassword(true);
            } else if (!needsPassword) {
              await loadFiles();
            }
          }
        } else if (gallery.unlocked) {
          await loadFiles();
        }
      } catch (err) {
        if (!cancelled) {
          // tenant_unavailable / gallery_archived = das Studio ist
          // offline (gesperrt, archiviert oder Loeschung beantragt).
          // Bewusst die gleiche neutrale Meldung wie bei not_found —
          // Besucher muessen nicht erfahren, warum das Studio weg ist.
          const msg = errorCode(err);
          const neutral =
            msg.includes("not_found") ||
            msg.includes("tenant_unavailable") ||
            msg.includes("gallery_archived");
          setError(
            neutral
              ? t("gallery.notAvailableDesc")
              : errText(err, t("gallery.loadError"))
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slug, urlToken, loadFiles, t]);

  // Print-Shop-Verfuegbarkeits-Check. Eigener Effect (eigene Dependency
  // [slug]) damit er nicht jedes Mal feuert wenn die Galerie-Meta-Logik
  // re-runs.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await api.getGalleryPrintShopCatalog(slug);
        if (!cancelled) setPrintShopAvailable(true);
      } catch {
        if (!cancelled) setPrintShopAvailable(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slug]);

  if (loading) {
    return (
      <GalleryShell branding={null}>
        <div className="text-sm opacity-60 text-center py-20">
          {t("common.loading")}
        </div>
      </GalleryShell>
    );
  }
  if (error || !meta) {
    return (
      <GalleryShell branding={null}>
        <div className="text-center py-20 max-w-md mx-auto">
          <div className="text-lg font-medium">{t("gallery.notAvailable")}</div>
          <div className="text-sm opacity-60 mt-2">
            {error ?? t("gallery.loadFailed")}
          </div>
        </div>
      </GalleryShell>
    );
  }

  if (accessState) {
    return (
      <GalleryShell
        branding={meta?.branding ?? null}
        faviconUrl={meta?.faviconUrl ?? null}
      >
        <div className="text-center py-20 max-w-md mx-auto">
          <div className="text-lg font-medium">
            {accessState === "expired"
              ? t("gallery.linkExpiredTitle")
              : t("gallery.noAccessTitle")}
          </div>
          <div className="text-sm opacity-60 mt-2">
            {accessState === "expired"
              ? t("gallery.linkExpiredBody")
              : t("gallery.noAccessBody")}
          </div>
        </div>
      </GalleryShell>
    );
  }

  // UnlockForm auch zeigen, wenn der Link ein Passwort verlangt — selbst
  // wenn ein altes (anonymes) Cookie die Galerie als "unlocked" meldet.
  // Sonst käme bei vorher offener Galerie die leere Galerie statt des
  // Passwort-Formulars.
  if (!meta.unlocked || needsLinkPassword) {
    return (
      <GalleryShell
        branding={meta.branding}
        faviconUrl={meta.faviconUrl}
        overrides={{
          colorBackground: meta.colors.background,
          colorAccent: meta.colors.accent,
          footerMarkdown: meta.footerMarkdown,
          fontHeading: meta.fonts.heading,
          fontBody: meta.fonts.body,
          // Unlock-Screen rendert keinen Hero — Branding-Header
          // ist hier gewuenscht.
          hideHeaderLogo: false,
        }}
      >
        <UnlockForm
          slug={slug}
          meta={meta}
          urlToken={urlToken}
          requirePassword={needsLinkPassword}
          onUnlocked={async () => {
            setNeedsLinkPassword(false);
            const { gallery: g2 } = await api.getPublicGallery(slug);
            setMeta(g2);
            await loadFiles();
          }}
        />
      </GalleryShell>
    );
  }

  return (
    <GalleryShell
      branding={meta.branding}
      faviconUrl={meta.faviconUrl}
      overrides={{
        colorBackground: meta.colors.background,
        colorAccent: meta.colors.accent,
        footerMarkdown: meta.footerMarkdown,
        fontHeading: meta.fonts.heading,
        fontBody: meta.fonts.body,
        hideHeaderLogo: !!meta.header.eventLogoUrl,
      }}
    >
      {meta.viaCustomer && <BackToPortal />}
      <RefreshUrlsProvider value={refreshUrls}>
      <GalleryView
        meta={meta}
        slug={slug}
        files={files ?? []}
        mySelections={mySelections}
        myCommentFileIds={myCommentFileIds}
        finalizedAt={finalizedAt}
        canSelect={canSelect}
        canComment={canComment}
        printShopAvailable={printShopAvailable}
        onSelectionChange={(fileId, sel) =>
          setMySelections((prev) => ({ ...prev, [fileId]: sel }))
        }
        onFinalize={async () => {
          // Fehler gehen an GalleryView (zeigt sie im Bestätigungsdialog).
          const res = await api.finalizeSelection(slug);
          setFinalizedAt(res.finalizedAt);
        }}
        onReopen={async () => {
          await api.reopenSelection(slug);
          setFinalizedAt(null);
        }}
      />
      </RefreshUrlsProvider>
    </GalleryShell>
  );
}

/** Schmale Leiste über der Galerie, wenn sie über das Kundenportal
 *  geöffnet wurde (#100): ein Klick zurück zu allen Galerien des Kunden. */
function BackToPortal() {
  const t = useT();
  // Zurück dorthin, wo der Kunde im Portal war (Übersicht oder Ordner);
  // das Portal merkt sich die Seite beim Anzeigen.
  const [href, setHref] = useState("/c");
  useEffect(() => {
    try {
      const v = sessionStorage.getItem(PORTAL_RETURN_KEY);
      if (v && v.startsWith("/c")) setHref(v);
    } catch {
      /* Storage gesperrt: Übersicht */
    }
  }, []);
  return (
    <div className="px-4 sm:px-6 md:px-12 pt-3">
      <Link
        href={href}
        prefetch={false}
        className="inline-flex items-center gap-1.5 text-ui-sm opacity-70 hover:opacity-100 transition-opacity duration-motion"
        style={{ color: "var(--brand-fg)" }}
      >
        <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10 3L5 8l5 5" />
        </svg>
        {t("customerPortal.backToPortal")}
      </Link>
    </div>
  );
}

/** Stabiler Fehler-Code eines API-Fehlers (fällt auf die Message zurück),
 *  zum Verzweigen — nie den übersetzten Anzeigetext dafür nehmen. */
function errorCode(err: unknown): string {
  if (err instanceof ApiError && err.code) return err.code;
  if (err instanceof Error) return err.message;
  return "";
}
