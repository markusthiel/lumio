"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useParams } from "next/navigation";
import Link from "next/link";
import {
  api,
  ApiError,
  type CustomerLabelMode,
  type GalleryDetail,
  type GalleryFile,
  type Tag,
} from "@/lib/api";
import { uploadFiles, type UploadProgress } from "@/lib/upload";
import { useImageZoom } from "@/lib/useImageZoom";
import { useShowFilenames } from "@/lib/useShowFilenames";
import { VideoPlayer } from "@/components/gallery/VideoPlayer";
import { ERROR_MIN_AGE_MS, usePresignRefresh } from "@/lib/presignRefresh";
import { parseFilenameFilter } from "@/lib/filenameFilter";
import {
  emptyMetaFilter,
  matchesMetaFilter,
  metaFilterActive,
  type MetaFilterState,
} from "@/lib/metaFilter";
import { MetaFilter } from "@/components/studio/MetaFilter";
import { CheckIcon } from "@/components/ui/CheckIcon";
import { SharePanel } from "@/components/studio/SharePanel";
import { GalleryHeaderEditor } from "@/components/studio/GalleryHeaderEditor";
import { GallerySlugEditor } from "@/components/studio/GallerySlugEditor";
import { GalleryDetailsEditor } from "@/components/studio/GalleryDetailsEditor";
import { GalleryShareSection } from "@/components/studio/GalleryShareSection";
import { GalleryPagesSection } from "@/components/studio/GalleryPagesSection";
import { SectionsEditor } from "@/components/studio/SectionsEditor";
import { GalleryChapterFilter } from "@/components/studio/GalleryChapterFilter";
import { pathOf, useFolders } from "@/lib/folders";
import { UploadLinksSection } from "@/components/studio/UploadLinksSection";
import { RejectDialog } from "@/components/studio/RejectDialog";
import { DuplicatesDialog } from "@/components/studio/DuplicatesDialog";
import { deleteInChunks } from "@/lib/delete-in-chunks";
import { SlowConnectionToggle } from "@/components/upload/SlowConnectionToggle";
import { useSlowConnection } from "@/lib/useSlowConnection";
import { PageHeader } from "@/components/studio/PageHeader";
import { AutoTagsToolbar } from "@/components/studio/AutoTagsToolbar";
import { ProofingPanel } from "@/components/studio/ProofingPanel";
import { StatsPanel } from "@/components/studio/StatsPanel";
import { GalleryFileTagFilter } from "@/components/studio/GalleryFileTagFilter";
import { BulkSelectionActions } from "@/components/studio/BulkSelectionActions";
import { TagPicker } from "@/components/studio/TagPicker";
import {
  UploadTagsField,
  resolveUploadTags,
  type UploadTagEntry,
} from "@/components/studio/UploadTagsField";
import { Button } from "@/components/ui";
import { useT } from "@/lib/i18n";
import { useGalleryEvents } from "@/lib/useGalleryEvents";
import {
  DndContext,
  DragOverlay,
  type DragEndEvent,
  type DragStartEvent,
  PointerSensor,
  TouchSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  useSortable,
  sortableKeyboardCoordinates,
  arrayMove,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useErrorText } from "@/lib/error-i18n";
import { fileErrorText } from "@/lib/file-error-text";
import { useConfirm } from "@/components/ui/dialogs";
import { shouldIgnoreShortcut } from "@/lib/keyboard";
import {
  DownloadVersionPicker,
  flagsFromVersions,
  versionsFromFlags,
} from "@/components/studio/DownloadVersionPicker";

// accept-Liste fürs Upload-<input>. Hintergrund: ohne accept gibt der
// iOS/iPadOS-Foto-Picker bei einem ausgewählten VIDEO beim Bestätigen
// nichts an die Seite zurück (Bilder schon) — das Picker-Fenster bleibt
// einfach offen. Mit image/*+video/* funktioniert die Übergabe. Damit im
// Studio trotzdem alle unterstützten Typen wählbar bleiben, listen wir
// RAW/HEIC/PDF zusätzlich per Extension auf. WICHTIG: accept gilt nur für
// den Datei-Dialog, NICHT für Drag&Drop — Desktop-Uploads (auch exotische
// Typen) sind davon unberührt.
const UPLOAD_ACCEPT = [
  "image/*",
  "video/*",
  "application/pdf",
  ".pdf",
  ".heic", ".heif", ".heics", ".heifs",
  ".cr2", ".cr3", ".crw", ".nef", ".nrw", ".arw", ".srf", ".sr2",
  ".raf", ".dng", ".orf", ".pef", ".ptx", ".rw2", ".x3f",
  ".3fr", ".fff", ".iiq", ".mef", ".mrw", ".erf",
].join(",");

// Bytes → "X.X GB" / "Y MB" / "Z KB". 1024-basiert, Labels wie GB/MB
// passend zur Dropzone-Anzeige (die maxUploadMib ebenfalls /1024 als GB
// rechnet). Nur für User-facing Größenangaben beim Upload.
function formatFileSize(bytes: number): string {
  const GB = 1024 * 1024 * 1024;
  const MB = 1024 * 1024;
  if (bytes >= GB) {
    const gb = bytes / GB;
    return `${gb.toFixed(gb >= 10 ? 0 : 1)} GB`;
  }
  if (bytes >= MB) return `${Math.round(bytes / MB)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export default function GalleryDetailPage() {
  const confirm = useConfirm();
  const errText = useErrorText();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = params.id;
  const t = useT();
  const folderData = useFolders();
  const [gallery, setGallery] = useState<GalleryDetail | null>(null);
  // Tags für die nächsten Uploads (#98) — bleiben stehen, bis man sie
  // entfernt, damit mehrere Ordner nacheinander dieselben bekommen.
  const [uploadTags, setUploadTags] = useState<UploadTagEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploads, setUploads] = useState<Record<string, UploadProgress>>({});
  // Counter für Files, die der User gerade rein gezogen hat, aber für die
  // der Init-Call ans Backend noch läuft. Bei vielen Files (z.B. 1000)
  // dauert das mehrere Sekunden — ohne diesen Counter würde der User
  // sehen "Nichts passiert" obwohl der Browser fleißig Init-Chunks
  // hochpumpt. Wird beim Init-Response pro File dekrementiert (im
  // onProgress wenn status erstmalig 'queued' wird).
  const [pendingInitCount, setPendingInitCount] = useState(0);
  // Dup-Dialog: gezeigt wenn der User Files gedropped hat, deren
  // Dateinamen schon in der Galerie existieren. User entscheidet
  // ob nur neue, alle (auch Duplikate), oder gar nicht hochgeladen
  // werden soll.
  const [dupDialog, setDupDialog] = useState<{
    duplicates: File[];
    newFiles: File[];
  } | null>(null);
  // Duplikate-finden-Modal: SHA-256-basierter Scan der Galerie nach
  // bit-genau identischen Files. Eigenes State weil unabhaengig vom
  // dupDialog (das ist Filename-Konflikt beim Drop, dieser hier ist
  // Inhalt-Vergleich im Bestand).
  const [showDuplicatesDialog, setShowDuplicatesDialog] = useState(false);
  // Slow-Connection-Modus fuer Uploads. Beeinflusst die Anzahl
  // paralleler Streams (1 seriell statt 4 Bilder + 2 Videos). Auto-Detect via
  // navigator.connection oder manuell via Toggle. Wird beim
  // uploadFiles-Aufruf in den options.slowConnection durchgereicht.
  const { slow: slowConnection } = useSlowConnection();
  const [dragOver, setDragOver] = useState(false);
  const [togglingStatus, setTogglingStatus] = useState(false);
  // Feature-Flags des Tenants — beim Mount via me() geladen. Bestimmt
  // ob optionale UI-Bereiche (z.B. Print-Shop-Override-Toggle) gerendert
  // werden. Wenn null: noch nicht geladen, Toggle erstmal versteckt.
  const [tenantFeatures, setTenantFeatures] = useState<string[] | null>(null);
  // Current user's tenant-wide role, fetched alongside tenantFeatures on
  // the same api.me() call — used to gate the gallery-slug editor to
  // owners only (changing it breaks previously shared links).
  const [role, setRole] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await api.me();
        if (!cancelled) {
          setTenantFeatures(r.features ?? []);
          setRole(r.user?.role ?? null);
        }
      } catch {
        if (!cancelled) setTenantFeatures([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Effektives Pro-File-Upload-Limit für die Drop-Zone-Anzeige.
  // Wird aus den Tenant-Settings beim Page-Load geholt; bis das da
  // ist null → Anzeige fällt auf den Hinweis ohne Größenangabe zurück.
  const [maxUploadMib, setMaxUploadMib] = useState<number | null>(null);

  // Live-Activity-Toasts: Aktionen des Kunden zeigen wir kurz oben an.
  // Wir halten max 4 gleichzeitig im State, sonst staucht sich das bei
  // schneller Aktivität (Kunde klickt sich durch 30 Bilder durch).
  // Jeder Toast hat eine eindeutige id für die React-Key-Stabilität.
  const [activity, setActivity] = useState<
    Array<{ id: string; text: string }>
  >([]);
  const activityCounter = useRef(0);
  const pushActivity = useCallback((text: string) => {
    activityCounter.current += 1;
    const id = `a${activityCounter.current}`;
    setActivity((prev) => [...prev.slice(-3), { id, text }]);
    // Nach 4s ausblenden — räumt sich selbst, kein Memory-Leak
    setTimeout(() => {
      setActivity((prev) => prev.filter((a) => a.id !== id));
    }, 4000);
  }, []);

  // Bulk-Selection
  // Grid-Modus: Ansehen (Klick öffnet Lightbox), Auswählen (Checkboxen +
  // Bulk), Sortieren (Drag-and-Drop). Trennt die drei Aktionen klar, damit
  // das Sortieren nicht mehr dauernd "im Weg" ist.
  const [gridMode, setGridMode] = useState<"view" | "select" | "sort">(
    "view"
  );
  const selectionMode = gridMode === "select";
  // Dateinamen in den Studio-Ansichten. Geraete-Praeferenz, unabhaengig
  // davon was der Kunde sieht (das ist gallery.customerLabelMode).
  const { showFilenames, toggleFilenames } = useShowFilenames();
  // Lightbox: ID des aktuell groß angezeigten Files (null = geschlossen).
  const [lightboxId, setLightboxId] = useState<string | null>(null);
  // Sub-Umschaltung im "Auswahl & Statistik"-Tab.
  const [insightsView, setInsightsView] = useState<"selection" | "stats">(
    "selection"
  );
  // Aktuell gezogenes File im Sortier-Modus — für die schwebende
  // DragOverlay-Vorschau, die dem Finger/Cursor folgt.
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkPending, setBulkPending] = useState(false);
  // Eigener Confirm-Dialog statt window.confirm. iPhone Safari kann
  // window.confirm verschlucken nach langem Render (z.B. nach Select-
  // All von 1000+ Files). Eigener Dialog ist robuster und sieht
  // konsistent zur uebrigen UI aus.
  //
  // Generalisiert ueber action-Type: Bulk-Aktionen aus dem Auswahl-
  // Modus ('delete' selected files), Cleanup-Aktionen aus den
  // Bannern (stuck/failed). Der onConfirm-Callback macht den
  // eigentlichen Backend-Call.
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    message: string;
    /** Button-Label fuer die Bestaetigung (z.B. 'Löschen'). */
    confirmLabel: string;
    /** Button-Variant — danger für irreversibles, sonst primary. */
    confirmVariant: "danger" | "primary";
    /** Hint waehrend pending=true (z.B. 'Lösche 1300 Dateien…'). */
    pendingLabel?: string;
    onConfirm: () => Promise<void>;
  } | null>(null);
  // Inline-Fehlermeldung statt alert() — alert() wird auf iOS Safari
  // ebenfalls manchmal verschluckt nach laengeren async-Operationen.
  const [bulkError, setBulkError] = useState<string | null>(null);

  // File-Filter: 'all' (default) oder 'pending' (nur wartende
  // Upload-Link-Files). Wird auch via Header-Counter gesteuert,
  // der direkt darauf umschaltet.
  const [fileFilter, setFileFilter] = useState<"all" | "pending">("all");
  // File-Tag-Filter: Set von Tag-IDs. UND-Semantik (File muss ALLE
  // ausgewaehlten Tags haben). Zustand liegt hier oben damit die Filter-
  // Bar und das File-Grid synchron sind.
  const [tagFilter, setTagFilter] = useState<Set<string>>(new Set());
  // Dateinamen-Filter (#90): Text, Platzhalter oder /Regex/.
  const [nameFilter, setNameFilter] = useState("");
  // Metadaten-Filter (#91): Format, Kamera, Objektiv, Brennweite.
  const [metaFilter, setMetaFilter] = useState<MetaFilterState>(emptyMetaFilter);
  // Kapitel-Filter im Raster (#73): "" = alle, "none" = ohne Kapitel.
  const [chapterFilter, setChapterFilter] = useState<string>("");

  // Detailseiten-Tabs: gruppiert die sehr volle Seite in Bilder / Teilen /
  // Auswahl & Statistik / Einstellungen. Reine Anzeige-Umschaltung — alle
  // Daten/Handler bleiben in dieser Komponente, kein Neuladen beim Wechsel.
  const [tab, setTab] = useState<
    "images" | "share" | "insights" | "settings"
  >("images");

  // DnD-Sensoren (siehe Sprint 17)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 250, tolerance: 8 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  const openLightbox = useCallback((id: string) => setLightboxId(id), []);

  // Reihenfolge der aktuell sichtbaren Kacheln (nach Filtern) — für
  // Shift-Klick-Bereiche und Strg/Cmd+A. Als Ref, damit toggleSelected
  // stabil bleibt (sonst bricht das memo der FileTiles).
  const visibleIdsRef = useRef<string[]>([]);
  // Anker für Shift-Klick: die zuletzt per normalem Klick umgeschaltete
  // Kachel, plus ob sie dabei aus- oder abgewählt wurde.
  const selectAnchorRef = useRef<{ id: string; select: boolean } | null>(
    null
  );

  const toggleSelected = useCallback((fileId: string, shiftKey = false) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const anchor = selectAnchorRef.current;
      const ids = visibleIdsRef.current;
      const from = anchor ? ids.indexOf(anchor.id) : -1;
      const to = ids.indexOf(fileId);
      if (shiftKey && anchor && from !== -1 && to !== -1) {
        // Bereich zwischen Anker und Ziel übernimmt den Zustand des
        // Ankers (wie im Dateimanager). Anker bleibt stehen, damit
        // mehrere Shift-Klicks den Bereich verschieben können.
        const [a, b] = from < to ? [from, to] : [to, from];
        for (let i = a; i <= b; i++) {
          if (anchor.select) next.add(ids[i]);
          else next.delete(ids[i]);
        }
        return next;
      }
      const select = !next.has(fileId);
      if (select) next.add(fileId);
      else next.delete(fileId);
      selectAnchorRef.current = { id: fileId, select };
      return next;
    });
  }, []);

  // Strg/Cmd+A im Auswahl-Modus: alle sichtbaren Dateien auswählen statt
  // den Seitentext zu markieren (#79). In Eingabefeldern bleibt das
  // normale Verhalten.
  useEffect(() => {
    if (!selectionMode || tab !== "images") return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "a") return;
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))
      ) {
        return;
      }
      e.preventDefault();
      setSelected(new Set(visibleIdsRef.current));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectionMode, tab]);

  const exitSelectionMode = useCallback(() => {
    setGridMode("view");
    setSelected(new Set());
    selectAnchorRef.current = null;
  }, []);

  const handleDragEnd = useCallback(
    async (e: DragEndEvent) => {
      setActiveDragId(null);
      if (!gallery || !e.over || e.active.id === e.over.id) return;
      const files = gallery.files;
      const fromIdx = files.findIndex((f) => f.id === e.active.id);
      const toIdx = files.findIndex((f) => f.id === e.over!.id);
      if (fromIdx < 0 || toIdx < 0) return;

      const next = arrayMove(files, fromIdx, toIdx);
      const previous = files;
      setGallery({ ...gallery, files: next });

      try {
        await api.reorderFiles({
          galleryId: gallery.id,
          order: next.map((f, i) => ({ id: f.id, sortIndex: i })),
        });
      } catch (err) {
        console.error("reorder failed:", err);
        setGallery({ ...gallery, files: previous });
      }
    },
    [gallery]
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const { gallery } = await api.getGallery(id);
      setGallery(gallery);

      // Uploads-State mit der frischen Galerie abgleichen. Wenn ein
      // Eintrag in `uploads` (oben in der UI als "wird verarbeitet"
      // dargestellt) inzwischen in der DB den Status `ready` hat,
      // räumen wir den Eintrag nach kurzem Delay raus. Das deckt
      // zwei Wege ab:
      //   1. Polling-Fallback hat geladen und der WS-Event ist nie
      //      gekommen (Connection-Drop)
      //   2. Page wurde gerade frisch betreten und der Upload-Tracker
      //      war noch alt
      const readyIds = new Set(
        gallery.files
          .filter((f) => f.status === "ready" || f.status === "failed")
          .map((f) => f.id)
      );
      setUploads((prev) => {
        let changed = false;
        const next: typeof prev = { ...prev };
        for (const [fileId, upload] of Object.entries(prev)) {
          if (
            readyIds.has(fileId) &&
            upload.status !== "ready" &&
            upload.status !== "failed"
          ) {
            next[fileId] = { ...upload, status: "ready", progress: 1 };
            changed = true;
            // Verzögert raus
            setTimeout(() => {
              setUploads((cur) => {
                if (!cur[fileId]) return cur;
                const updated = { ...cur };
                delete updated[fileId];
                return updated;
              });
            }, 2000);
          }
        }
        return changed ? next : prev;
      });

      return gallery;
    } catch (err) {
      if (err instanceof Error && err.message.includes("401")) {
        router.replace("/login");
      }
      return null;
    } finally {
      setLoading(false);
    }
  }, [id, router]);

  // Presigned Bild-URLs leben 1 h — bei länger offener Seite die Galerie
  // rechtzeitig neu laden, sonst bleibt die Großansicht schwarz (#95).
  const reloadForUrls = useCallback(async () => {
    if (!(await load())) throw new Error("reload failed");
  }, [load]);
  const refreshUrls = usePresignRefresh(reloadForUrls, gallery !== null);

  // Bulk-Approve: alle ausgewählten pending-Files in einem Call
  // freigeben. Backend filtert no-ops raus (Files die schon visible
  // sind), wir kriegen die Anzahl tatsächlich freigegebener zurück.
  const approveSelected = useCallback(async () => {
    if (!gallery) return;
    const ids = Array.from(selected);
    if (ids.length === 0) return;
    setBulkPending(true);
    try {
      const res = await api.approveUploadedFilesBulk(gallery.id, ids);
      pushActivity(
        t("studio.uploadLinks.bulkApproved", { count: res.approved.length })
      );
      setSelected(new Set());
      // file.visibility-Events vom WS aktualisieren den File-State,
      // aber wir laden defensiv noch mal — schneller UI-Feedback.
      await load();
    } finally {
      setBulkPending(false);
    }
  }, [gallery, selected, pushActivity, t, load]);

  // Quickaction für die ganze Galerie — alle wartenden Files in
  // einem Call freigeben. Ohne Selection-Mode erreichbar.
  const approveAllPending = useCallback(async () => {
    if (!gallery) return;
    const pendingIds = gallery.files
      .filter(
        (f) =>
          f.uploadedVia === "upload_link" && f.publicVisibility === "hidden"
      )
      .map((f) => f.id);
    if (pendingIds.length === 0) return;
    if (
      !(await confirm({ message: t("studio.uploadLinks.confirmApproveAll", { count: pendingIds.length }) }))
    ) {
      return;
    }
    setBulkPending(true);
    try {
      const res = await api.approveUploadedFilesBulk(gallery.id, pendingIds);
      pushActivity(
        t("studio.uploadLinks.bulkApproved", { count: res.approved.length })
      );
      await load();
    } finally {
      setBulkPending(false);
    }
  }, [gallery, pushActivity, t, load]);

  // Ganze Galerie einmalig nach Dateiname / Aufnahmedatum sortieren
  // (#71). Überschreibt die manuelle Reihenfolge, daher vorher fragen.
  // Danach bleibt man im Sortier-Modus und kann per Drag nachjustieren.
  const [sortingBy, setSortingBy] = useState<"filename" | "takenAt" | null>(
    null
  );
  const sortGalleryBy = useCallback(
    async (by: "filename" | "takenAt") => {
      if (!gallery) return;
      if (
        !(await confirm({
          message:
            by === "filename"
              ? t("studio.sortByFilenameConfirm")
              : t("studio.sortByTakenConfirm"),
        }))
      ) {
        return;
      }
      setSortingBy(by);
      try {
        await api.sortFiles({ galleryId: gallery.id, by });
        await load();
        pushActivity(t("studio.sortDone"));
      } catch (err) {
        console.error("sort failed:", err);
        pushActivity(t("studio.sortFailed"));
      } finally {
        setSortingBy(null);
      }
    },
    [gallery, confirm, pushActivity, t, load]
  );

  // Reject-Dialog State. dialogTarget kann sein:
  //   { type: 'single', fileId }   → ein File ablehnen
  //   { type: 'bulk', fileIds: [] } → mehrere mit gemeinsamem Grund
  //   null                          → kein Dialog offen
  const [rejectDialog, setRejectDialog] = useState<
    | { type: "single"; fileId: string }
    | { type: "bulk"; fileIds: string[] }
    | null
  >(null);

  const performReject = useCallback(
    async (reason: string | null) => {
      if (!gallery || !rejectDialog) return;
      setBulkPending(true);
      try {
        if (rejectDialog.type === "single") {
          await api.rejectUploadedFile(
            gallery.id,
            rejectDialog.fileId,
            reason
          );
          pushActivity(t("studio.uploadLinks.rejectedToast", { count: 1 }));
        } else {
          const res = await api.rejectUploadedFilesBulk(
            gallery.id,
            rejectDialog.fileIds,
            reason
          );
          pushActivity(
            t("studio.uploadLinks.rejectedToast", {
              count: res.rejected.length,
            })
          );
          setSelected(new Set());
        }
        setRejectDialog(null);
        await load();
      } finally {
        setBulkPending(false);
      }
    },
    [gallery, rejectDialog, pushActivity, t, load]
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Tenant-Settings einmalig laden für die Upload-Limit-Anzeige.
  // Separat vom load() weil das pro Tenant gilt, nicht pro Gallery —
  // ändert sich also nicht mit der Page-Navigation. Wenn der User
  // das Limit in den Settings ändert während er auf der Galerie-
  // Page ist, sieht er den neuen Wert erst beim nächsten Page-Load
  // (kein WS für Settings-Updates).
  useEffect(() => {
    void api
      .getTenantSettings()
      .then((res) => {
        setMaxUploadMib(
          res.tenant.maxUploadMib ?? res.uploadLimits.defaultMib
        );
      })
      .catch(() => {
        // Wenn der Fetch scheitert: Anzeige bleibt ohne Größenangabe.
        // Validierung passiert eh server-seitig, Anzeige ist nur Hinweis.
      });
  }, []);

  // WebSocket-Subscription für Live-Updates
  useGalleryEvents(gallery?.id, (event) => {
    if (event.type === "file.status") {
      setGallery((g) => {
        if (!g) return g;
        const idx = g.files.findIndex((f) => f.id === event.fileId);
        if (idx < 0) {
          void load();
          return g;
        }
        const next = [...g.files];
        next[idx] = {
          ...next[idx],
          status: event.status,
          width: event.width ?? next[idx].width,
          height: event.height ?? next[idx].height,
        };
        return { ...g, files: next };
      });

      // Uploads-Liste oben in der UI ebenfalls aktualisieren — sonst
      // bleibt der Eintrag ewig auf "processing 100 %" hängen, selbst
      // wenn das File längst fertig verarbeitet ist (der Upload-Code
      // sendet kein "ready"-Update, weil S3-Upload + Worker-Encoding
      // zwei getrennte Stufen sind und nur die erste durch upload.ts
      // observed wird).
      //
      // Strategie:
      //   - status=ready  → nach 2 s aus der Liste entfernen (kurzer
      //                     Bestätigungs-Flash für den User, dann weg)
      //   - status=failed → Eintrag bleibt mit Fehler-Status, damit
      //                     der User die Datei nicht übersieht
      //   - status=processing/uploading → State spiegeln (passiert i.d.R.
      //                     nicht über WS, weil der Upload-Code das schon
      //                     macht; defensiv für später)
      //   - status=hidden → wie ready: versteckte Dateien bleiben es auch
      //                     nach der Verarbeitung
      const processed = event.status === "ready" || event.status === "hidden";
      setUploads((prev) => {
        const existing = prev[event.fileId];
        if (!existing) return prev;
        if (processed) {
          // Eintrag noch kurz auf "ready" setzen, dann timer entfernt ihn
          return {
            ...prev,
            [event.fileId]: { ...existing, status: "ready", progress: 1 },
          };
        }
        return {
          ...prev,
          [event.fileId]: {
            ...existing,
            status: event.status as typeof existing.status,
          },
        };
      });
      if (processed) {
        // Nach 2 s aus der Upload-Liste rauswerfen — File ist jetzt
        // im normalen Galerie-Grid drunter sichtbar, kein doppeltes
        // UI-Element mehr nötig.
        setTimeout(() => {
          setUploads((prev) => {
            if (!prev[event.fileId]) return prev;
            const next = { ...prev };
            delete next[event.fileId];
            return next;
          });
        }, 2000);
        if (event.status === "ready") void load();
      }
    } else if (event.type === "file.deleted") {
      setGallery((g) =>
        g ? { ...g, files: g.files.filter((f) => f.id !== event.fileId) } : g
      );
    } else if (event.type === "file.added") {
      void load();
    } else if (event.type === "file.visibility") {
      // Approve/hide vom Studio oder anderem Tab — File-Liste neu laden,
      // damit Tile-Badges + publicVisibility-Feld konsistent sind.
      setGallery((g) => {
        if (!g) return g;
        const idx = g.files.findIndex((f) => f.id === event.fileId);
        if (idx < 0) return g;
        const next = [...g.files];
        next[idx] = { ...next[idx], publicVisibility: event.publicVisibility };
        return { ...g, files: next };
      });
    } else if (event.type === "upload_link.received") {
      // Externer Uploader hat ein File hochgeladen via Upload-Link.
      // Activity-Toast + Galerie reloaden, damit das neue File mit
      // pending-Badge auftaucht.
      pushActivity(
        `${t("studio.uploadLinks.pendingHint")}: ${event.filename}`
      );
      void load();
    } else if (event.type === "selection.changed") {
      // Wir laden hier NICHT die ganze Galerie neu — das ist teuer und der
      // Counter im Customer-View ist hier sowieso nicht sichtbar. Stattdessen
      // ein dezenter Toast, plus ein vollständiger Reload erst wenn der
      // Studio-Nutzer die Auswahl-Übersicht (`/proofing`) öffnet.
      //
      // Was hier sinnvoll wäre, wenn das Studio später einen Live-Marker
      // auf den Tiles haben soll: pro File ein {liked: boolean, color}-
      // Mapping pflegen. Heute ist das Studio-Tile-UI nicht auf Selection-
      // Display ausgelegt, das ist alles im Proofing-Tab. Wir bleiben
      // pragmatisch.
      const filename = gallery?.files.find((f) => f.id === event.fileId)
        ?.originalFilename ?? "(unbekannt)";
      const who = event.accessLabel ?? t("studio.liveCustomerGeneric");
      let action = "";
      if (event.liked) action = t("studio.liveActionLiked");
      else if (event.color)
        action = t("studio.liveActionColored", { color: event.color });
      else if (event.rating !== null)
        action = t("studio.liveActionRated", { rating: event.rating });
      else action = t("studio.liveActionCleared");
      pushActivity(`${who}: ${action} — ${filename}`);
    } else if (event.type === "comment.posted") {
      const filename = gallery?.files.find((f) => f.id === event.fileId)
        ?.originalFilename ?? "(unbekannt)";
      pushActivity(
        `${event.authorLabel}: ${t("studio.liveActionCommented")} — ${filename}`
      );
    } else if (event.type === "selection.finalized") {
      const who = event.accessLabel ?? t("studio.liveCustomerGeneric");
      pushActivity(
        `${who}: ${t("studio.liveActionFinalized", { count: event.count })}`
      );    } else if (event.type === "selection.reopened") {
      const who = event.accessLabel ?? t("studio.liveCustomerGeneric");
      pushActivity(`${who}: ${t("studio.liveActionReopened")}`);
    }
  });

  // Fallback-Polling, falls die WS-Verbindung mal weg ist
  useEffect(() => {
    if (!gallery) return;
    const hasTransient = gallery.files.some(
      (f) => f.status === "processing" || f.status === "uploading"
    );
    if (hasTransient && !pollTimer.current) {
      pollTimer.current = setInterval(() => void load(), 10_000);
    } else if (!hasTransient && pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
    return () => {
      if (pollTimer.current) {
        clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [gallery, load]);

  // Wenn ein Upload wegen Plan-Limit fehlschlägt (402 vom API), zeigen
  // wir einen Dialog statt einer stillen Konsolen-Meldung. Andere Fehler
  // landen normal im Catch und werden später als Toast angezeigt.
  const [limitDialog, setLimitDialog] = useState<{
    title: string;
    message: string;
  } | null>(null);

  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    const arr = Array.from(files);

    // iCloud-Falle: Wenn Fotos nur als Thumbnail lokal liegen und das
    // Original noch in iCloud ist, liefert Safari/iOS teils ein File mit
    // size 0. Das Backend würde das mit 413/400 ablehnen — wir fangen es
    // hier ab und sagen dem User konkret was zu tun ist, statt einen
    // stillen Fehlschlag zu produzieren.
    const zeroSize = arr.filter((f) => f.size === 0);
    let usable = arr.filter((f) => f.size > 0);

    if (zeroSize.length > 0) {
      setLimitDialog({
        title:
          zeroSize.length === arr.length
            ? t("studio.zeroSizeTitleAll")
            : t("studio.zeroSizeTitleSome", { count: zeroSize.length, total: arr.length }),
        message: t("studio.zeroSizeMessage"),
      });
    }

    // Größen-Limit pro File schon im Browser prüfen. Der Server lehnt zu
    // große Files mit 413 ab — und zwar (Stand Backend) für den GANZEN
    // Init-Batch. Wir filtern sie hier raus, damit eine einzige zu große
    // Datei (z.B. ein ProRes-Master aus Final Cut) nicht die gültigen
    // Dateien mitreißt, und sagen konkret welche und warum. maxUploadMib
    // ist das effektive Pro-File-Limit (Tenant-Setting oder ENV-Default),
    // dasselbe, das die Dropzone anzeigt.
    if (maxUploadMib !== null && usable.length > 0) {
      const maxBytes = maxUploadMib * 1024 * 1024;
      const tooLarge = usable.filter((f) => f.size > maxBytes);
      if (tooLarge.length > 0) {
        const MAX_LISTED = 6;
        const names = tooLarge
          .slice(0, MAX_LISTED)
          .map((f) => `${f.name} (${formatFileSize(f.size)})`)
          .join(", ");
        const more = tooLarge.length - MAX_LISTED;
        const list = more > 0 ? `${names} … (+${more})` : names;
        setLimitDialog({
          title:
            tooLarge.length === usable.length
              ? t("studio.tooLargeTitleAll")
              : t("studio.tooLargeTitleSome", {
                  count: tooLarge.length,
                  total: usable.length,
                }),
          message: t("studio.tooLargeMessage", {
            limit: formatFileSize(maxBytes),
            files: list,
          }),
        });
        usable = usable.filter((f) => f.size <= maxBytes);
      }
    }

    if (usable.length === 0) return;

    // Dup-Erkennung: Filenames vergleichen mit denen die schon in der
    // Galerie existieren ODER aktuell in der Upload-Pipeline sind
    // (noch nicht in gallery.files weil load() erst nach Init kommt).
    // status-unabhängig — auch ein File das gerade erst hochgeladen
    // wird (status=uploading/processing) wollen wir als Duplikat
    // zählen, sonst lädt der User parallel zweimal das gleiche.
    // 'rejected'-Files würden wir theoretisch wieder zulassen, aber
    // pragmatisch: User soll erst die Reject-Files explizit löschen
    // statt automatisch zu re-uploaden — sonst überschreibt er
    // versehentlich den Reject-Status und die Datei kommt wieder.
    const existingNames = new Set<string>([
      ...(gallery?.files.map((f) => f.originalFilename) ?? []),
      // uploads-State enthält Files, die gerade aktiv hochgeladen
      // oder schon initialisiert wurden — gallery.files holt sie
      // erst nach dem nächsten load(), also vor dem Sync hier
      // abdecken um Race-Condition zu vermeiden.
      ...Object.values(uploads)
        .filter((u) => u.status !== "failed")
        .map((u) => u.filename),
    ]);
    const duplicates = usable.filter((f) => existingNames.has(f.name));
    const newFiles = usable.filter((f) => !existingNames.has(f.name));

    if (duplicates.length > 0) {
      setDupDialog({ duplicates, newFiles });
      return;
    }

    await startUpload(usable);
  }

  // Eigentlicher Upload-Code, ausgelagert damit der Dup-Dialog ihn
  // mit unterschiedlichen File-Listen aufrufen kann (nur neue, oder
  // alle inkl. Duplikate).
  async function startUpload(arr: File[]) {
    if (arr.length === 0) return;
    // Upload-Tags (#98): neue Namen jetzt anlegen, dann die IDs beim
    // Init mitschicken — die API hängt sie direkt an die neuen Dateien.
    let tagIds: string[] = [];
    if (uploadTags.length > 0) {
      try {
        const resolved = await resolveUploadTags(uploadTags);
        tagIds = resolved.tagIds;
        setUploadTags(resolved.entries);
      } catch {
        setLimitDialog({
          title: t("studio.uploadTagsFailedTitle"),
          message: t("studio.uploadTagsFailedMessage"),
        });
        return;
      }
    }
    // Sofort den Counter erhöhen — das zeigt "X Dateien werden
    // vorbereitet…" SOFORT nach dem Drop, bevor der erste Init-Chunk
    // zurück ist. Bei 1000 Files wäre sonst ~30 s lang gar nichts zu
    // sehen.
    setPendingInitCount((n) => n + arr.length);
    // Set von fileIds, die wir schon "verbucht" haben — der erste
    // 'queued'-Event pro fileId dekrementiert den Counter. Spätere
    // Events derselben fileId (uploading/processing/...) zählen nicht
    // doppelt.
    const seen = new Set<string>();
    try {
      await uploadFiles(
        id,
        arr,
        (p) => {
          setUploads((prev) => ({ ...prev, [p.fileId]: p }));
          if (!seen.has(p.fileId)) {
            seen.add(p.fileId);
            setPendingInitCount((n) => Math.max(0, n - 1));
          }
        },
        { slowConnection, tagIds }
      );
    } catch (err) {
      // 402 Payment Required: Plan-Limit erreicht. Wir zeigen einen
      // Dialog mit der Nachricht aus der API + Link zur Plan-Seite.
      if (err instanceof ApiError && err.status === 402) {
        setLimitDialog({
          title: t("studio.limitTitle"),
          message: err.message || t("studio.limitMessageDefault"),
        });
      } else if (err instanceof ApiError && err.status === 413) {
        // Backstop: sollte dank Browser-Vorabcheck kaum noch auftreten
        // (z.B. wenn Client- und Server-Limit auseinanderlaufen).
        setLimitDialog({
          title: t("studio.tooLargeTitleAll"),
          message: t("studio.tooLargeBackstopMessage"),
        });
      } else {
        // Bisher still verschluckt (nur Konsole) — der User sah einen
        // toten Button. Gerade bei mobiler Nutzung ist ein Verbindungs-
        // abbruch während des Init-Requests häufig. Jetzt sichtbar.
        console.error("upload failed", err);
        setLimitDialog({
          title: t("studio.uploadFailedTitle"),
          message: t("studio.uploadFailedMessage"),
        });
      }
    } finally {
      // Defensiv: falls Init-Chunks teilweise gefailed sind und uns
      // weniger 'queued'-Events erreicht haben als arr.length —
      // Counter auf 0 zwingen, damit der "wird vorbereitet"-Hint
      // nicht hängen bleibt.
      setPendingInitCount((n) => Math.max(0, n - (arr.length - seen.size)));
    }
    void load();
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    void handleFiles(e.dataTransfer.files);
  }

  async function toggleLive() {
    if (!gallery) return;
    setTogglingStatus(true);
    try {
      const nextStatus = gallery.status === "live" ? "draft" : "live";
      await api.updateGallery(gallery.id, { status: nextStatus });
      await load();
    } finally {
      setTogglingStatus(false);
    }
  }

  async function toggleSetting(
    key:
      | "downloadEnabled"
      | "downloadOriginalsEnabled"
      | "watermarkEnabled"
      | "commentsEnabled"
      | "customerTagFilterEnabled"
      | "customerLabelToggleEnabled",
    next: boolean
  ) {
    if (!gallery) return;
    await api.updateGallery(gallery.id, { [key]: next });
    await load();
  }

  /** Print-Shop-Override-Toggle. Tri-State unter der Haube:
   *    null  = uebernimmt Tenant-Default (DB-Default)
   *    true  = explizit fuer diese Galerie aktiv (override Tenant=off → on)
   *    false = explizit ausgeblendet (override Tenant=on → off)
   *  UI-Mapping: Toggle ist 'ON' wenn !== false (also null oder true).
   *  Off-Klick: false. On-Klick: null (zurueck auf Tenant-Default —
   *  nicht true, sonst koennten wir auf Tenant-off niemals wieder zurueck). */
  async function togglePrintShop(showAsOn: boolean) {
    if (!gallery) return;
    await api.updateGallery(gallery.id, {
      printShopEnabled: showAsOn ? null : false,
    });
    await load();
  }

  /** Helper: bulk-Delete mit Chunking. Wird von runBulk und den
   *  Cleanup-Funktionen (stuck/failed) verwendet. */
  async function bulkDeleteIds(ids: string[]) {
    if (!gallery || ids.length === 0) return;
    // Backend-Endpoint hat ein hartes Limit von 500 Files pro Call.
    // Seriell, nicht parallel — pro File macht das Backend einen
    // DB-Update + S3-Delete, parallel würde S3 nur unnötig schwitzen
    // und ein einzelner Fehler wäre schwerer zu lesen.
    await deleteInChunks(
      ids,
      (fileIds) =>
        api.bulkFileAction({ galleryId: gallery.id, fileIds, action: "delete" }),
      (deleted) => {
        setSelected((prev) => new Set([...prev].filter((id) => !deleted.has(id))));
        void load();
      }
    );
  }

  /** Generisch: oeffnet den Confirm-Dialog. Der onConfirm-Callback
   *  läuft im Dialog-Button-Handler — bei Erfolg schließt der Dialog
   *  automatisch, bei Fehler bleibt er offen mit Inline-Fehlermeldung. */
  function openConfirm(opts: {
    title: string;
    message: string;
    confirmLabel: string;
    confirmVariant?: "danger" | "primary";
    pendingLabel?: string;
    onConfirm: () => Promise<void>;
  }) {
    setBulkError(null);
    setConfirmDialog({
      title: opts.title,
      message: opts.message,
      confirmLabel: opts.confirmLabel,
      confirmVariant: opts.confirmVariant ?? "danger",
      pendingLabel: opts.pendingLabel,
      onConfirm: opts.onConfirm,
    });
  }

  /** Tap auf 'Löschen' / 'Verbergen' / 'Anzeigen' im Auswahl-Modus.
   *  Bei 'delete' oeffnet das den Confirm-Dialog. Bei 'hide'/'show'
   *  direkt ausfuehren — irreversible Aktion ist nur 'delete'. */
  function runBulk(action: "delete" | "hide" | "show") {
    if (!gallery || selected.size === 0) return;
    const count = selected.size;
    if (action === "delete" && isCollection) {
      // Sammelgalerie (#104): nur die Verknüpfung lösen.
      openConfirm({
        title: t("collection.removeTitle", { count }),
        message: t("collection.removeMessage"),
        confirmLabel: t("collection.remove"),
        confirmVariant: "primary",
        pendingLabel: t("studio.deleting"),
        onConfirm: async () => {
          await api.unlinkFilesFromCollection(gallery.id, Array.from(selected));
          exitSelectionMode();
          await load();
        },
      });
      return;
    }
    if (action === "delete") {
      // #104: Dateien, auf die Sammelgalerien verweisen, verschwinden dort mit.
      const inCollections = gallery.files.filter(
        (f) => selected.has(f.id) && (f.collectionCount ?? 0) > 0
      ).length;
      const message =
        (count === 1
          ? t("studio.confirmDeleteOne")
          : t("studio.confirmDeleteMany", { count })) +
        (inCollections > 0
          ? " " + t("collection.deleteWarning", { count: inCollections })
          : "");
      openConfirm({
        title: count === 1 ? t("studio.deleteFileTitleOne") : t("studio.deleteFileTitleMany", { count }),
        message,
        confirmLabel: t("common.delete"),
        confirmVariant: "danger",
        pendingLabel:
          count > 500
            ? t("studio.deletingMany", { count })
            : t("studio.deleting"),
        onConfirm: async () => {
          await bulkDeleteIds(Array.from(selected));
          exitSelectionMode();
          await load();
        },
      });
      return;
    }
    // Non-destructive: direkt durchziehen (hide/show)
    void (async () => {
      if (!gallery) return;
      setBulkPending(true);
      setBulkError(null);
      try {
        const ids = Array.from(selected);
        const CHUNK = 500;
        for (let i = 0; i < ids.length; i += CHUNK) {
          await api.bulkFileAction({
            galleryId: gallery.id,
            fileIds: ids.slice(i, i + CHUNK),
            action,
          });
        }
        exitSelectionMode();
        await load();
      } catch (err) {
        console.error(err);
        setBulkError(errText(err, t("common.error")));
      } finally {
        setBulkPending(false);
      }
    })();
  }

  /** Löscht hängende Uploads — File-Records die seit >5 Min in
   *  status='uploading' stehen, weil das Frontend-XHR irgendwo
   *  abgebrochen wurde aber den File-Record nicht aufräumen konnte. */
  function cleanupStuckUploads(stuckIds: string[]) {
    if (!gallery || stuckIds.length === 0) return;
    openConfirm({
      title: t("studio.cleanupStuckTitle", { count: stuckIds.length }),
      message: t("studio.cleanupStuckMessage"),
      confirmLabel: t("studio.cleanup"),
      confirmVariant: "danger",
      pendingLabel: t("studio.cleaningUp"),
      onConfirm: async () => {
        await bulkDeleteIds(stuckIds);
        await load();
      },
    });
  }

  /** Löscht fehlgeschlagene Files (status='failed'). Worker-Pipeline
   *  hat aufgegeben (kaputter Datentyp, ffmpeg-Crash, …). DB-Eintrag
   *  bleibt mit status=failed, kein Thumbnail/Preview. Kunde sieht
   *  sie nicht (Visibility-Filter im API), aber das Studio behält
   *  tote Tiles. */
  function cleanupFailedFiles(failedIds: string[]) {
    if (!gallery || failedIds.length === 0) return;
    openConfirm({
      title: t("studio.cleanupFailedTitle", { count: failedIds.length }),
      message: t("studio.cleanupFailedMessage"),
      confirmLabel: t("common.delete"),
      confirmVariant: "danger",
      pendingLabel: t("studio.deleting"),
      onConfirm: async () => {
        await bulkDeleteIds(failedIds);
        await load();
      },
    });
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-screen text-ui text-ink-tertiary">
        {t("common.loading")}
      </div>
    );
  }
  if (!gallery) {
    return (
      <div className="flex items-center justify-center h-screen text-ui text-ink-tertiary">
        {t("studio.notFound")}
      </div>
    );
  }

  // Sammelgalerie (#104): verweist auf Dateien anderer Galerien.
  const isCollection = gallery.kind === "collection";
  const usedInCollections = gallery.usedInCollections ?? [];
  const usedInHidden = gallery.usedInCollectionsHidden ?? 0;
  const usedInTotal = usedInCollections.length + usedInHidden;

  // Derived: Pending-Files (Upload-Link-Uploads, noch nicht freigegeben).
  // Wir zählen pro-Render aus gallery.files — günstig genug bei den
  // typischen 100-2000 Files, und der Code bleibt synchron mit dem
  // gallery-State.
  // In Sammelgalerien gibt es kein Freigeben – das passiert in der Quelle.
  const pendingFiles = isCollection
    ? []
    : gallery.files.filter(
        (f) => f.uploadedVia === "upload_link" && f.publicVisibility === "hidden"
      );
  const pendingCount = pendingFiles.length;
  // Erst Pending-Filter, dann Tag-Filter (UND-Semantik: File muss ALLE
  // ausgewählten Tags haben). Wenn tagFilter leer ist: kein Effekt.
  const pendingOrAll =
    fileFilter === "pending" ? pendingFiles : gallery.files;
  const baseFiles =
    chapterFilter === ""
      ? pendingOrAll
      : chapterFilter === "none"
        ? pendingOrAll.filter((f) => !f.sectionId)
        : pendingOrAll.filter((f) => f.sectionId === chapterFilter);
  const tagFiltered =
    tagFilter.size === 0
      ? baseFiles
      : baseFiles.filter((f) => {
          const fileTagIds = new Set((f.tags ?? []).map((t) => t.id));
          for (const tagId of tagFilter) {
            if (!fileTagIds.has(tagId)) return false;
          }
          return true;
        });
  // Dateinamen-Filter zuletzt. Ungültige Regex filtert nicht (das Feld
  // zeigt den Fehler), damit das Raster nicht plötzlich leer ist.
  const nameMatcher = parseFilenameFilter(nameFilter);
  const metaActive = metaFilterActive(metaFilter);
  const metaFiltered = metaActive
    ? tagFiltered.filter((f) => matchesMetaFilter(f, metaFilter))
    : tagFiltered;
  const visibleFiles =
    nameMatcher.ok && nameMatcher.active
      ? metaFiltered.filter((f) => nameMatcher.test(f.originalFilename))
      : metaFiltered;
  visibleIdsRef.current = visibleFiles.map((f) => f.id);
  const selectedPendingCount = pendingFiles.filter((f) =>
    selected.has(f.id)
  ).length;
  const selectedHasPending = selectedPendingCount > 0;

  // "Stuck"-Uploads erkennen: status='uploading' UND älter als 5 Min.
  // Frische Uploads (innerhalb 5 Min) sind möglicherweise noch real
  // dabei — die wollen wir nicht versehentlich rauskicken. Bei >5 Min
  // ist es praktisch sicher dass das Frontend-XHR geknallt ist und der
  // File-Record in einer DB-Leiche hängt; S3-Object ist entweder gar
  // nicht oder nur partiell hochgeladen. Cleanup ist sicher.
  const STUCK_THRESHOLD_MS = 5 * 60 * 1000;
  const now = Date.now();
  const stuckFiles = gallery.files.filter(
    (f) =>
      f.status === "uploading" &&
      now - new Date(f.createdAt).getTime() > STUCK_THRESHOLD_MS
  );

  // "Failed"-Files: Worker-Pipeline hat aufgegeben (ungültiges
  // Bildformat, korruptes RAW, ffmpeg-Crash, …). DB-Eintrag bleibt
  // mit status=failed, S3-Object ggf. teilweise hochgeladen. Kein
  // Thumbnail, kein Preview — der Kunde sieht es nicht (Visibility-
  // Filter im API), aber das Studio behaelt einen toten Tile. Cleanup
  // ist sicher: bulk-action/delete entfernt DB-Row + S3-Original +
  // alle (in der Regel keine) Renditions.
  const failedFiles = gallery.files.filter((f) => f.status === "failed");

  return (
    <>
      {/* Live-Activity-Toasts: fixiert oben, rechts der Sidebar.
          z-index hoch genug für andere Sticky-Elemente, pointer-events-none
          damit Klicks darunter ungestört durchgehen. */}
      {activity.length > 0 && (
        <div
          className="fixed top-4 right-6 z-50 flex flex-col gap-2 pointer-events-none"
          aria-live="polite"
        >
          {activity.map((a) => (
            <div
              key={a.id}
              className="px-3 py-2 rounded-sm bg-surface-overlay border border-line-strong text-ui-sm text-ink-primary shadow-lg animate-fade-in max-w-sm"
            >
              {a.text}
            </div>
          ))}
        </div>
      )}

      <PageHeader
        breadcrumb={[
          { label: t("nav.studio"), href: "/studio" },
          // Ordnerpfad (#73)
          ...pathOf(folderData.folders, gallery.folderId).map((f) => ({
            label: f.name,
            href: `/studio?folder=${f.id}`,
          })),
          { label: gallery.title },
        ]}
        title={gallery.title}
        description={gallery.description || undefined}
        actions={
          <Button
            variant={gallery.status === "live" ? "secondary" : "primary"}
            onClick={toggleLive}
            disabled={togglingStatus}
          >
            {togglingStatus
              ? "…"
              : gallery.status === "live"
              ? t("studio.setDraft")
              : t("studio.setLive")}
          </Button>
        }
      />

      {/* Meta-Strip unter dem Header */}
      <div className="px-6 sm:px-8 lg:px-12 py-3 border-b border-line-subtle text-ui-xs text-ink-tertiary flex flex-wrap items-center gap-3">
        <span className="flex items-center gap-1.5">
          <Dot
            className={
              gallery.status === "live"
                ? "bg-semantic-success"
                : gallery.status === "draft"
                ? "bg-ink-tertiary"
                : "bg-semantic-warning"
            }
          />
          <span className="capitalize text-ink-secondary">
            {gallery.status}
          </span>
        </span>
        <span className="text-ink-tertiary/40">·</span>
        <span>
          Slug:{" "}
          <code className="font-mono bg-surface-sunken px-1 py-0.5 rounded-xs text-ink-secondary">
            {gallery.slug}
          </code>
        </span>
        <span className="text-ink-tertiary/40">·</span>
        <span className="capitalize text-ink-secondary">{gallery.mode}</span>
        <span className="text-ink-tertiary/40">·</span>
        <span>{gallery.files.length} Files</span>
        {isCollection && (
          <>
            <span className="text-ink-tertiary/40">·</span>
            <span
              className="inline-flex items-center gap-1 rounded-xs border border-accent/40 bg-accent/10 px-1.5 py-0.5 text-accent"
              title={t("collection.badgeTitle")}
            >
              <CollectionGlyph />
              {t("collection.badge")}
            </span>
          </>
        )}
        {usedInTotal > 0 && (
          <>
            <span className="text-ink-tertiary/40">·</span>
            <span className="inline-flex flex-wrap items-center gap-1">
              <CollectionGlyph />
              {t(usedInTotal === 1 ? "collection.usedInSg" : "collection.usedInPl", {
                n: usedInTotal,
              })}
              {usedInCollections.map((c, i) => (
                <span key={c.id}>
                  <Link href={`/studio/${c.id}`} className="text-ink-secondary hover:text-accent underline-offset-2 hover:underline">
                    {c.title}
                  </Link>
                  {i < usedInCollections.length - 1 || usedInHidden > 0 ? "," : ""}
                </span>
              ))}
              {usedInHidden > 0 && <span>{t("collection.usedInHidden", { n: usedInHidden })}</span>}
            </span>
          </>
        )}
        {gallery.files.filter((f) => f.status === "failed").length > 0 && (
          <>
            <span className="text-ink-tertiary/40">·</span>
            <span className="text-semantic-danger">
              {gallery.files.filter((f) => f.status === "failed").length}{" "}
              {t("studio.failedCount")}
            </span>
          </>
        )}
        {pendingCount > 0 && (
          <>
            <span className="text-ink-tertiary/40">·</span>
            <button
              onClick={() => setFileFilter("pending")}
              className="text-accent hover:text-accent-hover underline underline-offset-2"
              title={t("studio.uploadLinks.pendingFilterTitle")}
            >
              {t("studio.uploadLinks.pendingHeaderCounter", { count: pendingCount })}
            </button>
          </>
        )}
      </div>

      {/* Detailseiten-Tab-Navigation — gruppiert die volle Seite. */}
      <div className="px-6 sm:px-8 lg:px-12 border-b border-line-subtle">
        <nav className="flex gap-1 -mb-px overflow-x-auto">
          {(
            [
              ["images", "studio.tabMedia"],
              ["share", "studio.tabShare"],
              ["insights", "studio.tabInsights"],
              ["settings", "studio.tabSettings"],
            ] as const
          ).map(([key, label]) => {
            const on = tab === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`relative whitespace-nowrap px-3 h-10 text-ui-sm transition-colors duration-motion ${
                  on
                    ? "text-accent font-medium"
                    : "text-ink-tertiary hover:text-ink-secondary"
                }`}
              >
                {t(label)}
                {on && (
                  <span className="absolute left-2 right-2 -bottom-px h-0.5 rounded-full bg-accent" />
                )}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="px-6 sm:px-8 lg:px-12 py-6 space-y-6 max-w-7xl">
        {tab === "images" && isCollection && (
          <section className="rounded-md border border-line-subtle bg-surface-raised p-5 flex flex-wrap items-center gap-4">
            <div className="w-10 h-10 rounded-md bg-accent/10 text-accent flex items-center justify-center flex-none">
              <CollectionGlyph className="w-5 h-5" />
            </div>
            <div className="flex-1 min-w-[16rem]">
              <div className="text-ui text-ink-primary font-medium">{t("collection.infoTitle")}</div>
              <div className="text-ui-sm text-ink-tertiary mt-0.5">{t("collection.infoText")}</div>
            </div>
            <Link
              href="/studio/files"
              className="inline-flex items-center h-9 px-3 rounded-sm border border-line-default text-ui-sm text-ink-primary hover:border-line-strong hover:bg-surface-sunken transition-colors duration-motion"
            >
              {t("collection.infoAction")} →
            </Link>
          </section>
        )}
        {tab === "images" && !isCollection && (
          <>
        {/* Upload-Zone */}
        <section
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
          onClick={() => fileInputRef.current?.click()}
          className={`rounded-md border border-dashed p-6 text-center cursor-pointer transition-colors duration-motion ease-out ${
            dragOver
              ? "border-accent bg-accent/8"
              : "border-line-subtle bg-surface-sunken hover:border-line-strong hover:bg-surface-raised"
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={UPLOAD_ACCEPT}
            className="hidden"
            onChange={(e) => void handleFiles(e.target.files)}
          />
          <div className="text-ui text-ink-primary font-medium">
            {t("studio.dropzone")}
          </div>
          <div className="text-ui-xs text-ink-tertiary mt-1">
            JPEG, PNG, WebP, HEIC, RAW (CR2/NEF/ARW…), MP4, MOV
            {maxUploadMib !== null && (
              <>
                {" — "}
                {t("studio.uploadHint", {
                  size:
                    maxUploadMib >= 1024
                      ? `${(maxUploadMib / 1024).toFixed(maxUploadMib / 1024 >= 10 ? 0 : 1)} GB`
                      : `${maxUploadMib} MB`,
                })}
              </>
            )}
          </div>
        </section>

        {/* Slow-Connection Toggle — eigenständig unter der Drop-Zone,
            damit der Klick darauf nicht den Drop-Zone-Click triggert
            (der File-Picker öffnen würde). */}
        <div className="flex items-start justify-between gap-4 flex-wrap -mt-2">
          <UploadTagsField value={uploadTags} onChange={setUploadTags} />
          <div className="pt-5">
            <SlowConnectionToggle />
          </div>
        </div>

        {/* Aktive Uploads */}
        {(Object.keys(uploads).length > 0 || pendingInitCount > 0) && (
          <section className="rounded-md border border-line-subtle bg-surface-raised">
            <div className="px-4 py-2 border-b border-line-subtle text-ui-sm font-medium text-ink-secondary flex items-center justify-between">
              <span>{t("studio.activeUploads")}</span>
              {pendingInitCount > 0 && (
                <span className="text-ui-xs text-ink-tertiary font-normal">
                  {pendingInitCount} {t(pendingInitCount === 1 ? "studio.prepSg" : "studio.prepPl")}
                </span>
              )}
            </div>
            {(() => {
              // Bei vielen aktiven Uploads (typisch nach einem Drop von
              // hunderten Files) würde das Rendern aller Zeilen sehr
              // langsam werden — jeder Progress-Tick triggert ein
              // Re-Render der ganzen Liste. Limit auf 50 angezeigte
              // Zeilen plus eine zusammengefasste Footer-Zeile.
              const all = Object.values(uploads);
              const MAX_VISIBLE = 50;
              const visible = all.slice(0, MAX_VISIBLE);
              const hidden = all.length - visible.length;
              const summary = {
                uploading: all.filter((u) => u.status === "uploading").length,
                queued: all.filter((u) => u.status === "queued").length,
                processing: all.filter((u) => u.status === "processing").length,
                ready: all.filter((u) => u.status === "ready").length,
                failed: all.filter((u) => u.status === "failed").length,
              };
              return (
                <>
                  <ul className="divide-y divide-line-subtle">
                    {visible.map((u) => (
                      <li key={u.fileId} className="px-4 py-3 flex items-center gap-3">
                        <div className="flex-1 min-w-0">
                          <div className="text-ui text-ink-primary truncate">
                            {u.filename}
                          </div>
                          <div className="mt-1 h-1 bg-surface-sunken rounded-xs overflow-hidden">
                            <div
                              className={`h-full transition-all duration-motion ${
                                u.status === "failed"
                                  ? "bg-semantic-danger"
                                  : u.status === "ready"
                                  ? "bg-semantic-success"
                                  : "bg-accent"
                              }`}
                              style={{ width: `${Math.round(u.progress * 100)}%` }}
                            />
                          </div>
                        </div>
                        <div className="text-ui-xs w-20 text-right text-ink-tertiary">
                          {u.status === "uploading"
                            ? `${Math.round(u.progress * 100)} %`
                            : u.status}
                        </div>
                      </li>
                    ))}
                  </ul>
                  {hidden > 0 && (
                    <div className="px-4 py-2 border-t border-line-subtle text-ui-xs text-ink-tertiary">
                      … und {hidden} weitere ({summary.uploading} laden,{" "}
                      {summary.queued} warten, {summary.processing} werden verarbeitet,{" "}
                      {summary.ready} fertig, {summary.failed} fehlgeschlagen)
                    </div>
                  )}
                </>
              );
            })()}
          </section>
        )}
          </>
        )}

        {tab === "share" && (
          <>
        {/* Custom gallery URL (/g/<slug>) — owner or admin. Shown before
            SharePanel since the slug is the base the share links build
            on top of. */}
        <GallerySlugEditor
          galleryId={gallery.id}
          slug={gallery.slug}
          canEdit={role === "owner" || role === "admin"}
          publicAccess={gallery.publicAccess ?? true}
          hasPassword={gallery.hasPassword ?? false}
          onChanged={async () => {
            await load();
          }}
        />
        <SharePanel
          galleryId={gallery.id}
          gallerySlug={gallery.slug}
          initialPublicAccess={gallery.publicAccess ?? true}
          initialHasPassword={gallery.hasPassword ?? false}
        />
        {/* Landing pages this gallery appears on (owner/admin). */}
        <GalleryPagesSection
          galleryId={gallery.id}
          status={gallery.status}
          publicAccess={gallery.publicAccess ?? true}
          hasPassword={gallery.hasPassword ?? false}
          canManage={role === "owner" || role === "admin"}
        />
          </>
        )}

        {tab === "settings" && (
          <>
        <GalleryDetailsEditor
          galleryId={gallery.id}
          title={gallery.title}
          description={gallery.description}
          onChanged={async () => {
            await load();
          }}
        />

        {/* Galerie-Tags — zur Organisation/Filterung in der Übersicht. */}
        <section className="rounded-md border border-line-subtle bg-surface-raised p-5 space-y-3">
          <h2 className="text-ui-md font-medium text-ink-primary">
            {t("studio.galleryTags")}
          </h2>
          <p className="text-ui-sm text-ink-tertiary -mt-1">
            {t("studio.galleryTagsDesc")}
          </p>
          <TagPicker
            current={gallery.tags ?? []}
            onAssign={async (tagId) => {
              await api.assignTagToGallery(gallery.id, tagId);
              void load();
            }}
            onRemove={async (tagId) => {
              await api.removeTagFromGallery(gallery.id, tagId);
              void load();
            }}
          />
        </section>

        {/* Header-Customization — Hero, Logo, Welcome-Text */}
        <GalleryHeaderEditor
          gallery={gallery}
          files={gallery.files.map((f) => ({
            id: f.id,
            filename: f.originalFilename,
            thumbUrl: f.thumbUrl ?? null,
          }))}
          onChanged={async () => {
            await load();
          }}
        />

        {/* Team-Zugriff — granulare Freigabe an einzelne Mitglieder */}
        <GalleryShareSection galleryId={gallery.id} />

        {/* Kapitel/Sections — optional, ordnet Files zu Kapiteln zu.
            Sammelgalerien (#104) haben vorerst keine. */}
        {!isCollection && <SectionsEditor
          galleryId={gallery.id}
          files={gallery.files.map((f) => ({
            id: f.id,
            filename: f.originalFilename,
            thumbUrl: f.thumbUrl ?? null,
            sectionId: f.sectionId ?? null,
          }))}
          onChanged={async () => {
            await load();
          }}
        />}

        {/* Galerie-Settings */}
        <section className="rounded-md border border-line-subtle bg-surface-raised p-5 space-y-3">
          <h2 className="text-ui-md font-medium text-ink-primary">
            {t("studio.settingsHeading")}
          </h2>

          {/* Mode-Switcher. Zwei Buttons (Toggle-Style) statt Dropdown,
              damit der aktive Modus auf einen Blick sichtbar ist.
              Wechsel auf Presentation triggert eine Confirm-Warnung,
              weil bestehende Customer-Auswahl / Markierungen / Kommen-
              tare zwar in der DB bleiben, aber im Customer-View
              versteckt werden. Wechsel auf Collaboration ist
              unkritisch — alles wird wieder sichtbar. */}
          <div className="space-y-1">
            <div className="text-ui text-ink-primary">{t("studio.modeLabel")}</div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  if (gallery.mode === "collaboration") return;
                  // Wechsel zu Collaboration ist unkritisch.
                  void (async () => {
                    await api.updateGallery(gallery.id, {
                      mode: "collaboration",
                    });
                    await load();
                  })();
                }}
                className={`flex-1 rounded-md border px-3 py-2 text-left transition-colors duration-motion ${
                  gallery.mode === "collaboration"
                    ? "border-accent bg-accent/10 text-ink-primary"
                    : "border-line-subtle bg-surface-sunken text-ink-secondary hover:border-line-strong"
                }`}
              >
                <div className="text-ui-sm font-medium">{t("studio.modeSelection")}</div>
                <div className="text-ui-xs text-ink-tertiary mt-0.5">{t("studio.modeSelectionDesc")}</div>
              </button>
              <button
                type="button"
                onClick={() => {
                  if (gallery.mode === "presentation") return;
                  openConfirm({
                    title: t("studio.switchToPresentationTitle"),
                    message:
                      t("studio.switchToPresentationMessage"),
                    confirmLabel: t("studio.switchAction"),
                    confirmVariant: "primary",
                    pendingLabel: t("studio.switching"),
                    onConfirm: async () => {
                      await api.updateGallery(gallery.id, {
                        mode: "presentation",
                      });
                      await load();
                    },
                  });
                }}
                className={`flex-1 rounded-md border px-3 py-2 text-left transition-colors duration-motion ${
                  gallery.mode === "presentation"
                    ? "border-accent bg-accent/10 text-ink-primary"
                    : "border-line-subtle bg-surface-sunken text-ink-secondary hover:border-line-strong"
                }`}
              >
                <div className="text-ui-sm font-medium">{t("studio.modePresentation")}</div>
                <div className="text-ui-xs text-ink-tertiary mt-0.5">{t("studio.modePresentationDesc")}</div>
              </button>
            </div>
          </div>

          {/* Hinweis fuer Presentation-Modus: einige Toggles unten
              (Kommentare/Markierungen, Auswahl-Limit) sind in diesem
              Modus nicht aktiv, weil der Kunde nur anzeigen kann.
              Statt sie zu verstecken — User koennte spaeter den Modus
              umschalten und erwartet dann die alten Einstellungen
              wieder — grauen wir sie aus und erklaeren warum. */}
          {gallery.mode === "presentation" && (
            <div className="rounded-xs bg-surface-sunken px-3 py-2 text-ui-xs text-ink-secondary">
              {t("studio.presentationHintPre")}{" "}
              <span className="font-medium">{t("studio.presentationModeBold")}</span>
              {t("studio.presentationHintPost")}
            </div>
          )}
          <BrandingPicker
            currentBrandingId={gallery.brandingId ?? null}
            onChange={async (v) => {
              await api.updateGallery(gallery.id, { brandingId: v });
              await load();
            }}
          />
          <SettingToggle
            label={t("studio.settingDownload")}
            value={gallery.downloadEnabled}
            onChange={(v) => toggleSetting("downloadEnabled", v)}
          />
          {gallery.downloadEnabled && (
            <DownloadVersionPicker
              value={versionsFromFlags(gallery)}
              onChange={async (v) => {
                await api.updateGallery(gallery.id, flagsFromVersions(v));
                await load();
              }}
            />
          )}
          <SettingToggle
            label={t("studio.settingWatermark")}
            description={t("studio.settingWatermarkDesc")}
            value={gallery.watermarkEnabled}
            onChange={(v) => toggleSetting("watermarkEnabled", v)}
          />
          <SettingToggle
            label={t("studio.settingComments")}
            value={gallery.commentsEnabled}
            onChange={(v) => toggleSetting("commentsEnabled", v)}
            disabled={gallery.mode === "presentation"}
            disabledHint={
              gallery.mode === "presentation"
                ? t("studio.selectModeOnly")
                : undefined
            }
          />
          <SettingToggle
            label={t("studio.tagFilterLabel")}
            description={t("studio.tagFilterDesc")}
            value={gallery.customerTagFilterEnabled ?? false}
            onChange={(v) => toggleSetting("customerTagFilterEnabled", v)}
          />
          <SettingSelect<CustomerLabelMode>
            label={t("studio.labelModeLabel")}
            description={t("studio.labelModeDesc")}
            value={gallery.customerLabelMode ?? "hidden"}
            options={[
              { value: "hidden", label: t("studio.labelModeHidden") },
              { value: "filename", label: t("studio.labelModeFilename") },
              { value: "index", label: t("studio.labelModeIndex") },
            ]}
            onChange={async (v) => {
              await api.updateGallery(gallery.id, { customerLabelMode: v });
              await load();
            }}
          />
          {/* Nur sinnvoll wenn ueberhaupt eine Bezeichnung angezeigt wird. */}
          {(gallery.customerLabelMode ?? "hidden") !== "hidden" && (
            <SettingToggle
              label={t("studio.labelToggleLabel")}
              description={t("studio.labelToggleDesc")}
              value={gallery.customerLabelToggleEnabled ?? true}
              onChange={(v) => toggleSetting("customerLabelToggleEnabled", v)}
            />
          )}
          {tenantFeatures?.includes("print_shop") && (
            <SettingToggle
              label={t("studio.printShopLabel")}
              description={
                gallery.printShopEnabled === false
                  ? t("studio.printShopDescOff")
                  : t("studio.printShopDescOn")
              }
              value={gallery.printShopEnabled !== false}
              onChange={(v) => togglePrintShop(v)}
            />
          )}
          <SelectionLimitInput
            value={gallery.selectionLimit}
            onChange={async (v) => {
              await api.updateGallery(gallery.id, { selectionLimit: v });
              await load();
            }}
            disabled={gallery.mode === "presentation"}
            disabledHint={
              gallery.mode === "presentation"
                ? t("studio.selectModeOnly")
                : undefined
            }
          />
          <SettingToggle
            label={t("studio.selectionReopenLabel")}
            description={
              gallery.selectionReopenAllowed === false
                ? t("studio.selectionReopenDescOff")
                : t("studio.selectionReopenDescOn")
            }
            value={gallery.selectionReopenAllowed !== false}
            onChange={async (v) => {
              await api.updateGallery(gallery.id, { selectionReopenAllowed: v });
              await load();
            }}
            disabled={gallery.mode === "presentation"}
            disabledHint={
              gallery.mode === "presentation"
                ? t("studio.selectModeOnly")
                : undefined
            }
          />
        </section>

        {/* KI-Auto-Tagging — einmalige Aktion/Konfiguration, daher hier
            in den Einstellungen statt in der Bildansicht. */}
        <AutoTagsToolbar galleryId={gallery.id} />
          </>
        )}

        {/* Upload-Links nur, solange das Feature fürs Studio an ist
            (#84, Standard an). Bis /auth/me geladen ist: ausgeblendet. */}
        {tab === "share" && !isCollection && tenantFeatures?.includes("upload_links") && (
          <UploadLinksSection galleryId={gallery.id} />
        )}

        {tab === "images" && (
          <>
        <GalleryChapterFilter
          galleryId={gallery.id}
          files={gallery.files}
          value={chapterFilter}
          onChange={setChapterFilter}
        />

        {/* File-Tag-Filter — direkt bei den Dateien, damit der Bezug
            zwischen Filter und gezeigten Bildern klar ist. */}
        <GalleryFileTagFilter
          galleryId={gallery.id}
          files={gallery.files}
          selected={tagFilter}
          onChange={setTagFilter}
          filteredCount={visibleFiles.length}
          onSelectFiltered={() => {
            setGridMode("select");
            setSelected(new Set(visibleFiles.map((f) => f.id)));
          }}
        />

        {/* Files-Toolbar */}
        {gallery.files.length > 0 && (
          <section>
            <div className="flex items-center justify-between mb-3 gap-2 flex-wrap">
              <h2 className="text-ui-md font-medium text-ink-primary flex items-center gap-2 flex-wrap">
                <span>{t("studio.files")}</span>
                {selectionMode && selected.size > 0 && (
                  <span className="text-ui-sm text-ink-tertiary font-normal">
                    · {selected.size} {t("studio.selectedSuffix")}
                  </span>
                )}
                {gallery.files.some(
                  (fl) =>
                    fl.status === "processing" || fl.status === "uploading"
                ) && (
                  <span
                    className="text-ui-xs uppercase tracking-wider px-2 py-0.5 rounded-xs font-medium bg-surface-overlay text-ink-secondary flex items-center gap-1.5"
                    title={t("studio.processingBannerHint")}
                  >
                    <span className="inline-block w-2.5 h-2.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
                    {t("studio.processingBanner", {
                      count: gallery.files.filter(
                        (fl) =>
                          fl.status === "processing" ||
                          fl.status === "uploading"
                      ).length,
                    })}
                  </span>
                )}
                {pendingCount > 0 && (
                  <button
                    onClick={() =>
                      setFileFilter((f) => (f === "pending" ? "all" : "pending"))
                    }
                    className={`text-ui-xs uppercase tracking-wider px-2 py-0.5 rounded-xs font-medium transition-colors duration-motion ${
                      fileFilter === "pending"
                        ? "bg-accent text-accent-contrast"
                        : "bg-accent/15 text-accent hover:bg-accent/25"
                    }`}
                    title={t("studio.uploadLinks.pendingFilterTitle")}
                  >
                    {t("studio.uploadLinks.pendingCounter", { count: pendingCount })}
                  </button>
                )}
              </h2>
              <div className="flex items-center gap-1.5 flex-wrap">
                <FilenameFilterInput
                  value={nameFilter}
                  onChange={setNameFilter}
                  invalid={!nameMatcher.ok}
                  shown={visibleFiles.length}
                  total={tagFiltered.length}
                  otherFilterActive={metaActive}
                />
                <MetaFilter
                  files={tagFiltered}
                  value={metaFilter}
                  onChange={setMetaFilter}
                />
                {selectionMode ? (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        setSelected(
                          new Set(visibleFiles.map((f) => f.id))
                        )
                      }
                    >
                      {t("studio.selectAll")}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setSelected(new Set())}
                      disabled={selected.size === 0}
                    >
                      {t("studio.selectNone")}
                    </Button>
                    {/* Bulk-Approve nur sichtbar wenn pending-Files in der
                        Auswahl sind. Selektive Anzeige verhindert den
                        Klick-Versuch auf einen No-Op. */}
                    {selectedHasPending && (
                      <>
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={approveSelected}
                          disabled={bulkPending || selected.size === 0}
                        >
                          {t("studio.uploadLinks.approveSelected", {
                            count: selectedPendingCount,
                          })}
                        </Button>
                        {/* Bulk-Reject — danger-Variante, öffnet Dialog
                            mit Reason-Eingabe. Wirkt nur auf die pending-
                            Files in der Auswahl (visible werden ignoriert
                            vom Backend). */}
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() =>
                            setRejectDialog({
                              type: "bulk",
                              fileIds: pendingFiles
                                .filter((f) => selected.has(f.id))
                                .map((f) => f.id),
                            })
                          }
                          disabled={bulkPending || selected.size === 0}
                        >
                          {t("studio.uploadLinks.rejectSelected", {
                            count: selectedPendingCount,
                          })}
                        </Button>
                      </>
                    )}
                    {!isCollection && (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => runBulk("hide")}
                          disabled={bulkPending || selected.size === 0}
                        >
                          {t("studio.hide")}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => runBulk("show")}
                          disabled={bulkPending || selected.size === 0}
                        >
                          {t("studio.show")}
                        </Button>
                      </>
                    )}
                    {/* Bulk Tag- und Section-Aktionen — Dropdowns oeffnen
                        einen Picker, Backend macht's idempotent. Nach
                        Erfolg: Selection-Mode beenden und neu laden. */}
                    <BulkSelectionActions
                      galleryId={gallery.id}
                      selectedFileIds={Array.from(selected)}
                      disabled={bulkPending}
                      collection={isCollection}
                      onApplied={async () => {
                        exitSelectionMode();
                        await load();
                      }}
                    />
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => runBulk("delete")}
                      disabled={bulkPending || selected.size === 0}
                    >
                      {isCollection ? t("collection.remove") : t("studio.deleteAction")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={exitSelectionMode}
                      aria-label={t("studio.exitSelection")}
                    >
                      ✕
                    </Button>
                  </>
                ) : gridMode === "sort" ? (
                  <>
                    <span className="text-ui-sm text-ink-tertiary mr-1">{t("studio.dragToSort")}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => sortGalleryBy("filename")}
                      disabled={sortingBy !== null}
                      title={t("studio.sortByFilenameTitle")}
                    >{t("studio.sortByFilename")}</Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => sortGalleryBy("takenAt")}
                      disabled={sortingBy !== null}
                      title={t("studio.sortByTakenTitle")}
                    >{t("studio.sortByTaken")}</Button>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => setGridMode("view")}
                    >{t("common.done")}</Button>
                  </>
                ) : (
                  <>
                    {/* Quickaction: alle wartenden freigeben — sichtbar
                        wenn überhaupt was wartet, unabhängig von Filter. */}
                    {gallery.files.some(
                  (fl) =>
                    fl.status === "processing" || fl.status === "uploading"
                ) && (
                  <span
                    className="text-ui-xs uppercase tracking-wider px-2 py-0.5 rounded-xs font-medium bg-surface-overlay text-ink-secondary flex items-center gap-1.5"
                    title={t("studio.processingBannerHint")}
                  >
                    <span className="inline-block w-2.5 h-2.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
                    {t("studio.processingBanner", {
                      count: gallery.files.filter(
                        (fl) =>
                          fl.status === "processing" ||
                          fl.status === "uploading"
                      ).length,
                    })}
                  </span>
                )}
                {pendingCount > 0 && (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={approveAllPending}
                        disabled={bulkPending}
                      >
                        {t("studio.uploadLinks.approveAll", { count: pendingCount })}
                      </Button>
                    )}
                    {!isCollection && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setShowDuplicatesDialog(true)}
                      title={t("studio.findDuplicatesTitle")}
                    >{t("studio.findDuplicates")}</Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={toggleFilenames}
                      aria-pressed={showFilenames}
                      title={
                        showFilenames
                          ? t("studio.filenamesHideTitle")
                          : t("studio.filenamesShowTitle")
                      }
                    >
                      {showFilenames
                        ? t("studio.filenamesHide")
                        : t("studio.filenamesShow")}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setGridMode("select")}
                    >
                      {t("studio.selectFiles")}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setGridMode("sort")}
                      disabled={fileFilter !== "all"}
                      title={
                        fileFilter !== "all"
                          ? t("studio.sortFilterHint")
                          : undefined
                      }
                    >{t("studio.sortAction")}</Button>
                  </>
                )}
              </div>
            </div>

            {/* Hängende-Uploads-Banner: zeigt sich nur wenn >5 Min alte
                Files mit status='uploading' existieren — die sind
                praktisch sicher tote File-Records, weil das Browser-XHR
                irgendwann geknallt ist (Network, Connection-Pool,
                Signature expired). User bekommt einen Cleanup-Button. */}
            {stuckFiles.length > 0 && (
              <div className="mb-3 rounded-md border border-semantic-warning/30 bg-semantic-warning/8 px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
                <div className="text-ui-sm text-ink-secondary">
                  <span className="font-medium text-ink-primary">
                    {stuckFiles.length}{" "}
                    {stuckFiles.length === 1
                      ? t("studio.stuckUploadOne")
                      : t("studio.stuckUploadMany")}
                  </span>{" "}
                  {t("studio.stuckBannerHint")}
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    cleanupStuckUploads(stuckFiles.map((f) => f.id))
                  }
                  disabled={bulkPending}
                >
                  {bulkPending
                    ? t("studio.cleaningUp")
                    : t("studio.cleanupCount", { count: stuckFiles.length })}
                </Button>
              </div>
            )}

            {/* Failed-Files-Banner: zeigt sich wenn Files mit
                status='failed' existieren. Der Worker hat die
                Verarbeitung aufgegeben — meist wegen ungültigem
                Bildformat, kaputtem RAW oder ffmpeg-Crash. Studio
                sieht tote Tiles, Kunde sieht nichts (Visibility-
                Filter). Button raeumt sie auf. */}
            {failedFiles.length > 0 && (
              <div className="mb-3 rounded-md border border-semantic-danger/30 bg-semantic-danger/8 px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
                <div className="text-ui-sm text-ink-secondary">
                  <span className="font-medium text-ink-primary">
                    {failedFiles.length}{" "}
                    {failedFiles.length === 1
                      ? t("studio.failedFileOne")
                      : t("studio.failedFileMany")}
                  </span>{" "}
                  {t("studio.failedBannerHint")}
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    cleanupFailedFiles(failedFiles.map((f) => f.id))
                  }
                  disabled={bulkPending}
                >
                  {bulkPending
                    ? t("studio.deleting")
                    : t("studio.deleteCount", { count: failedFiles.length })}
                </Button>
              </div>
            )}

            <DndContext
              sensors={sensors}
              onDragStart={(e: DragStartEvent) =>
                setActiveDragId(e.active.id as string)
              }
              onDragEnd={handleDragEnd}
              onDragCancel={() => setActiveDragId(null)}
            >
              <SortableContext
                items={visibleFiles.map((f) => f.id)}
                strategy={rectSortingStrategy}
                disabled={gridMode !== "sort" || fileFilter !== "all"}
              >
                <ul className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2.5">
                  {visibleFiles.map((f, i) => (
                    <FileTile
                      key={f.id}
                      file={f}
                      index={i}
                      mode={gridMode}
                      selected={selected.has(f.id)}
                      showFilename={showFilenames}
                      onToggle={toggleSelected}
                      onOpen={openLightbox}
                    />
                  ))}
                </ul>
                {visibleFiles.length === 0 && fileFilter === "pending" && (
                  <div className="text-ui-sm text-ink-tertiary text-center py-12">
                    {t("studio.uploadLinks.noPending")}
                  </div>
                )}
              </SortableContext>
              {/* Schwebende Vorschau des gezogenen Bildes — folgt dem
                  Finger/Cursor, hebt sich per Rahmen + Schatten ab. */}
              <DragOverlay dropAnimation={null}>
                {(() => {
                  const af = activeDragId
                    ? gallery.files.find((f) => f.id === activeDragId)
                    : null;
                  if (!af) return null;
                  return (
                    <div className="w-full h-full rounded-md overflow-hidden ring-2 ring-accent shadow-2xl shadow-black/60 rotate-3 cursor-grabbing">
                      {af.thumbUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={af.thumbUrl}
                          alt=""
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="w-full h-full bg-surface-sunken" />
                      )}
                    </div>
                  );
                })()}
              </DragOverlay>
            </DndContext>
          </section>
        )}

        {gallery.files.length === 0 && (
          <div className="text-ui text-ink-tertiary">{t("studio.noFiles")}</div>
        )}
          </>
        )}

        {tab === "insights" && (
          <div className="space-y-5">
            <div className="inline-flex rounded-md border border-line-subtle overflow-hidden">
              {(
                [
                  ["selection", "studio.subSelection"],
                  ["stats", "studio.subStats"],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setInsightsView(k)}
                  className={`h-8 px-4 text-ui-sm transition-colors duration-motion ${
                    insightsView === k
                      ? "bg-accent/10 text-accent font-medium"
                      : "bg-surface-sunken text-ink-tertiary hover:text-ink-secondary"
                  }`}
                >
                  {t(label)}
                </button>
              ))}
            </div>
            {insightsView === "selection" ? (
              <ProofingPanel galleryId={gallery.id} embedded />
            ) : (
              <StatsPanel galleryId={gallery.id} embedded />
            )}
          </div>
        )}
      </div>

      {/* Lightbox-Großansicht (Ansehen-Modus, Klick auf eine Kachel) */}
      {lightboxId && (
        <Lightbox
          files={visibleFiles}
          currentId={lightboxId}
          showFilename={showFilenames}
          onClose={() => setLightboxId(null)}
          onImageError={() => void refreshUrls(ERROR_MIN_AGE_MS)}
          selected={selected}
          onToggleSelect={toggleSelected}
          onFileTagsChange={(fileId, tags) =>
            setGallery((g) =>
              g
                ? {
                    ...g,
                    files: g.files.map((f) =>
                      f.id === fileId ? { ...f, tags } : f
                    ),
                  }
                : g
            )
          }
        />
      )}

      {/* Dup-Dialog: zeigt sich wenn der User Files gedropped hat,
          deren Dateinamen schon in der Galerie existieren. Drei
          Optionen: nur neue, alle (auch Duplikate), abbrechen.
          Wichtig: Lumio macht aktuell KEIN Server-seitiges Dedup —
          ohne diesen Dialog hätte der User die Bilder sonst doppelt
          in der Galerie und müsste sie nachträglich aufräumen. */}
      {dupDialog && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setDupDialog(null)}
        >
          <div
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-lg w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-medium text-ink-primary">
              {t("studio.duplicatesDetected")}
            </h2>
            <p className="text-ui-sm text-ink-secondary mt-2">
              {dupDialog.duplicates.length === 1
                ? t("studio.dupNamedSg", { n: dupDialog.duplicates.length })
                : t("studio.dupNamedPl", { n: dupDialog.duplicates.length })}{" "}
              {dupDialog.newFiles.length > 0 &&
                (dupDialog.newFiles.length === 1
                  ? t("studio.dupRemainSg", { m: dupDialog.newFiles.length })
                  : t("studio.dupRemainPl", { m: dupDialog.newFiles.length }))}
            </p>
            {/* Bei wenigen Duplikaten Namen direkt zeigen; bei vielen
                in <details> kollabieren, sonst wird der Dialog
                unleserlich. */}
            {dupDialog.duplicates.length <= 8 ? (
              <ul className="mt-3 text-ui-xs text-ink-tertiary font-mono max-h-32 overflow-y-auto bg-surface-sunken rounded-xs px-3 py-2 space-y-0.5">
                {dupDialog.duplicates.map((f) => (
                  <li key={f.name} className="truncate">
                    {f.name}
                  </li>
                ))}
              </ul>
            ) : (
              <details className="mt-3">
                <summary className="text-ui-xs text-ink-tertiary cursor-pointer hover:text-ink-secondary">
                  Liste anzeigen ({dupDialog.duplicates.length})
                </summary>
                <ul className="mt-2 text-ui-xs text-ink-tertiary font-mono max-h-48 overflow-y-auto bg-surface-sunken rounded-xs px-3 py-2 space-y-0.5">
                  {dupDialog.duplicates.map((f) => (
                    <li key={f.name} className="truncate">
                      {f.name}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div className="flex gap-2 justify-end mt-5 flex-wrap">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setDupDialog(null)}
              >
                {t("common.cancel")}
              </Button>
              {dupDialog.newFiles.length > 0 && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const newOnly = dupDialog.newFiles;
                    setDupDialog(null);
                    void startUpload(newOnly);
                  }}
                >
                  Nur neue hochladen ({dupDialog.newFiles.length})
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  const all = [
                    ...dupDialog.newFiles,
                    ...dupDialog.duplicates,
                  ];
                  setDupDialog(null);
                  void startUpload(all);
                }}
              >
                Trotzdem alle hochladen (
                {dupDialog.newFiles.length + dupDialog.duplicates.length})
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Duplikate-Finden-Modal: SHA-256-basierte Inhalt-Erkennung.
          Triggert beim Oeffnen einen Worker-Scan (falls noetig),
          zeigt anschliessend die Gruppen mit Side-By-Side-Thumbs
          und Loesch-Auswahl. */}
      {showDuplicatesDialog && (
        <DuplicatesDialog
          galleryId={id}
          onClose={() => setShowDuplicatesDialog(false)}
          onDeleted={() => void load()}
        />
      )}

      {/* Generisches Confirm-Modal. Wird von runBulk (Auswahl-
          Modus-Loeschen), cleanupStuckUploads, cleanupFailedFiles
          und ggf. Mode-Wechsel-Warnung verwendet. Eigener Dialog
          statt window.confirm() weil iOS Safari den nativen Dialog
          nach langen Renders verschluckt. */}
      {confirmDialog && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !bulkPending && setConfirmDialog(null)}
        >
          <div
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-medium text-ink-primary">
              {confirmDialog.title}
            </h2>
            <p className="text-ui-sm text-ink-secondary mt-2">
              {confirmDialog.message}
            </p>
            {bulkError && (
              <p className="text-ui-sm text-semantic-danger mt-3">
                {bulkError}
              </p>
            )}
            <div className="flex gap-2 justify-end mt-5">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setConfirmDialog(null)}
                disabled={bulkPending}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant={confirmDialog.confirmVariant}
                size="sm"
                onClick={async () => {
                  setBulkPending(true);
                  setBulkError(null);
                  try {
                    await confirmDialog.onConfirm();
                    setConfirmDialog(null);
                  } catch (err) {
                    console.error(err);
                    // Bleibt im Dialog stehen mit Inline-Fehler,
                    // User kann retryen oder abbrechen.
                    setBulkError(
                      errText(err, t("common.error"))
                    );
                  } finally {
                    setBulkPending(false);
                  }
                }}
                disabled={bulkPending}
              >
                {bulkPending
                  ? confirmDialog.pendingLabel ?? "Bitte warten…"
                  : confirmDialog.confirmLabel}
              </Button>
            </div>
          </div>
        </div>
      )}

      {limitDialog && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setLimitDialog(null)}
        >
          <div
            className="bg-surface-base rounded-lg border border-line-subtle shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-medium text-ink-primary">
              {limitDialog.title}
            </h2>
            <p className="text-ui-sm text-ink-secondary mt-2">
              {limitDialog.message}
            </p>
            <div className="flex gap-2 justify-end mt-5">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setLimitDialog(null)}
              >
                {t("common.close")}
              </Button>
              <Link
                href="/studio/billing"
                className="inline-flex items-center px-4 h-9 rounded-md bg-accent text-ink-on-accent text-ui-sm font-medium hover:bg-accent-hover transition-colors duration-motion"
                onClick={() => setLimitDialog(null)}
              >
                {t("billing.title")}
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* Reject-Dialog: Single oder Bulk, mit Reason-Eingabe + Presets */}
      {rejectDialog && (
        <RejectDialog
          count={
            rejectDialog.type === "single" ? 1 : rejectDialog.fileIds.length
          }
          onCancel={() => setRejectDialog(null)}
          onConfirm={performReject}
        />
      )}
    </>
  );
}

function Dot({ className }: { className?: string }) {
  return <span className={`inline-block w-1.5 h-1.5 rounded-full ${className ?? ""}`} />;
}

function BrandingPicker({
  currentBrandingId,
  onChange,
}: {
  currentBrandingId: string | null;
  onChange: (id: string | null) => void | Promise<void>;
}) {
  const t = useT();
  const [brandings, setBrandings] = useState<{ id: string; name: string }[]>([]);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await api.listBrandings();
        setBrandings(res.brandings.map((b) => ({ id: b.id, name: b.name })));
        setDefaultId(res.defaultBrandingId);
      } finally {
        setLoaded(true);
      }
    })();
  }, []);

  if (!loaded) return null;
  if (brandings.length === 0) {
    return (
      <div className="text-ui-sm text-ink-tertiary py-1">
        {t("studio.brandingNoneYet")}{" "}
        <Link href="/studio/brandings" className="text-accent hover:text-accent-hover">
          {t("studio.brandingCreateNow")}
        </Link>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-3 py-1">
      <label htmlFor="branding-pick" className="text-ui text-ink-secondary min-w-[80px]">
        {t("studio.branding")}
      </label>
      <select
        id="branding-pick"
        value={currentBrandingId ?? ""}
        onChange={(e) => void onChange(e.target.value || null)}
        className="text-ui rounded border border-line-subtle bg-surface-sunken text-ink-primary px-2 py-1 hover:border-line-strong focus:border-accent focus:outline-none transition-colors duration-motion"
      >
        <option value="">
          {t("studio.brandingTenantDefault")}
          {defaultId
            ? ` (${brandings.find((b) => b.id === defaultId)?.name ?? "?"})`
            : ""}
        </option>
        {brandings.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function SettingToggle({
  label,
  description,
  value,
  onChange,
  disabled,
  disabledHint,
}: {
  label: string;
  description?: string;
  value: boolean;
  onChange: (next: boolean) => void;
  /** Wenn true, ist der Toggle nicht klickbar und wird ausgegraut.
   *  Sinnvoll fuer Settings die im aktuellen Galerie-Modus keinen
   *  Effekt haben (z.B. Kommentare in einer Presentation-Galerie). */
  disabled?: boolean;
  /** Optionaler Hinweistext der bei disabled unter der Beschreibung
   *  erscheint — erklaert warum der Toggle nicht aktiv ist. */
  disabledHint?: string;
}) {
  return (
    <label
      className={`flex items-start gap-3 py-1 ${
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"
      }`}
    >
      <input
        type="checkbox"
        checked={value}
        onChange={(e) => !disabled && onChange(e.target.checked)}
        disabled={disabled}
        className="mt-1 accent-accent"
      />
      <div className="flex-1">
        <div className="text-ui text-ink-primary">{label}</div>
        {description && (
          <div className="text-ui-xs text-ink-tertiary mt-0.5">{description}</div>
        )}
        {disabled && disabledHint && (
          <div className="text-ui-xs text-ink-tertiary mt-0.5 italic">
            {disabledHint}
          </div>
        )}
      </div>
    </label>
  );
}

/**
 * Wie SettingToggle, aber mit Dropdown statt Checkbox — fuer Settings
 * mit mehr als zwei Zustaenden (aktuell: die Bild-Bezeichnung in der
 * Kundengalerie mit aus/Dateiname/Nummer).
 */
function SettingSelect<T extends string>({
  label,
  description,
  value,
  options,
  onChange,
}: {
  label: string;
  description?: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (next: T) => void;
}) {
  return (
    <div className="flex items-start gap-3 py-1">
      <div className="flex-1">
        <div className="text-ui text-ink-primary">{label}</div>
        {description && (
          <div className="text-ui-xs text-ink-tertiary mt-0.5">{description}</div>
        )}
      </div>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        className="text-ui-sm h-8 rounded-xs border border-line-strong bg-surface-raised text-ink-primary px-2 cursor-pointer shrink-0"
        aria-label={label}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * Input für `selectionLimit`. Leeres Feld = unbegrenzt (null). Wir speichern
 * onBlur und nur, wenn sich der Wert wirklich geändert hat — sonst pingt
 * jedes Klicken auf das Feld unnötig die API. State spiegelt während der
 * Eingabe den Roh-String wider; konvertiert wird beim Commit.
 */
function SelectionLimitInput({
  value,
  onChange,
  disabled,
  disabledHint,
}: {
  value: number | null;
  onChange: (next: number | null) => void | Promise<void>;
  disabled?: boolean;
  disabledHint?: string;
}) {
  const t = useT();
  const [raw, setRaw] = useState<string>(value !== null ? String(value) : "");
  const [pending, setPending] = useState(false);

  // Wenn die Galerie reloaded wird, kann sich `value` extern ändern.
  // Wir resynchronisieren raw — aber nur, wenn der User gerade nicht
  // editiert. Eine Detail-State `dirty`-Flag wäre robuster, aber für
  // dieses simple Feld reicht es, raw nachzuziehen wenn value sich
  // wirklich ändert.
  useEffect(() => {
    setRaw(value !== null ? String(value) : "");
  }, [value]);

  async function commit() {
    if (disabled) return;
    const trimmed = raw.trim();
    let parsed: number | null;
    if (trimmed === "") {
      parsed = null;
    } else {
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n < 1) {
        // ungültig — zurücksetzen
        setRaw(value !== null ? String(value) : "");
        return;
      }
      parsed = n;
    }
    if (parsed === value) return; // kein Change
    setPending(true);
    try {
      await onChange(parsed);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className={`flex items-start gap-3 py-1 ${disabled ? "opacity-50" : ""}`}>
      <div className="mt-1 w-4 flex-shrink-0" /> {/* gleicher Einzug wie die Checkboxes */}
      <div className="flex-1">
        <label className="text-ui text-ink-primary block">
          {t("studio.settingSelectionLimit")}
        </label>
        <div className="text-ui-xs text-ink-tertiary mt-0.5 mb-2">
          {t("studio.settingSelectionLimitDesc")}
        </div>
        {disabled && disabledHint && (
          <div className="text-ui-xs text-ink-tertiary italic mb-2">
            {disabledHint}
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            type="number"
            inputMode="numeric"
            min={1}
            placeholder={t("studio.settingSelectionLimitPlaceholder")}
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
            disabled={pending || disabled}
            className="w-24 h-9 px-2.5 rounded bg-surface-sunken border border-line-subtle hover:border-line-strong focus:border-accent text-ui text-ink-primary placeholder:text-ink-tertiary focus:outline-none transition-colors duration-motion disabled:opacity-50 disabled:cursor-not-allowed"
          />
          {pending && (
            <span className="text-ui-xs text-ink-tertiary">
              {t("common.saving")}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/** Lightbox — Großansicht eines Files als Vollbild-Overlay, mit
 *  Vor/Zurück (Pfeiltasten + Buttons) und Schließen (✕ / Escape / Klick
 *  auf den Hintergrund). Erwartet dieselbe Liste, die das Grid zeigt. */
function Lightbox({
  files,
  currentId,
  showFilename,
  onClose,
  onImageError,
  selected,
  onToggleSelect,
  onFileTagsChange,
}: {
  files: GalleryFile[];
  currentId: string;
  /** Auswahl des Rasters — in der Einzelansicht umschaltbar (#87),
   *  damit man beim Sichten Bild für Bild auswählen kann. */
  selected: Set<string>;
  onToggleSelect: (fileId: string) => void;
  /** Tags eines Files lokal aktualisieren (nach Zuweisen/Entfernen). */
  onFileTagsChange: (fileId: string, tags: Tag[]) => void;
  /** Bild lädt nicht (z. B. abgelaufene presigned URL, #95). */
  onImageError?: () => void;
  /** Dateiname unter dem Bild anzeigen? Geraete-Praeferenz des
   *  Studio-Users (Toolbar-Toggle im Grid). */
  showFilename: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const start = files.findIndex((f) => f.id === currentId);
  const [i, setI] = useState(start >= 0 ? start : 0);

  useEffect(() => {
    const n = files.findIndex((f) => f.id === currentId);
    if (n >= 0) setI(n);
  }, [currentId, files]);

  const prev = useCallback(() => setI((x) => (x > 0 ? x - 1 : x)), []);
  const next = useCallback(
    () => setI((x) => (x < files.length - 1 ? x + 1 : x)),
    [files.length]
  );
  // Aktueller Index für den Tasten-Handler, ohne ihn bei jedem Blättern
  // neu zu registrieren.
  const iRef = useRef(i);
  iRef.current = i;

  // Zoom + Pan (Mausrad, Pinch, Doppelklick) — identischer Hook wie in
  // der Kundengalerie. Bei jedem Bildwechsel zurücksetzen, sonst landet
  // man nach "Weiter" auf einem zufällig herangezoomten Bild.
  const zoom = useImageZoom();
  useEffect(() => {
    zoom.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [i]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (shouldIgnoreShortcut(e)) return;
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft") prev();
      else if (e.key === "ArrowRight") next();
      else if (e.key === " ") {
        // Leertaste = aktuelles Bild aus-/abwählen, wie in der
        // Kundengalerie.
        e.preventDefault();
        const f = files[iRef.current];
        if (f) onToggleSelect(f.id);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoom.zoomIn();
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoom.zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        zoom.reset();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, prev, next, zoom, files, onToggleSelect]);

  const file = files[i];
  if (!file) return null;
  const url = file.webUrl ?? file.thumbUrl;

  return (
    <div className="fixed inset-0 z-[200] bg-black/90 flex items-center justify-center">
      <button
        type="button"
        onClick={onClose}
        aria-label={t("studio.lbClose")}
        className="absolute top-3 left-4 z-30 flex items-center gap-2 text-white/80 hover:text-white transition-colors text-ui-sm leading-none"
      >
        <span className="text-xl leading-none">✕</span> {t("common.close")}
      </button>
      <div className="absolute top-4 left-1/2 -translate-x-1/2 z-30 text-white/60 text-ui-sm tabular-nums">
        {i + 1} / {files.length}
      </div>


      {i > 0 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            prev();
          }}
          aria-label={t("studio.lbPrev")}
          className="absolute left-2 sm:left-4 top-1/2 -translate-y-1/2 z-20 h-10 w-10 flex items-center justify-center rounded-full bg-black/50 hover:bg-black/70 backdrop-blur-sm text-white/90 transition-colors text-2xl leading-none"
        >
          ‹
        </button>
      )}

      {file.kind === "video" ? (
        file.videoUrl ? (
          <div
            className="absolute inset-0 flex items-center justify-center p-6 z-0"
            onClick={(e) => {
              if (e.target === e.currentTarget) onClose();
            }}
          >
            <VideoPlayer
              src={file.videoUrl}
              srcType="mp4"
              poster={url}
              sprite={file.sprite ?? null}
              className="w-full max-w-5xl"
              videoMaxHeight="calc(100vh - 160px)"
            />
          </div>
        ) : (
          <div className="text-white/50 text-ui px-12 py-24">
            {t("annotation.studioDetail.noPreview")}
          </div>
        )
      ) : url ? (
        <div
          ref={zoom.containerRef}
          {...zoom.containerProps}
          onClick={(e) => {
            // Klick auf den leeren Bereich (nicht aufs Bild) schließt —
            // nur wenn nicht gezoomt, sonst zählt ein Pan-Ende als Klick.
            if (e.target === e.currentTarget && !zoom.zoomed) onClose();
          }}
          className="absolute inset-0 overflow-hidden flex items-center justify-center z-0"
        >
          <div
            className="relative inline-block max-h-[78vh] -mt-6"
            style={{ lineHeight: 0, ...zoom.style }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={url}
              alt={file.originalFilename}
              draggable={false}
              key={file.id}
              className="max-h-[78vh] max-w-[92vw] object-contain block select-none rounded-sm"
              onError={onImageError}
            />
          </div>
        </div>
      ) : (
        <div className="text-white/50 text-ui px-12 py-24">
          {t("annotation.studioDetail.noPreview")}
        </div>
      )}

      {i < files.length - 1 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            next();
          }}
          aria-label={t("studio.lbNext")}
          className="absolute right-2 sm:right-4 top-1/2 -translate-y-1/2 z-20 h-10 w-10 flex items-center justify-center rounded-full bg-black/50 hover:bg-black/70 backdrop-blur-sm text-white/90 transition-colors text-2xl leading-none"
        >
          ›
        </button>
      )}

      {/* Oben rechts: Auswahl (#87) und Zoom in EINER Leiste — vorher
          lagen Auswählen-Button und Zoom-Controls übereinander. */}
      <div
        className="absolute top-3 right-3 z-30 flex items-center gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        {selected.size > 0 && (
          <span className="text-white/60 text-ui-sm tabular-nums whitespace-nowrap">
            {t("studio.lbSelectedCount", { count: selected.size })}
          </span>
        )}
        <button
          type="button"
          onClick={() => onToggleSelect(file.id)}
          aria-pressed={selected.has(file.id)}
          title={t("studio.lbSelectTitle")}
          className={`h-10 pl-3 pr-4 rounded-full inline-flex items-center gap-2 text-ui-sm backdrop-blur-sm transition-colors duration-motion ${
            selected.has(file.id)
              ? "bg-accent text-accent-contrast"
              : "bg-black/50 text-white/90 hover:bg-black/70"
          }`}
        >
          <CheckIcon className="w-4 h-4" strokeWidth={2.5} />
          {selected.has(file.id) ? t("studio.lbSelected") : t("studio.lbSelect")}
        </button>
      {/* Zoom-Controls — identische Optik und Funktion wie in der
          Kundengalerie-Lightbox. */}
      {url && file.kind !== "video" && (
        <div
          className="flex items-center gap-1 bg-black/50 backdrop-blur-sm rounded-full p-1"
        >
          {zoom.zoomed && (
            <span className="text-ui-xs text-white/80 px-2 tabular-nums select-none">
              {Math.round(zoom.scale * 100)}%
            </span>
          )}
          <button
            onClick={() => zoom.zoomOut()}
            disabled={!zoom.zoomed}
            className="w-8 h-8 rounded-full hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed text-white/90 flex items-center justify-center transition-colors duration-motion"
            aria-label={t("studio.lbZoomOut")}
            title={t("studio.lbZoomOutTitle")}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
            >
              <circle cx="7" cy="7" r="5" />
              <path d="M4.5 7h5M11 11l3 3" />
            </svg>
          </button>
          <button
            onClick={() => zoom.zoomIn()}
            className="w-8 h-8 rounded-full hover:bg-white/10 text-white/90 flex items-center justify-center transition-colors duration-motion"
            aria-label={t("studio.lbZoomIn")}
            title={t("studio.lbZoomInTitle")}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
            >
              <circle cx="7" cy="7" r="5" />
              <path d="M4.5 7h5M7 4.5v5M11 11l3 3" />
            </svg>
          </button>
          {zoom.zoomed && (
            <button
              onClick={() => zoom.reset()}
              className="h-8 px-2.5 rounded-full hover:bg-white/10 text-ui-xs text-white/90 transition-colors duration-motion"
              aria-label={t("studio.lbActualSize")}
              title={t("studio.lbActualSizeTitle")}
            >
              1:1
            </button>
          )}
        </div>
      )}
      </div>

      {/* Tags in der Einzelansicht (#88): zuweisen, entfernen, neu
          anlegen — Bild für Bild, ohne zurück ins Raster. Dunkle Tokens
          erzwungen, weil die Leiste immer über Schwarz liegt. */}
      <div
        className="lumio-force-dark absolute bottom-3 inset-x-0 z-30 flex flex-col items-center gap-1.5 px-4 pointer-events-none"
      >
        <div
          className="pointer-events-auto max-w-[92vw] flex items-center gap-2 bg-black/60 backdrop-blur-sm rounded-full pl-3 pr-2 py-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          <TagIcon />
          <TagPicker
            current={file.tags ?? []}
            allowCreate
            placement="top"
            onAssign={async (tagId, tag) => {
              await api.assignTagToFile(file.id, tagId);
              if (tag) {
                onFileTagsChange(file.id, [
                  ...(file.tags ?? []),
                  { id: tag.id, name: tag.name, color: tag.color },
                ]);
              }
            }}
            onRemove={async (tagId) => {
              await api.removeTagFromFile(file.id, tagId);
              onFileTagsChange(
                file.id,
                (file.tags ?? []).filter((x) => x.id !== tagId)
              );
            }}
          />
        </div>
        <div className="text-center text-white/60 text-ui-sm max-w-[80vw] truncate">
          {/* Bei ausgeschalteten Dateinamen die Position statt eines leeren
              Streifens — sonst weiss man in einer 400-Bild-Galerie nicht
              mehr, wo man gerade ist. */}
          {showFilename
            ? file.originalFilename
            : t("studio.lbPosition", { n: i + 1, total: files.length })}
        </div>
        {/* #104: In einer Sammelgalerie die Galerie, der die Datei gehört. */}
        {file.sourceGallery && (
          <Link
            href={`/studio/${file.sourceGallery.id}`}
            className="pointer-events-auto text-white/55 hover:text-white text-ui-xs underline-offset-2 hover:underline"
          >
            {t("collection.fromGallery", { title: file.sourceGallery.title })} ↗
          </Link>
        )}
      </div>
    </div>
  );
}

/** Dateinamen-Filter (#90) in der Werkzeugleiste über dem Raster. */
function FilenameFilterInput({
  value,
  onChange,
  invalid,
  shown,
  total,
  otherFilterActive = false,
}: {
  value: string;
  onChange: (v: string) => void;
  invalid: boolean;
  shown: number;
  total: number;
  /** Anderer Filter (Metadaten) aktiv — dann die Trefferzahl auch zeigen. */
  otherFilterActive?: boolean;
}) {
  const t = useT();
  const active = value.trim() !== "";
  return (
    <div className="flex items-center gap-2">
      {(active || otherFilterActive) && !invalid && (
        <span className="text-ui-xs text-ink-tertiary tabular-nums whitespace-nowrap">
          {t("studio.nameFilterCount", { shown, total })}
        </span>
      )}
      <div className="relative">
        <svg
          viewBox="0 0 16 16"
          className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-ink-tertiary pointer-events-none"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <circle cx="7" cy="7" r="4.5" />
          <path d="M10.5 10.5L14 14" />
        </svg>
        <input
          type="search"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") onChange("");
          }}
          placeholder={t("studio.nameFilterPlaceholder")}
          aria-label={t("studio.nameFilterLabel")}
          aria-invalid={invalid}
          title={invalid ? t("studio.nameFilterInvalid") : t("studio.nameFilterHelp")}
          className={`h-8 w-56 pl-8 pr-2 rounded-md bg-surface-sunken border text-ui-sm text-ink-primary placeholder:text-ink-tertiary focus:outline-none transition-colors duration-motion ${
            invalid
              ? "border-semantic-danger"
              : active
                ? "border-accent"
                : "border-line-subtle hover:border-line-strong focus:border-accent"
          }`}
        />
      </div>
    </div>
  );
}

/** Tag-Symbol für die Tag-Leiste der Einzelansicht. */
function TagIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      className="w-4 h-4 shrink-0 text-white/60"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 2.75v4.5c0 .4.16.78.44 1.06l5.25 5.25a1.5 1.5 0 0 0 2.12 0l3.5-3.5a1.5 1.5 0 0 0 0-2.12L8.06 2.69A1.5 1.5 0 0 0 7 2.25H2.5a.5.5 0 0 0-.5.5z" />
      <circle cx="5.25" cy="5.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** FileTile — eine Kachel in der Studio-Gallery-Grid.
 *
 *  WICHTIG: memoized. Bei grossen Galerien (1000+ Files) wuerde
 *  jeder setSelected-Update sonst alle Tiles re-rendern. Auf iPhone
 *  Safari kann das mehrere Sekunden blocken — der Folge-Tap auf
 *  einen Button (z.B. 'Loeschen') wird dann verworfen.
 *  Memo greift, weil:
 *   - file, selectionMode, onToggle stabile Identitaeten haben
 *     (onToggle ist useCallback im Parent, file kommt aus stabiler
 *     gallery.files-Array, selectionMode ist Boolean).
 *   - selected ist Boolean, also nur das EINE getoggelte Tile
 *     re-rendert beim Single-Click.
 *  Bei Select-All bleibt der initiale Render mit allen Tiles
 *  unvermeidlich (alle aendern selected=true gleichzeitig), aber
 *  jeder spaetere Einzel-Toggle ist schnell.
 */
const FileTile = memo(_FileTile);

function _FileTile({
  file,
  index,
  mode,
  selected,
  showFilename,
  onToggle,
  onOpen,
}: {
  file: GalleryFile;
  index: number;
  mode: "view" | "select" | "sort";
  selected: boolean;
  /** Dateinamen-Overlay anzeigen? Geraete-Praeferenz des Studio-Users,
   *  nicht die Kunden-Sichtbarkeit (das ist customerLabelMode an der
   *  Galerie). Boolean, bricht das memo also nicht. */
  showFilename: boolean;
  /** Bekommt die file.id als Argument, damit der Caller keinen
   *  Arrow-Wrapper () => onToggle(file.id) bauen muss — der wuerde
   *  bei jedem Render eine neue Funktion erzeugen und memo brechen. */
  onToggle: (fileId: string, shiftKey?: boolean) => void;
  /** Öffnet die Großansicht (Lightbox) im Ansehen-Modus. */
  onOpen: (fileId: string) => void;
}) {
  const t = useT();
  const selectionMode = mode === "select";
  const sortMode = mode === "sort";
  const isHidden = file.status === "hidden";
  const isFailed = file.status === "failed";
  // Noch nicht fertig verarbeitet (Upload läuft oder Worker rechnet noch,
  // z.B. HLS-Transcoding bei Videos). Wichtig fürs Badge: Video-Poster
  // werden früh geschrieben — eine Kachel MIT Thumbnail kann trotzdem
  // noch mitten in der Verarbeitung stecken.
  const isTransient =
    file.status === "processing" || file.status === "uploading";
  // Pending-Approval: File kam via UploadLink und ist noch nicht
  // freigegeben. Studio sieht es mit Badge; Customer noch nicht
  // (publicVisibility-Filter im API). Freigabe läuft über die
  // Bulk-Toolbar oben, nicht über den Tile selbst.
  const isPending =
    file.uploadedVia === "upload_link" &&
    file.publicVisibility === "hidden";
  // Rejected: Studio hat aktiv abgelehnt. S3-Objekte sind weg, DB-Row
  // bleibt. Tile zeigt einen dunklen Platzhalter mit Reject-Badge und
  // dem Grund als Tooltip — kein Thumbnail mehr verfügbar.
  const isRejected = file.publicVisibility === "rejected";

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: file.id, disabled: !sortMode });

  // Reveal-Animation nur für die ersten 24 Tiles staffeln. Bei großen
  // Galerien wäre der totale Delay sonst > 1s, was sich schleppend anfühlt.
  const animationDelay = `${Math.min(index, 24) * 30}ms`;

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 10 : "auto",
    animationDelay,
  };

  return (
    <li
      ref={setNodeRef}
      style={style}
      className={`group aspect-square rounded-sm overflow-hidden relative bg-surface-sunken border animate-reveal ${
        selected
          ? "border-accent ring-1 ring-accent"
          : isFailed
          ? "border-semantic-danger/40 hover:border-semantic-danger/70"
          : isRejected
          ? "border-semantic-danger/30 hover:border-semantic-danger/50"
          : "border-line-subtle hover:border-line-strong"
      } ${
        sortMode
          ? "cursor-grab active:cursor-grabbing touch-none"
          : "cursor-pointer"
      } ${selectionMode ? "select-none" : ""} transition-colors duration-motion`}
      // Shift+Mousedown würde sonst eine native Text-/Bildmarkierung
      // aufziehen (die orange Fläche aus #79) statt Kacheln auszuwählen.
      onMouseDown={
        selectionMode
          ? (e) => {
              if (e.shiftKey) e.preventDefault();
            }
          : undefined
      }
      onClick={
        selectionMode
          ? (e) => onToggle(file.id, e.shiftKey)
          : mode === "view"
          ? () => onOpen(file.id)
          : undefined
      }
      title={
        isRejected
          ? file.rejectedReason
            ? `${t("studio.uploadLinks.rejectedBadge")}: ${file.rejectedReason}`
            : t("studio.uploadLinks.rejectedBadge")
          : isFailed
          ? file.errorMessage
            ? fileErrorText(t, file.errorMessage)
            : "Verarbeitung fehlgeschlagen"
          : undefined
      }
      {...(sortMode ? attributes : {})}
      {...(sortMode ? listeners : {})}
    >
      {isRejected ? (
        // Rejected: S3-Objekte sind weg, kein Thumbnail mehr verfügbar.
        // Wir zeigen einen dunklen Platzhalter mit Grund. Wenn der User
        // den Cursor drüber hält bekommt er den vollen Reject-Reason im
        // title-Tooltip (siehe oben).
        <div className="w-full h-full flex items-center justify-center bg-semantic-danger/10 p-2">
          <div className="text-center">
            <div className="text-2xl opacity-40">⊘</div>
            <div className="text-ui-xs text-ink-tertiary mt-1 line-clamp-2">
              {file.rejectedReason ?? t("studio.uploadLinks.rejectedNoReason")}
            </div>
          </div>
        </div>
      ) : file.thumbUrl ? (
        // Bei failed: Thumbnail trotzdem anzeigen wenn vorhanden, aber stark
        // abgedunkelt und mit klarem Failed-Badge oben rechts. Das nimmt der
        // UI die "alles ok"-Illusion, die uns beim events-Import-Bug Stunden
        // gekostet hat. Studio-Detail-Seite blieb damals zeigend, weil
        // thumb-Renditions vor dem Status-Fail geschrieben wurden.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={file.thumbUrl}
          alt={file.originalFilename}
          className={`w-full h-full object-cover ${
            isHidden ? "opacity-40" : isFailed ? "opacity-30 grayscale" : ""
          }`}
          loading="lazy"
          draggable={false}
        />
      ) : (
        <div className="w-full h-full flex items-center justify-center text-ui-xs text-ink-tertiary text-center p-2">
          <div>
            <div className="font-mono uppercase text-ui-xs text-ink-tertiary/70">
              {file.kind}
            </div>
            <div className="mt-1">
              {file.status === "processing"
                ? t("studio.statusProcessing")
                : file.status === "uploading"
                ? t("studio.statusUploading")
                : file.status === "failed"
                ? t("common.error")
                : file.status === "hidden"
                ? t("studio.statusHidden")
                : file.originalFilename}
            </div>
          </div>
        </div>
      )}

      {/* Selection-Checkbox */}
      {selectionMode && (
        <div
          className={`absolute top-1.5 left-1.5 w-5 h-5 rounded-xs border flex items-center justify-center text-ui-xs font-bold transition-colors duration-motion ${
            selected
              ? "bg-accent border-accent text-accent-contrast"
              : "bg-surface-overlay/80 backdrop-blur-sm border-line-strong text-transparent"
          }`}
        >
          {selected ? "✓" : ""}
        </div>
      )}

      {/* Failed-Badge — überlagert ggf. den Hidden-Badge, weil failed das
          spezifischere Problem ist */}
      {isFailed && (
        <div className="absolute top-1.5 right-1.5 text-ui-xs uppercase tracking-wider px-1.5 py-0.5 rounded-xs bg-semantic-danger/90 text-surface-canvas font-medium">
          {t("common.error")}
        </div>
      )}

      {/* Processing-Badge — auch auf Kacheln MIT Thumbnail. Video-Poster
          entstehen früh, HLS/Renditions können danach noch Minuten brauchen;
          ohne Badge sah die Kachel nach einem Reload fertig aus, obwohl die
          Datei in geteilten Links noch fehlte. */}
      {isTransient && !isFailed && (
        <div className="absolute top-1.5 right-1.5 text-ui-xs uppercase tracking-wider px-1.5 py-0.5 rounded-xs bg-surface-overlay/90 backdrop-blur-sm text-ink-primary font-medium flex items-center gap-1">
          <span className="inline-block w-2.5 h-2.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
          {t("studio.processingBadge")}
        </div>
      )}

      {/* Hidden-Badge (nur wenn nicht failed — sonst Doppel-Badge) */}
      {isHidden && !isFailed && (
        <div className="absolute top-1.5 right-1.5 text-ui-xs uppercase tracking-wider px-1.5 py-0.5 rounded-xs bg-semantic-warning/90 text-surface-canvas font-medium">
          {t("studio.statusHidden")}
        </div>
      )}

      {/* Pending-Approval: File kam via UploadLink, Studio muss freigeben.
          Badge oben-rechts (überschneidet sich nicht mit isHidden, weil
          publicVisibility=hidden ≠ status=hidden — File ist ready, nur
          nicht für Customer sichtbar). Freigabe passiert über die
          Toolbar (Bulk-Action), nicht über den Tile selbst — auf dem
          Tile würde der Approve-Button mit dem Drag-and-Drop kollidieren
          (Klick wird als Drag-Start interpretiert). */}
      {isPending && !isFailed && !isTransient && (
        <div
          className="absolute top-1.5 right-1.5 text-ui-xs uppercase tracking-wider px-1.5 py-0.5 rounded-xs bg-accent/90 text-accent-contrast font-medium"
          title={t("studio.uploadLinks.pendingHint")}
        >
          {t("studio.uploadLinks.pendingBadge")}
        </div>
      )}

      {/* Rejected-Badge — abgewiesener Upload, S3-Objekte sind weg.
          Im Reject-Pattern legitim mit dem Hidden-Badge zu kollidieren,
          weil rejected-Files NICHT gleichzeitig status='hidden' sind
          (das wäre ein Studio-Workflow-State, getrennt von publicVis-
          ibility). */}
      {isRejected && (
        <div
          className="absolute top-1.5 right-1.5 text-ui-xs uppercase tracking-wider px-1.5 py-0.5 rounded-xs bg-semantic-danger/90 text-surface-canvas font-medium"
          title={
            file.rejectedReason
              ? `${t("studio.uploadLinks.rejectedBadge")}: ${file.rejectedReason}`
              : t("studio.uploadLinks.rejectedBadge")
          }
        >
          {t("studio.uploadLinks.rejectedBadge")}
        </div>
      )}

      {/* Format-Badge für RAW + HEIC. Nicht für reguläres image/video — dort
          wäre das nur visueller Lärm. Sitzt unten-rechts, damit es sich nicht
          mit der Selection-Checkbox (oben-links) oder dem Hidden-Badge
          (oben-rechts) prügelt. */}
      {(file.kind === "raw" || file.kind === "heic") && (
        <div
          className="absolute bottom-1.5 right-1.5 text-[9px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded-xs bg-black/60 backdrop-blur-sm text-white/85"
          title={
            file.kind === "raw"
              ? "Camera RAW"
              : "HEIC/HEIF (iPhone-Format)"
          }
        >
          {file.kind === "raw" ? "RAW" : "HEIC"}
        </div>
      )}

      {/* Video-Indikator: dezenter Play-Punkt unten-LINKS, damit er sich
          nicht mit dem RAW/HEIC-Badge (unten-rechts), der Auswahl-Checkbox
          (oben-links) oder den Status-Badges (oben-rechts) überschneidet.
          Bewusst klein und halbtransparent — nur ein Hinweis, kein
          Hingucker. Nur zeigen, wenn auch ein Vorschaubild da ist. */}
      {file.kind === "video" && file.thumbUrl && (
        <div
          className="absolute bottom-1.5 left-1.5 w-5 h-5 rounded-full bg-black/45 backdrop-blur-sm flex items-center justify-center pointer-events-none ring-1 ring-white/25"
          title={t("studio.uploadAllow.kindVideo")}
          aria-label={t("studio.uploadAllow.kindVideo")}
        >
          <svg
            viewBox="0 0 24 24"
            className="w-2.5 h-2.5 text-white/90"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5Z" />
          </svg>
        </div>
      )}

      {/* #104: Hinweis, dass Sammelgalerien auf diese Datei verweisen –
          unten links, neben dem Video-Symbol. */}
      {(file.collectionCount ?? 0) > 0 && (
        <div
          className={`absolute bottom-1.5 ${file.kind === "video" ? "left-8" : "left-1.5"} h-5 px-1.5 rounded-full bg-black/45 backdrop-blur-sm flex items-center gap-1 text-white/90 text-[10px] tabular-nums ring-1 ring-white/25`}
          title={t("collection.tileHint", { count: file.collectionCount ?? 0 })}
        >
          <CollectionGlyph className="w-2.5 h-2.5" />
          {file.collectionCount}
        </div>
      )}

      {/* Filename-Overlay erscheint auf Hover — nur wenn der Studio-User
          Dateinamen eingeschaltet hat (Toolbar-Toggle). */}
      {showFilename && (
        <div className="absolute bottom-0 inset-x-0 p-1.5 bg-gradient-to-t from-black/80 via-black/40 to-transparent text-white text-ui-xs truncate opacity-0 group-hover:opacity-100 transition-opacity duration-motion">
          {file.originalFilename}
        </div>
      )}
    </li>
  );
}

/** Symbol für Sammelgalerien (#104): zwei gestapelte Rahmen. */
function CollectionGlyph({ className = "w-3 h-3" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="2" y="4.5" width="9.5" height="9.5" rx="1.5" />
      <path d="M4.5 2h8a1.5 1.5 0 0 1 1.5 1.5v8" />
    </svg>
  );
}
