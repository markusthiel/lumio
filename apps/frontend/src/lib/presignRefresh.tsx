"use client";

/**
 * Frische presigned Storage-URLs für lange offene Galerie-Seiten (#95).
 *
 * Die API signiert alle Bild-URLs (thumb/preview/web/video) EINMAL beim
 * Laden der Galerie, mit 1 h Gültigkeit (PRESIGN_GET_TTL in
 * apps/api/src/services/storage.ts). Bleibt eine Seite länger offen,
 * zeigen Slideshow und Lightbox danach schwarze/leere Bilder — der
 * Object-Storage antwortet mit 403, ohne CORS-Header, im Browser sieht
 * das wie ein Netzwerkfehler aus.
 *
 * Lösung: Die Seite lädt ihre Galerie-Daten (und damit neu signierte
 * URLs) rechtzeitig nach:
 *   - periodisch, sobald die URLs älter als STALE_AFTER_MS sind
 *     (Check alle CHECK_EVERY_MS, nur bei sichtbarem Tab),
 *   - beim Zurückkehren in den Tab (visibilitychange),
 *   - als Notbremse, wenn ein Bild nicht lädt und die URLs schon eine
 *     Weile alt sind (Komponenten rufen useRefreshUrls()(ERROR_MIN_AGE_MS)).
 *
 * Das Alters-Gate verhindert Endlos-Reloads bei Bildern, die aus einem
 * anderen Grund kaputt sind, und toleriert eine verstellte Client-Uhr.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from "react";

/** URLs gelten 60 min — wir erneuern nach 50 min. */
export const STALE_AFTER_MS = 50 * 60 * 1000;
/** Bei einem Ladefehler nur neu laden, wenn die URLs mindestens so alt
 *  sind. Jünger = kein Ablauf-Problem, also kein Reload. */
export const ERROR_MIN_AGE_MS = 20 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 1000;

/** Lädt neu, falls die URLs älter als minAgeMs sind (Default: STALE_AFTER_MS). */
export type RefreshUrls = (minAgeMs?: number) => Promise<void>;

const noop: RefreshUrls = async () => {};
const RefreshUrlsContext = createContext<RefreshUrls>(noop);

export function RefreshUrlsProvider({
  value,
  children,
}: {
  value: RefreshUrls;
  children: ReactNode;
}) {
  return (
    <RefreshUrlsContext.Provider value={value}>
      {children}
    </RefreshUrlsContext.Provider>
  );
}

/** Für Bild-Komponenten: im onError aufrufen, z. B. refresh(ERROR_MIN_AGE_MS). */
export function useRefreshUrls(): RefreshUrls {
  return useContext(RefreshUrlsContext);
}

/**
 * Hält die presigned URLs einer Seite frisch.
 *
 * @param reload  lädt die Galerie-Daten neu (liefert neu signierte URLs)
 * @param enabled erst aktivieren, wenn die Daten tatsächlich geladen sind
 *                (z. B. nicht vor dem Entsperren einer Kundengalerie)
 * @returns refresh-Funktion — an RefreshUrlsProvider weiterreichen
 */
export function usePresignRefresh(
  reload: () => Promise<unknown>,
  enabled: boolean
): RefreshUrls {
  const loadedAt = useRef(Date.now());
  const inflight = useRef<Promise<void> | null>(null);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  // Beim Aktivieren (= Daten gerade geladen) die Uhr neu starten.
  useEffect(() => {
    if (enabled) loadedAt.current = Date.now();
  }, [enabled]);

  const refresh = useCallback<RefreshUrls>(
    (minAgeMs = STALE_AFTER_MS) => {
      if (!enabled) return Promise.resolve();
      if (inflight.current) return inflight.current;
      if (Date.now() - loadedAt.current < minAgeMs) return Promise.resolve();
      const p = (async () => {
        try {
          await reloadRef.current();
          loadedAt.current = Date.now();
        } catch {
          // Nächster Check / nächster Fehler versucht es erneut.
        } finally {
          inflight.current = null;
        }
      })();
      inflight.current = p;
      return p;
    },
    [enabled]
  );

  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const timer = window.setInterval(tick, CHECK_EVERY_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [enabled, refresh]);

  return refresh;
}
