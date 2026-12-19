"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  api,
  ApiError,
  type CustomerLabelMode,
  type PublicFile,
  type PublicGalleryMeta,
  type PublicSection,
  type MySelection,
  type Comment,
} from "@/lib/api";
import { VideoMarkup } from "./VideoMarkup";
import { ZipDownloadButton } from "./ZipDownloadButton";
import { CustomerTagFilter } from "./CustomerTagFilter";
import { Slideshow } from "./Slideshow";
import { GalleryHero } from "./GalleryHero";
import { ShareButton } from "./ShareButton";
import { usePickedFiles } from "./usePickedFiles";
import { useT } from "@/lib/i18n";
import { fileLabel, shareFilename } from "@/lib/fileLabel";
import { useReveal } from "@/lib/useReveal";
import { useImageZoom } from "@/lib/useImageZoom";
import {
  AnnotationOverlay,
  AnnotationToolbar,
  annotationInfo,
  extractImageStrokes,
  type AnnotationStroke,
  type AnnotationTool,
  type AnnotationColor,
} from "@/components/annotation/AnnotationOverlay";
import {
  CommentCard,
  MarkupDraftCard,
  draftHasContent,
  draftToCommentInput,
  emptyDraft,
  type MarkupDraft,
} from "@/components/annotation/MarkupComments";
import { shouldIgnoreShortcut } from "@/lib/keyboard";
import { ERROR_MIN_AGE_MS, useRefreshUrls } from "@/lib/presignRefresh";
import { CheckIcon } from "@/components/ui/CheckIcon";
import { Modal, DialogActions } from "@/components/ui/Modal";

interface Props {
  meta: PublicGalleryMeta;
  slug: string;
  files: PublicFile[];
  mySelections: Record<string, MySelection>;
  /** Datei-IDs, auf denen der Visitor eigenes Feedback (Kommentar/
   *  Markierung) hinterlassen hat — fürs dezente Grid-Icon. */
  myCommentFileIds: string[];
  finalizedAt: string | null;
  canSelect: boolean;
  /** Darf dieser Visitor Kommentare/Markierungen schreiben? Nur mit
   *  persönlichem Link + canComment. Lesen geht auch ohne (#78). */
  canComment?: boolean;
  /** Wenn true: zeigt einen Print-Shop-Button in der Toolbar, der zur
   *  /g/:slug/print-shop-Page verlinkt. Default false. */
  printShopAvailable?: boolean;
  onSelectionChange: (fileId: string, sel: MySelection) => void;
  /** Auswahl abgeben. Wirft bei Fehler (wird im Dialog angezeigt). */
  onFinalize: () => void | Promise<void>;
  /** Abgegebene Auswahl wieder öffnen („Auswahl ändern"). */
  onReopen: () => Promise<void>;
}

type FilterMode = "all" | "liked" | "red" | "yellow" | "green";

type SortMode = "gallery" | "name" | "taken";

/**
 * Bild-Bezeichnung fuer die ganze Kundengalerie.
 *
 * Als Context und nicht als Prop, weil sonst drei Ebenen
 * (GalleryView → FilesGrid → GalleryTile) und zusaetzlich Lightbox und
 * Slideshow je zwei weitere Props durchschleifen muessten — FilesGrid
 * wird an mehreren Stellen gerendert (Default-Bucket + je Section), und
 * genau dort wuerde man den Parameter irgendwann vergessen.
 *
 * `visible` ist der Kunden-Toggle: er schaltet nur zwischen `mode` und
 * "aus", nie den Modus selbst.
 */
type LabelCtx = {
  mode: CustomerLabelMode;
  total: number;
  visible: boolean;
};

const LabelContext = createContext<LabelCtx>({
  mode: "hidden",
  total: 0,
  visible: false,
});

/** Gibt den anzuzeigenden Text zurueck, oder null wenn nichts angezeigt
 *  werden soll. `alt` ist der Fallback fuer alt-Attribute: dort wollen
 *  wir auch bei versteckter Bezeichnung etwas Sinnvolles fuer
 *  Screenreader haben (die Position verraet nichts, die ist im Grid
 *  ohnehin sichtbar). */
function useFileLabel(file: PublicFile): { text: string | null; alt: string } {
  const ctx = useContext(LabelContext);
  const t = useT();
  const text = fileLabel(file, ctx.mode, ctx.total, ctx.visible, t);
  const alt =
    text ?? t("gallery.labelIndex", { n: file.labelIndex, total: ctx.total });
  return { text, alt };
}

// Natürlich-numerischer Vergleich, damit "IMG_2" vor "IMG_10" kommt
// (lexikografisch wäre es umgekehrt). Sprachneutral, Groß/Klein egal.
const _nameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

// Sortiert eine Datei-Liste für die ANZEIGE. "gallery" lässt die vom
// Backend gelieferte Reihenfolge (= manueller sortIndex) unangetastet.
// Gibt bei name/taken eine sortierte Kopie zurück — die Original-Liste
// und damit der gespeicherte sortIndex werden NIE verändert.
function sortPublicFiles(list: PublicFile[], mode: SortMode): PublicFile[] {
  if (mode === "gallery") return list;
  const copy = [...list];
  if (mode === "name") {
    // filename ist null, wenn die Galerie dem Kunden keine Dateinamen
    // zeigt. Die Option wird dann gar nicht angeboten (siehe Toolbar) —
    // der Fallback haelt die Sortierung trotzdem stabil, falls sie ueber
    // einen alten State-Wert doch erreicht wird.
    copy.sort((a, b) =>
      _nameCollator.compare(a.filename ?? "", b.filename ?? "")
    );
    return copy;
  }
  // mode === "taken": Aufnahmedatum aufsteigend. Dateien ohne EXIF-Datum
  // ans Ende — in ihrer bisherigen (Galerie-)Reihenfolge, weil
  // Array.prototype.sort stabil ist.
  copy.sort((a, b) => {
    const ta = a.takenAt ? Date.parse(a.takenAt) : NaN;
    const tb = b.takenAt ? Date.parse(b.takenAt) : NaN;
    const na = Number.isNaN(ta);
    const nb = Number.isNaN(tb);
    if (na && nb) return 0;
    if (na) return 1;
    if (nb) return -1;
    return ta - tb;
  });
  return copy;
}

export function GalleryView({
  meta,
  slug,
  files,
  mySelections,
  myCommentFileIds,
  finalizedAt,
  canSelect,
  canComment = false,
  printShopAvailable = false,
  onSelectionChange,
  onFinalize,
  onReopen,
}: Props) {
  const t = useT();
  // Der gemeinsame Sticky-Header (Toolbar + Sections-Navi). Die Navi
  // misst darüber ihre echte Höhe für das Scroll-Offset der
  // Section-Anker.
  const stickyHeaderRef = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState<FilterMode>("all");
  // Kundenseitige Ansichts-Sortierung. Rein clientseitig & ephemer —
  // ändert NICHTS am gespeicherten sortIndex. "gallery" = die manuelle
  // Reihenfolge des Studios (Default), beim Reload wieder aktiv.
  const [sortMode, setSortMode] = useState<SortMode>("gallery");
  // Customer-side Tag-Filter: Set von Tag-IDs (UND-Semantik). Nur
  // aktiv wenn meta.customerTagFilterEnabled — die UI rendern wir
  // bedingt unten. State immer halten damit Toggle nicht alles
  // ueberraschend resetted.
  const [tagFilter, setTagFilter] = useState<Set<string>>(new Set());
  // Bild-Bezeichnung: Modus kommt vom Studio, das Ein-/Ausblenden darf
  // der Kunde (wenn erlaubt) selbst. Startwert = an, weil das Studio den
  // Modus bewusst gesetzt hat; die Kundenwahl ueberschreibt das dann.
  const labelMode: CustomerLabelMode = meta.customerLabelMode ?? "hidden";
  // files.length > 0: in einer leeren Galerie gibt es nichts zu
  // bezeichnen, da waere der Umschalter ein Klick ins Nichts.
  const labelToggleAllowed =
    labelMode !== "hidden" &&
    meta.customerLabelToggleEnabled !== false &&
    files.length > 0;
  const [labelVisible, setLabelVisible] = useState(true);
  // Pro Galerie im localStorage, nicht in der DB: eine reine
  // Ansichtsvorliebe, und Galerien laufen oft ueber einen Link ohne
  // Account — es gibt also gar keinen User, an dem das haengen koennte.
  useEffect(() => {
    if (!labelToggleAllowed) return;
    try {
      const v = localStorage.getItem(`lumio.gallery.${slug}.labels`);
      if (v !== null) setLabelVisible(v === "1");
    } catch {
      /* localStorage nicht verfuegbar (Private Mode) — Default greift */
    }
  }, [slug, labelToggleAllowed]);
  const toggleLabels = useCallback(() => {
    setLabelVisible((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(
          `lumio.gallery.${slug}.labels`,
          next ? "1" : "0"
        );
      } catch {}
      return next;
    });
  }, [slug]);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [slideshowIdx, setSlideshowIdx] = useState<number | null>(null);
  const [finalizing, setFinalizing] = useState(false);
  // Auswahl ist ein bewusster Modus (Button „Auswählen"): nur darin sind
  // die leeren Haken sichtbar und Klicks ändern etwas. Abgegeben
  // (finalizedAt) ist die Auswahl gesperrt — je nach Galerie-Einstellung
  // kann der Kunde sie über „Auswahl ändern" wieder öffnen oder nicht.
  const [selectMode, setSelectMode] = useState(false);
  const [finalizeOpen, setFinalizeOpen] = useState(false);
  const [finalizeError, setFinalizeError] = useState<string | null>(null);
  const [reopening, setReopening] = useState(false);
  const selectionLocked = !!finalizedAt;
  const reopenAllowed = meta.selectionReopenAllowed !== false;
  useEffect(() => {
    if (finalizedAt) setSelectMode(false);
  }, [finalizedAt]);
  // Datei-IDs mit eigenem Feedback (Kommentar/Markierung) fürs Grid-Icon.
  // Aus dem Prop geseedet (Server-Wahrheit beim Laden), lokal optimistisch
  // hochgezählt sobald der Visitor in der Lightbox etwas speichert — damit
  // das Icon sofort nach dem Schließen erscheint, ohne Reload.
  const [commentedIds, setCommentedIds] = useState<Set<string>>(
    () => new Set(myCommentFileIds)
  );
  useEffect(() => {
    setCommentedIds(new Set(myCommentFileIds));
  }, [myCommentFileIds]);
  const markCommented = useCallback((fileId: string) => {
    setCommentedIds((prev) => {
      if (prev.has(fileId)) return prev;
      const next = new Set(prev);
      next.add(fileId);
      return next;
    });
  }, []);

  // Pick-Modus: Customer kann Bilder ad-hoc markieren und gezielt
  // herunterladen, unabhängig vom Like/Selection-System des
  // Collaboration-Modus. State lebt im localStorage, der Server kriegt
  // die IDs nur bei der ZIP-Anfrage. Funktioniert in allen Galerie-
  // Modes (auch presentation), solange downloads aktiviert sind.
  const [pickMode, setPickMode] = useState(false);
  const picks = usePickedFiles(slug);

  // Auswahl-Interaktion ist nur möglich, wenn (a) die Galerie überhaupt im
  // collaboration-Modus ist und (b) der Visitor einen Access-Token hat,
  // der canSelect erlaubt. Ohne (b) wäre jeder Like-Versuch eine 403-Falle
  // gewesen und der Kunde hätte sich gefragt, warum nach Reload alles weg
  // ist. Wir bündeln das als interactive-Boolean und blenden die Auswahl-UI
  // aus, wenn es nicht passt.
  const interactive = meta.mode === "collaboration" && canSelect;
  // Darf gerade wirklich geändert werden?
  const selectEditing = interactive && selectMode && !selectionLocked;
  // Kommentare und Annotations (= 'Markieren'-Werkzeuge) machen nur Sinn
  // in einer Collaboration-Galerie. Bei einer Presentation-Galerie
  // ('reine Anzeige') sollen weder die UI-Buttons noch die Annotation-
  // Overlays angezeigt werden — selbst wenn das Studio commentsEnabled
  // noch auf true hat. Studio kann den Toggle gesetzt lassen wenn es
  // spaeter den Modus zurueckdreht; UI haerted hier defensiv.
  const commentsActive =
    meta.commentsEnabled && meta.mode === "collaboration";

  const filtered = useMemo(() => {
    let out = files;
    // Auswahl-Filter (liked / Farben)
    if (filter !== "all") {
      out = out.filter((f) => {
        const sel = mySelections[f.id];
        if (!sel) return false;
        if (filter === "liked") return sel.liked;
        return sel.color === filter;
      });
    }
    // Tag-Filter (UND-Semantik) — nur wenn Galerie das aktiviert hat.
    // Wir pruefen tagFilter.size statt customerTagFilterEnabled, weil
    // tagFilter ohne aktives Feature ohnehin leer ist (UI versteckt).
    if (tagFilter.size > 0) {
      out = out.filter((f) => {
        const fileTagIds = new Set((f.tags ?? []).map((t) => t.id));
        for (const tagId of tagFilter) {
          if (!fileTagIds.has(tagId)) return false;
        }
        return true;
      });
    }
    return out;
  }, [files, mySelections, filter, tagFilter]);

  // Die Lightbox und der Click-Handler müssen die GLEICHE Reihenfolge
  // sehen wie das Galerie-Grid — sonst springt der "Weiter"-Pfeil zu
  // unerwarteten Bildern (vorher: filtered + Sections wurden angezeigt,
  // aber Lightbox kriegte die globale files-Liste).
  //
  // Drei Anzeige-Modi:
  //   - keine Sections, oder Filter aktiv → ein flaches Grid mit
  //     `filtered` in der globalen Sortier-Reihenfolge.
  //   - Sections + filter=all → Default-Bucket (sectionId=null) zuerst,
  //     dann pro Section in deren sortIndex-Reihenfolge.
  //
  // Wir spiegeln genau das hier, damit Lightbox und Grid synchron sind.
  const orderedFiles = useMemo(() => {
    const sectionsActive = meta.sections.length > 0 && filter === "all";
    if (!sectionsActive) return sortPublicFiles(filtered, sortMode);
    const out: PublicFile[] = [];
    // Default-Bucket: alle Files ohne sectionId — innerhalb des Buckets
    // gemäß sortMode sortiert (gallery = unveränderte Backend-Reihenfolge).
    out.push(
      ...sortPublicFiles(
        filtered.filter((f) => f.sectionId === null),
        sortMode
      )
    );
    // Dann pro Section (in der Reihenfolge wie meta.sections), jeweils
    // innerhalb der Section sortiert. Die Section-Gruppierung selbst
    // bleibt also immer erhalten — sortiert wird nur INNERHALB.
    for (const section of meta.sections) {
      out.push(
        ...sortPublicFiles(
          filtered.filter((f) => f.sectionId === section.id),
          sortMode
        )
      );
    }
    return out;
  }, [filtered, meta.sections, filter, sortMode]);

  // ---- Auswahl direkt im Raster (#93, #97, #92) --------------------------
  // In einer Kollaborations-Galerie mit Auswahlrecht gibt es genau EIN
  // Auswahl-Symbol: den Haken. Er sitzt immer sichtbar auf jeder Kachel
  // (kein Auswahl-Modus mehr), schreibt in die Server-Auswahl, die das
  // Studio sieht (= `liked`), und ist derselbe Zustand wie der Haken in
  // der Einzelansicht. Klick auf den Haken wählt aus, Klick aufs Bild
  // öffnet es. Shift-Klick überträgt den Zustand des zuletzt normal
  // angeklickten Bildes (Anker) auf den Bereich bis zum Ziel, in der
  // angezeigten Reihenfolge (orderedFiles) — wie im Studio-Raster. Der
  // Anker bleibt stehen, mehrere Shift-Klicks verschieben den Bereich.
  // Die lokale Download-Merkliste (pickMode) bleibt nur für Galerien
  // ohne Auswahlrecht — sonst hätten Kunden wieder zwei Haken.
  type Anchor = { id: string; select: boolean } | null;
  const selectAnchorRef = useRef<Anchor>(null);
  const pickAnchorRef = useRef<Anchor>(null);
  const [gridLimitMessage, setGridLimitMessage] = useState<string | null>(
    null
  );
  useEffect(() => {
    if (!gridLimitMessage) return;
    const id = setTimeout(() => setGridLimitMessage(null), 3500);
    return () => clearTimeout(id);
  }, [gridLimitMessage]);

  /** IDs von `anchor` bis `target` (inklusive) in Anzeige-Reihenfolge;
   *  ohne gültigen Anker nur `target`. */
  const rangeIds = useCallback(
    (anchor: string | null, target: string): string[] => {
      const ids = orderedFiles.map((f) => f.id);
      const b = ids.indexOf(target);
      const a = anchor ? ids.indexOf(anchor) : -1;
      if (a < 0 || b < 0) return [target];
      const [from, to] = a < b ? [a, b] : [b, a];
      return ids.slice(from, to + 1);
    },
    [orderedFiles]
  );

  const toggleSelected = useCallback(
    async (fileId: string, shift: boolean) => {
      if (!selectEditing) return;
      const anchor = selectAnchorRef.current;
      const useRange =
        shift && !!anchor && orderedFiles.some((f) => f.id === anchor.id);
      let target: boolean;
      let ids: string[];
      if (useRange && anchor) {
        target = anchor.select;
        ids = rangeIds(anchor.id, fileId);
      } else {
        target = !(mySelections[fileId]?.liked ?? false);
        ids = [fileId];
        selectAnchorRef.current = { id: fileId, select: target };
      }
      // Nur die, die sich wirklich ändern.
      ids = ids.filter((id) => (mySelections[id]?.liked ?? false) !== target);
      // Auswahl-Limit: beim Hinzufügen nur so viele wie noch Platz ist,
      // in Anzeige-Reihenfolge ab dem Anker.
      if (target && meta.selectionLimit !== null) {
        const already = Object.values(mySelections).filter(
          (s) => s.liked
        ).length;
        const room = Math.max(0, meta.selectionLimit - already);
        if (ids.length > room) {
          setGridLimitMessage(
            t("gallery.selectionLimitReached", { limit: meta.selectionLimit })
          );
          // Vom geklickten Bild aus Richtung Anker auffüllen, damit das
          // angeklickte Bild auf jeden Fall dabei ist, wenn Platz ist.
          if (ids[ids.length - 1] !== fileId) ids.reverse();
          ids = ids.slice(ids.length - room);
        }
      }
      if (ids.length === 0) return;
      const previous = new Map(
        ids.map((id) => [
          id,
          mySelections[id] ?? { color: null, rating: null, liked: false },
        ])
      );
      for (const [id, prev] of previous) {
        onSelectionChange(id, { ...prev, liked: target });
      }
      // Nacheinander speichern: bei vielen Bildern (Shift-Bereich) keine
      // Request-Lawine, und das Server-Limit greift in Klick-Reihenfolge.
      let limitHit = false;
      for (const [id, prev] of previous) {
        if (limitHit) {
          onSelectionChange(id, prev);
          continue;
        }
        try {
          await api.setSelection(slug, id, { ...prev, liked: target });
        } catch (err) {
          onSelectionChange(id, prev);
          if (err instanceof ApiError && err.code === "selection_finalized") {
            limitHit = true;
            setGridLimitMessage(t("gallery.selectLockedTitle"));
          } else if (
            err instanceof ApiError &&
            err.code === "selection_limit_reached"
          ) {
            limitHit = true;
            setGridLimitMessage(
              t("gallery.selectionLimitReached", {
                limit: meta.selectionLimit ?? 0,
              })
            );
          } else {
            console.error(err);
          }
        }
      }
    },
    [
      mySelections,
      orderedFiles,
      rangeIds,
      meta.selectionLimit,
      onSelectionChange,
      slug,
      t,
      selectEditing,
    ]
  );

  const togglePicked = useCallback(
    (fileId: string, shift: boolean) => {
      const anchor = pickAnchorRef.current;
      if (
        !shift ||
        !anchor ||
        !orderedFiles.some((f) => f.id === anchor.id)
      ) {
        pickAnchorRef.current = { id: fileId, select: !picks.picked.has(fileId) };
        picks.toggle(fileId);
        return;
      }
      const ids = rangeIds(anchor.id, fileId);
      if (anchor.select) picks.add(ids);
      else for (const id of ids) picks.remove(id);
    },
    [picks, rangeIds, orderedFiles]
  );
  // Merkliste nur ohne Auswahlrecht (siehe oben).
  const pickingAllowed = !interactive && meta.downloadEnabled;
  const pickCount = pickingAllowed ? picks.size : 0;


  const stats = useMemo(() => {
    const sels = Object.values(mySelections);
    return {
      total: files.length,
      liked: sels.filter((s) => s.liked).length,
      red: sels.filter((s) => s.color === "red").length,
      yellow: sels.filter((s) => s.color === "yellow").length,
      green: sels.filter((s) => s.color === "green").length,
    };
  }, [files, mySelections]);

  const labelCtx = useMemo<LabelCtx>(
    () => ({
      mode: labelMode,
      total: files.length,
      // Wenn das Studio den Kunden-Toggle nicht erlaubt, ist die
      // Bezeichnung immer sichtbar — der lokale State wird ignoriert,
      // statt ihn zu resetten (sonst verliert der Kunde seine Wahl,
      // falls das Studio den Toggle spaeter wieder erlaubt).
      visible: labelToggleAllowed ? labelVisible : true,
    }),
    [labelMode, files.length, labelToggleAllowed, labelVisible]
  );

  return (
    <LabelContext.Provider value={labelCtx}>
      {/* Hero — kann personalisiert sein (Hero-Bild, Logo, Welcome-
          Markdown, Overlay-Farbe). Wenn keine Customization gesetzt
          ist, sieht's aus wie der bisherige minimale Hero. */}
      <GalleryHero meta={meta}>
        <div className="text-ui-xs opacity-50 mt-6 flex items-center gap-3 flex-wrap uppercase tracking-[0.12em]">
          <span>
            {stats.total}{" "}
            {t(stats.total === 1 ? "gallery.filesSg" : "gallery.filesPl")}
          </span>
          {/* "Liked"-Counter — zeigt entweder nur den Stand oder, wenn der
              Photograph ein Auswahllimit gesetzt hat, "X von Y". Bei
              erreichtem Limit hebt sich das Element farblich ab, damit
              der Kunde sofort sieht: ich kann gerade nichts mehr dazu
              tun ohne erst was abzuwählen. */}
          {meta.mode === "collaboration" &&
            (stats.liked > 0 || meta.selectionLimit !== null) && (
              <>
                <span className="opacity-30">·</span>
                <span
                  className={
                    meta.selectionLimit !== null &&
                    stats.liked >= meta.selectionLimit
                      ? "text-brand-accent"
                      : ""
                  }
                >
                  {meta.selectionLimit !== null ? (
                    <>
                      {t("gallery.likedOutOf", {
                        liked: stats.liked,
                        limit: meta.selectionLimit,
                      })}
                    </>
                  ) : (
                    <>
                      {stats.liked} {t("gallery.liked")}
                    </>
                  )}
                </span>
              </>
            )}
          {finalizedAt && (
            <>
              <span className="opacity-30">·</span>
              <span className="text-semantic-success">
                {t("gallery.finalized")}
              </span>
            </>
          )}
          {/* Read-only-Hinweis: Galerie wäre eigentlich Collaboration-Mode,
              aber dieser Visitor hat keinen Access-Token mit Auswahl-Recht.
              Ohne diesen Hinweis würde der Kunde glauben, das UI sei kaputt:
              Klick aufs Herz, kurz Like-Icon, Reload, weg. */}
          {meta.mode === "collaboration" && !canSelect && (
            <>
              <span className="opacity-30">·</span>
              <span className="text-ink-tertiary normal-case tracking-normal">
                {t("gallery.viewOnlyHint")}
              </span>
            </>
          )}
        </div>
      </GalleryHero>

      {/* Sticky-Header — Toolbar UND Sections-Navi liegen in EINEM
          sticky Container. Wichtig, nicht kosmetisch: waren beide für
          sich `sticky top-0`, öffneten sie zwei gleichrangige
          Stacking-Contexts. Das Download-Dropdown (z-30) konnte seinen
          eigenen Container dann nicht verlassen und landete hinter der
          Kapitel-Leiste — der Kunde sah ein leeres Menü. Zusätzlich
          klebten beide Leisten beim Scrollen auf top-0 und lagen
          übereinander. Ein gemeinsamer Container löst beides: die
          Leisten stapeln vertikal, und das Dropdown liegt über allem
          was danach kommt. */}
      <div className="sticky top-0 z-30" ref={stickyHeaderRef}>
      {/* `relative z-[2]` ist Pflicht, nicht Deko: `backdrop-blur`
          erzeugt selbst einen Stacking-Context. Ohne eigene Position +
          z-index bliebe dieser Streifen ein *unpositionierter* Kontext
          — das Download-Dropdown (z-30) käme aus ihm nicht heraus, und
          die ebenfalls blur-tragende Kapitel-Leiste würde als späteres
          Geschwister darüber gemalt. Genau der Bug. Die Navi bekommt
          z-[1], damit die Reihenfolge explizit und nicht zufällig ist. */}
      <div
        className="relative z-[2] backdrop-blur-md"
        style={{
          backgroundColor: "var(--brand-toolbar-bg)",
          borderTop: "1px solid var(--brand-border)",
          borderBottom: "1px solid var(--brand-border)",
        }}
      >
        <div className="max-w-7xl mx-auto px-4 sm:px-6 md:px-12 py-3 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex gap-1.5 flex-wrap items-center">
            {/* Ansichts-Sortierung (kundenseitig, ephemer) — bei den
                Filtern, weil beides "Ansicht steuern" ist. Ändert NIE den
                gespeicherten sortIndex; "Galerie-Reihenfolge" = die
                manuelle Anordnung des Studios. Nur ab >1 Datei sinnvoll. */}
            {files.length > 1 && (
              <select
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                style={{
                  borderColor: "var(--brand-border)",
                  color: "var(--brand-fg)",
                  backgroundColor: "var(--brand-surface)",
                }}
                className="text-ui-sm h-8 rounded border px-2 cursor-pointer transition-colors duration-motion"
                title={t("gallery.sortLabel")}
                aria-label={t("gallery.sortLabel")}
              >
                <option value="gallery">{t("gallery.sortGallery")}</option>
                {/* Nach Name sortieren nur, wenn der Kunde die Dateinamen
                    auch sehen darf — sonst liefert die API sie gar nicht
                    mit und die Option wuerde ins Leere sortieren. */}
                {labelMode === "filename" && (
                  <option value="name">{t("gallery.sortName")}</option>
                )}
                <option value="taken">{t("gallery.sortTaken")}</option>
              </select>
            )}
            {interactive && stats.total > 0 ? (
              <>
                <FilterChip
                  active={filter === "all"}
                  onClick={() => setFilter("all")}
                  label={t("gallery.filterAll", { count: stats.total })}
                />
                <FilterChip
                  active={filter === "liked"}
                  onClick={() => setFilter("liked")}
                  icon={<CheckIcon className="w-3.5 h-3.5" strokeWidth={2.5} />}
                  label={String(stats.liked)}
                  title={t("gallery.filterSelected")}
                />
                <FilterChip
                  active={filter === "green"}
                  onClick={() => setFilter("green")}
                  label={`${stats.green}`}
                  dot="bg-green-500"
                />
                <FilterChip
                  active={filter === "yellow"}
                  onClick={() => setFilter("yellow")}
                  label={`${stats.yellow}`}
                  dot="bg-yellow-500"
                />
                <FilterChip
                  active={filter === "red"}
                  onClick={() => setFilter("red")}
                  label={`${stats.red}`}
                  dot="bg-red-500"
                />
              </>
            ) : (
              <span className="text-ui-xs opacity-50 uppercase tracking-[0.12em] self-center">
                {meta.mode === "presentation"
                  ? t("gallery.modePresentation")
                  : ""}
              </span>
            )}
          </div>

          <div className="flex flex-wrap gap-1.5">
            {stats.total > 0 && (
              <button
                onClick={() => setSlideshowIdx(0)}
                className="text-ui-sm px-3 h-8 rounded inline-flex items-center gap-1.5 bg-brand-accent text-brand-accent-contrast font-medium hover:opacity-90 transition-opacity duration-motion"
                title={t("gallery.slideshowStartTitle")}
              >
                <PlayMiniIcon />
                <span>{t("gallery.slideshowStart")}</span>
              </button>
            )}
            {/* Print-Shop-Eintrag — dezenter ghost-Style, sitzt zwischen
                den primaeren Aktionen ohne wie Werbung zu wirken. Wird
                nur gerendert wenn fuer diese Galerie verfuegbar. */}
            {printShopAvailable && stats.total > 0 && (
              <a
                href={`/g/${slug}/print-shop`}
                className="text-ui-sm px-3 h-8 rounded inline-flex items-center gap-1.5 font-medium hover:opacity-90 transition-opacity duration-motion border"
                style={{
                  borderColor: "var(--brand-border)",
                  color: "var(--brand-fg)",
                }}
                title={t("gallery.orderPrintsTitle")}
              >
                <PrintIcon />
                <span>{t("gallery.orderPrints")}</span>
              </a>
            )}
            {/* Pick-Modus-Toggle — nur sichtbar wenn Downloads aktiviert
                und es überhaupt Files gibt. Im pickMode zeigen Tiles
                Checkboxes; Klick aufs Tile = picken statt Lightbox. */}
            {pickingAllowed && stats.total > 0 && (
              <button
                onClick={() => setPickMode((m) => !m)}
                style={{
                  borderColor: "var(--brand-border)",
                  color: "var(--brand-fg)",
                  backgroundColor: pickMode
                    ? "var(--brand-surface-hover)"
                    : "var(--brand-surface)",
                }}
                className="text-ui-sm px-3 h-8 rounded inline-flex items-center gap-1.5 border transition-colors duration-motion"
                title={t("gallery.pickModeHint")}
                aria-pressed={pickMode}
              >
                <svg
                  viewBox="0 0 16 16"
                  className="w-4 h-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="2" y="2" width="12" height="12" rx="2" />
                  {pickMode && <polyline points="4.5 8 7 10.5 11.5 5.5" />}
                </svg>
                <span>
                  {pickMode
                    ? t("gallery.pickModeExit")
                    : t("gallery.pickModeEnter")}
                </span>
                {pickCount > 0 && (
                  <span
                    style={{
                      backgroundColor: "rgb(var(--brand-accent))",
                      color: "rgb(var(--brand-accent-contrast))",
                    }}
                    className="ml-1 px-1.5 rounded-full text-[10px] font-medium font-mono"
                  >
                    {picks.size}
                  </span>
                )}
              </button>
            )}
            {/* Auswahl: Modus starten / abgeben / ändern (gesperrt). */}
            {interactive && stats.total > 0 && (
              selectionLocked ? (
                reopenAllowed ? (
                  <button
                    onClick={async () => {
                      setReopening(true);
                      try {
                        await onReopen();
                        setSelectMode(true);
                      } catch (err) {
                        console.error(err);
                      } finally {
                        setReopening(false);
                      }
                    }}
                    disabled={reopening}
                    style={{
                      borderColor: "var(--brand-border)",
                      color: "var(--brand-fg)",
                      backgroundColor: "var(--brand-surface)",
                    }}
                    className="text-ui-sm px-3 h-8 rounded inline-flex items-center gap-1.5 border disabled:opacity-50 transition-colors duration-motion"
                    title={t("gallery.selectReopenTitle")}
                  >
                    <LockIcon open />
                    <span>{t("gallery.selectReopen")}</span>
                  </button>
                ) : (
                  <span
                    className="text-ui-sm px-3 h-8 rounded inline-flex items-center gap-1.5 border opacity-70 cursor-not-allowed"
                    style={{ borderColor: "var(--brand-border)", color: "var(--brand-fg)" }}
                    title={t("gallery.selectLockedTitle")}
                  >
                    <LockIcon />
                    <span>{t("gallery.selectLocked")}</span>
                  </span>
                )
              ) : selectMode ? (
                <>
                  <button
                    onClick={() => setSelectMode(false)}
                    style={{
                      borderColor: "var(--brand-border)",
                      color: "var(--brand-fg)",
                      backgroundColor: "var(--brand-surface-hover)",
                    }}
                    className="text-ui-sm px-3 h-8 rounded inline-flex items-center gap-1.5 border transition-colors duration-motion"
                    aria-pressed
                  >
                    <CheckIcon className="w-4 h-4" />
                    <span>{t("gallery.selectModeExit")}</span>
                  </button>
                  <button
                    onClick={() => {
                      setFinalizeError(null);
                      setFinalizeOpen(true);
                    }}
                    disabled={stats.liked === 0}
                    className="text-ui-sm px-3 h-8 rounded inline-flex items-center gap-1.5 bg-brand-accent text-brand-accent-contrast font-medium hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity duration-motion"
                  >
                    {t("gallery.finalizeCount", { n: stats.liked })}
                  </button>
                </>
              ) : (
                <>
                  <button
                    onClick={() => setSelectMode(true)}
                    style={{
                      borderColor: "rgb(var(--brand-accent))",
                      color: "var(--brand-fg)",
                      backgroundColor: "var(--brand-surface)",
                    }}
                    className="text-ui-sm px-3 h-8 rounded inline-flex items-center gap-1.5 border transition-colors duration-motion"
                    title={t("gallery.selectModeEnterTitle")}
                  >
                    <CheckIcon className="w-4 h-4" />
                    <span>{t("gallery.selectModeEnter")}</span>
                  </button>
                  {stats.liked > 0 && (
                    <button
                      onClick={() => {
                        setFinalizeError(null);
                        setFinalizeOpen(true);
                      }}
                      className="text-ui-sm px-3 h-8 rounded inline-flex items-center bg-brand-accent text-brand-accent-contrast font-medium hover:opacity-90 transition-opacity duration-motion"
                    >
                      {t("gallery.finalizeCount", { n: stats.liked })}
                    </button>
                  )}
                </>
              )
            )}
            {meta.downloadEnabled && stats.total > 0 && (
              <DownloadMenu label={t("gallery.downloadMenu")}>
                {meta.downloadOriginalsEnabled && (
                  <ZipDownloadButton
                    slug={slug}
                    kind="all"
                    variant="original"
                    emphasis="primary"
                  />
                )}
                {offersWeb(meta) && (
                  <ZipDownloadButton
                    slug={slug}
                    kind="all"
                    variant="web"
                    emphasis={meta.downloadOriginalsEnabled ? "ghost" : "primary"}
                  />
                )}
                {interactive && stats.liked > 0 && (
                  <>
                    {meta.downloadOriginalsEnabled && (
                      <ZipDownloadButton
                        slug={slug}
                        kind="selection"
                        variant="original"
                        count={stats.liked}
                        emphasis="primary"
                      />
                    )}
                    {offersWeb(meta) && (
                      <ZipDownloadButton
                        slug={slug}
                        kind="selection"
                        variant="web"
                        count={stats.liked}
                        emphasis={
                          meta.downloadOriginalsEnabled ? "ghost" : "primary"
                        }
                      />
                    )}
                  </>
                )}
              </DownloadMenu>
            )}
            {/* Bezeichnung ein-/ausblenden. Nur wenn das Studio ueberhaupt
                eine Bezeichnung zeigt UND das Umschalten erlaubt hat.
                Bewusst ein Icon und nicht der ausgeschriebene Text: als
                Textbutton stand er in einer Praesentations-Galerie (keine
                Sortierung, keine Filter-Chips) als einziges Element links
                und las sich wie die Hauptaktion der Seite — und belegte
                auf dem Handy eine eigene Zeile. Hier rechts sitzt er bei
                den anderen kleinen Utility-Controls. */}
            {labelToggleAllowed && (
              <button
                type="button"
                onClick={toggleLabels}
                aria-pressed={labelVisible}
                aria-label={
                  labelVisible
                    ? t("gallery.labelsHide")
                    : t("gallery.labelsShow")
                }
                title={
                  labelVisible
                    ? t("gallery.labelsHide")
                    : t("gallery.labelsShow")
                }
                style={{ color: "var(--brand-fg)" }}
                className={`h-8 w-8 rounded inline-flex items-center justify-center cursor-pointer transition-opacity duration-motion hover:opacity-100 ${
                  labelVisible ? "opacity-80" : "opacity-45"
                }`}
              >
                {labelVisible ? <LabelOnIcon /> : <LabelOffIcon />}
              </button>
            )}
            {/* Teilen-Button steht ganz rechts in der Toolbar — Kunden
                können die Galerie per Web-Share-API teilen (mobil
                meistens nativ, sonst Clipboard-Fallback). Die OG-Tags
                im Page-Layout sorgen für die schöne Vorschau im
                Empfänger-Client. */}
            <ShareButton title={meta.title} />
          </div>
        </div>
      </div>

      {/* Sections-Navi — nur wenn die Galerie Sections hat UND der
          User nicht gefiltert hat (Section-Anker mit aktivem
          Like/Color-Filter wäre verwirrend). Wir zählen die Sections
          mit Files; eine leere Section wird nicht in die Navi
          aufgenommen. Plus optional ein "Übersicht"-Anker für den
          Default-Bucket wenn der existiert. Das Sticky-Verhalten
          kommt vom umgebenden Header-Container, nicht von der Navi
          selbst. */}
      {meta.sections.length > 0 && filter === "all" && (
        <SectionsNav
          sections={meta.sections}
          files={filtered}
          hasDefaultBucket={filtered.some((f) => f.sectionId === null)}
          stickyHeaderRef={stickyHeaderRef}
        />
      )}
      </div>

      {/* Customer-Tag-Filter — sichtbar wenn Galerie customerTagFilter-
          Enabled aktiv hat und mind. ein File getaggt ist. Self-hiding
          wenn keine Tags. */}
      {meta.customerTagFilterEnabled && (
        <CustomerTagFilter
          slug={slug}
          files={files}
          selected={tagFilter}
          onChange={setTagFilter}
          filteredCount={filtered.length}
          downloadEnabled={meta.downloadEnabled}
          // Originals unless the gallery offers the web version only.
          variant={meta.downloadOriginalsEnabled ? "original" : "web"}
        />
      )}

      {/* Grid — extra Bottom-Padding wenn die sticky Picked-Bar
          aktiv ist, sonst überdeckt sie die letzten Tiles. */}
      <section
        className={`px-4 sm:px-6 md:px-12 pt-6 max-w-7xl mx-auto ${
          pickCount > 0 ? "pb-32" : "pb-16"
        }`}
      >
        {filtered.length === 0 ? (
          <div className="text-center py-32 opacity-50 text-ui">
            {filter === "all"
              ? t("gallery.noFiles")
              : t("gallery.noFilesForFilter")}
          </div>
        ) : meta.sections.length === 0 || filter !== "all" ? (
          /* Klassisches Hauptraster: keine Sections angelegt ODER
             aktiver Filter (in dem Fall ignorieren wir Sections,
             damit der Filter sinnvoll bleibt). */
          <FilesGrid
            files={orderedFiles}
            mode={meta.gridLayout}
            mySelections={mySelections}
            commentedIds={commentedIds}
            onOpen={(f) =>
              setLightboxIdx(orderedFiles.findIndex((ff) => ff.id === f.id))
            }
          pickMode={pickingAllowed && pickMode}
                        pickedIds={picks.picked}
                        onTogglePick={togglePicked}
                        selectable={interactive}
                        selectEditing={selectEditing}
                        onToggleSelect={toggleSelected}
                      />
        ) : (
          /* Sections-Modus: Default-Bucket zuerst, dann pro Section
             ein Trennband mit Cover und Titel, dann die Section-Files.
             Files behalten ihre globale Reihenfolge innerhalb des
             Buckets. */
          <div className="space-y-12">
            {(() => {
              const defaultFiles = sortPublicFiles(
                filtered.filter((f) => f.sectionId === null),
                sortMode
              );
              const filesBySection = new Map<string, typeof filtered>();
              for (const f of filtered) {
                if (f.sectionId) {
                  const arr = filesBySection.get(f.sectionId) ?? [];
                  arr.push(f);
                  filesBySection.set(f.sectionId, arr);
                }
              }
              return (
                <>
                  {defaultFiles.length > 0 && (
                    <div id="section-default">
                      <FilesGrid
                        files={defaultFiles}
                        mode={meta.gridLayout}
                        mySelections={mySelections}
                        commentedIds={commentedIds}
                        onOpen={(f) =>
                          setLightboxIdx(
                            orderedFiles.findIndex((ff) => ff.id === f.id)
                          )
                        }
                      pickMode={pickingAllowed && pickMode}
                        pickedIds={picks.picked}
                        onTogglePick={togglePicked}
                        selectable={interactive}
                        selectEditing={selectEditing}
                        onToggleSelect={toggleSelected}
                      />
                    </div>
                  )}
                  {meta.sections.map((section) => {
                    const sectionFiles = sortPublicFiles(
                      filesBySection.get(section.id) ?? [],
                      sortMode
                    );
                    if (sectionFiles.length === 0) return null;
                    return (
                      <div key={section.id} id={`section-${section.id}`}>
                        <SectionDivider section={section} />
                        <FilesGrid
                          files={sectionFiles}
                          mode={meta.gridLayout}
                          mySelections={mySelections}
                          commentedIds={commentedIds}
                          onOpen={(f) =>
                            setLightboxIdx(
                              orderedFiles.findIndex((ff) => ff.id === f.id)
                            )
                          }
                        pickMode={pickingAllowed && pickMode}
                        pickedIds={picks.picked}
                        onTogglePick={togglePicked}
                        selectable={interactive}
                        selectEditing={selectEditing}
                        onToggleSelect={toggleSelected}
                      />
                      </div>
                    );
                  })}
                </>
              );
            })()}
          </div>
        )}
      </section>

      {/* Lightbox — bekommt die identisch sortierte Liste wie das
          Galerie-Grid, damit "Weiter"/"Zurück" der erwarteten
          Reihenfolge folgt (vorher: globale files-Liste, was bei
          Sections oder Filter zu Sprüngen führte). */}
      {lightboxIdx !== null && (
        <Lightbox
          files={orderedFiles}
          index={lightboxIdx}
          slug={slug}
          meta={meta}
          interactive={interactive}
          selectEditing={selectEditing}
          canComment={canComment}
          mySelections={mySelections}
          onClose={() => setLightboxIdx(null)}
          onNavigate={(i) => setLightboxIdx(i)}
          onSelectionChange={onSelectionChange}
          onFeedbackSaved={markCommented}
        />
      )}

      {/* Slideshow — Fullscreen-Auto-Play. Bewusst NICHT an die Lightbox-
          Selektion gebunden — die Slideshow zeigt immer die volle Galerie
          in DOM-Reihenfolge, nicht den aktuellen Filter. Ein gefiltertes
          Slideshow-Behaviour wäre nett-to-have, würde aber den UX-Mental-
          Model unklarer machen ("warum sehe ich nur 3 Bilder?"). */}
      {slideshowIdx !== null && (
        <Slideshow
          files={files}
          startIndex={slideshowIdx}
          transition={meta.slideshowTransition}
          audioUrl={meta.slideshowAudioUrl}
          onClose={() => setSlideshowIdx(null)}
        />
      )}

      {/* Picked-Bottom-Bar — sticky am unteren Rand sobald >=1 Pick.
          Bietet Download als Original / Web + Auswahl-Leeren. Auch
          sichtbar ohne aktiven pickMode, damit der Customer seine
          aufgebaute Auswahl nicht verliert wenn er den pickMode
          ausgeschaltet hat ("ich hab 5 Bilder gepickt, will jetzt
          aber wieder browsen — die 5 sollen aber bleiben"). */}
      {/* Hinweis, wenn eine Auswahl im Raster am Limit scheitert. */}
      {gridLimitMessage && lightboxIdx === null && (
        <div
          role="status"
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 max-w-[90vw] px-4 py-2.5 rounded-lg bg-black/85 text-white text-ui-sm shadow-lg backdrop-blur"
        >
          {gridLimitMessage}
        </div>
      )}

      {/* Auswahlmodus-Leiste: sagt, dass man gerade auswählt, wie viele
          es sind und wie man abgibt. Ausgeblendet, solange die
          Download-Merkliste ihre eigene Leiste zeigt. */}
      {selectEditing && lightboxIdx === null && !gridLimitMessage && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 max-w-[94vw] flex items-center gap-3 pl-4 pr-2 py-2 rounded-full bg-black/85 text-white text-ui-sm shadow-lg backdrop-blur">
          <span className="font-medium whitespace-nowrap">
            {meta.selectionLimit !== null
              ? t("gallery.likedOutOf", { liked: stats.liked, limit: meta.selectionLimit })
              : `${stats.liked} ${t("gallery.liked")}`}
          </span>
          <span className="hidden sm:inline text-white/60 truncate">
            {t("gallery.selectModeHint")}
          </span>
          <button
            onClick={() => {
              setFinalizeError(null);
              setFinalizeOpen(true);
            }}
            disabled={stats.liked === 0}
            className="shrink-0 h-8 px-3 rounded-full bg-brand-accent text-brand-accent-contrast font-medium text-ui-xs disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {t("gallery.finalizeShort")}
          </button>
        </div>
      )}

      {/* Bestätigung vor der Abgabe. Bei „endgültig" deutlich, dass es
          danach keine Änderung mehr gibt — damit sich später niemand
          über die falschen Bilder wundert. */}
      {finalizeOpen && (
        <Modal
          onClose={() => !finalizing && setFinalizeOpen(false)}
          labelledBy="finalize-title"
        >
          <h2 id="finalize-title" className="text-ui-lg font-medium text-ink-primary mb-3">
            {reopenAllowed ? t("gallery.finalizeConfirmTitle") : t("gallery.finalizeConfirmTitleFinal")}
          </h2>
          <p className="text-ui-sm text-ink-secondary mb-2">
            {t(stats.liked === 1 ? "gallery.finalizeConfirmCount1" : "gallery.finalizeConfirmCountN", { n: stats.liked })}
          </p>
          <p
            className={`text-ui-sm ${reopenAllowed ? "text-ink-secondary" : "text-ink-primary font-medium"}`}
          >
            {reopenAllowed ? t("gallery.finalizeConfirmReopen") : t("gallery.finalizeConfirmFinal")}
          </p>
          {finalizeError && (
            <p role="alert" className="mt-3 text-ui-sm text-semantic-danger">
              {finalizeError}
            </p>
          )}
          <DialogActions>
            <button
              type="button"
              onClick={() => {
                // „Noch einmal prüfen": Dialog zu, nur die Auswahl zeigen.
                setFinalizeOpen(false);
                setFilter("liked");
              }}
              disabled={finalizing}
              className="h-9 px-4 rounded text-ui-sm text-ink-secondary hover:bg-surface-overlay transition-colors duration-motion"
            >
              {t("gallery.finalizeConfirmReview")}
            </button>
            <button
              type="button"
              onClick={async () => {
                setFinalizing(true);
                setFinalizeError(null);
                try {
                  await onFinalize();
                  setFinalizeOpen(false);
                  setSelectMode(false);
                } catch (err) {
                  console.error(err);
                  setFinalizeError(t("gallery.finalizeError"));
                } finally {
                  setFinalizing(false);
                }
              }}
              disabled={finalizing}
              className="h-9 px-4 rounded text-ui-sm font-medium bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50 transition-colors duration-motion"
            >
              {finalizing
                ? t("gallery.finalizing")
                : reopenAllowed
                ? t("gallery.finalizeConfirmSubmit")
                : t("gallery.finalizeConfirmSubmitFinal")}
            </button>
          </DialogActions>
        </Modal>
      )}

      {/* Leiste der Download-Merkliste. Erscheint schon beim Einschalten
          und sagt dann, was die Liste ist: nur für den Download, sie
          bleibt im Browser und geht nicht ans Studio (#93). */}
      {(pickCount > 0 || (pickingAllowed && pickMode)) && (
        <div
          className="fixed bottom-0 left-0 right-0 z-30 backdrop-blur-md"
          style={{
            backgroundColor: "var(--brand-toolbar-bg)",
            borderTop: "1px solid var(--brand-border)",
          }}
        >
          <div className="max-w-7xl mx-auto px-4 sm:px-6 md:px-12 py-3 flex items-center justify-between gap-3 flex-wrap">
            <div
              className="text-ui-sm flex items-center gap-3"
              style={{ color: "var(--brand-fg)" }}
            >
              {pickCount === 0 ? (
                <span style={{ color: "var(--brand-fg-muted)" }}>
                  {t("gallery.pickModeHint")}
                </span>
              ) : (
                <>
              <span
                style={{
                  backgroundColor: "rgb(var(--brand-accent))",
                  color: "rgb(var(--brand-accent-contrast))",
                }}
                className="px-2 py-0.5 rounded-full font-medium font-mono text-ui-xs"
              >
                {picks.size}
              </span>
              <span>{t("gallery.pickedCount", { count: picks.size })}</span>
              <button
                onClick={() => picks.clear()}
                style={{ color: "var(--brand-fg-muted)" }}
                className="text-ui-xs underline opacity-80 hover:opacity-100"
              >
                {t("gallery.pickedClear")}
              </button>
                </>
              )}
            </div>
            {pickCount > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {meta.downloadOriginalsEnabled && (
                <ZipDownloadButton
                  slug={slug}
                  kind="picked"
                  variant="original"
                  count={picks.size}
                  fileIds={picks.asArray()}
                  emphasis="primary"
                />
              )}
              {offersWeb(meta) && (
                <ZipDownloadButton
                  slug={slug}
                  kind="picked"
                  variant="web"
                  count={picks.size}
                  fileIds={picks.asArray()}
                  emphasis={
                    meta.downloadOriginalsEnabled ? "ghost" : "primary"
                  }
                />
              )}
            </div>
            )}
          </div>
        </div>
      )}
    </LabelContext.Provider>
  );
}

/** Auge — Bezeichnung ist sichtbar. */
function LabelOnIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="w-4 h-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1.8 12S5.4 5.3 12 5.3 22.2 12 22.2 12 18.6 18.7 12 18.7 1.8 12 1.8 12z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

/** Durchgestrichenes Auge — Bezeichnung ist ausgeblendet. */
function LabelOffIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="w-4 h-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.9 5.6A9.8 9.8 0 0 1 12 5.3c6.6 0 10.2 6.7 10.2 6.7a18.9 18.9 0 0 1-2.4 3.4M6.2 7.4A18.6 18.6 0 0 0 1.8 12S5.4 18.7 12 18.7a9.7 9.7 0 0 0 4-.8" />
      <path d="M10 10a3 3 0 0 0 4 4" />
      <path d="M3 3l18 18" />
    </svg>
  );
}

function PlayMiniIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden>
      <path d="M2.5 1.5v7l6-3.5-6-3.5z" />
    </svg>
  );
}

/** Sammelt die Download-Aktionen hinter einem einzigen "Herunterladen"-
 *  Button mit aufklappendem Menü. Hält die Toolbar schlank, weil sonst
 *  bis zu vier ZIP-Buttons nebeneinander stehen (Alle/Auswahl ×
 *  Original/Web). Die eigentlichen Buttons werden als children
 *  durchgereicht — die Download-Logik bleibt in ZipDownloadButton.
 *  Schließt bei Klick außerhalb, bei Escape und nach Klick auf einen
 *  Eintrag (Klick blubbert hoch auf den Panel-Handler). */
/**
 * Mindestbreite des Menues in Pixeln — muss zu min-w-[15rem] in der Klasse
 * unten passen. Wird zum Messen gebraucht, bevor das Menue sichtbar ist:
 * ein verstecktes Element hat keine brauchbare Breite.
 */
const MENU_MIN_WIDTH = 240; // 15rem bei 16px Basis

function DownloadMenu({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // true = Menue klappt nach rechts auf (linke Kanten buendig).
  const [alignLeft, setAlignLeft] = useState(true);
  // In Pixeln, aus der Messung — bewusst keine vw-Einheit, siehe unten.
  const [maxWidth, setMaxWidth] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  /**
   * Ausrichtung aus der tatsaechlichen Position des Knopfes bestimmen.
   *
   * Der Knopf steht in einer umbrechenden Leiste: je nachdem wie viele
   * Aktionen sichtbar sind (Auswahl-Modus, Print-Shop, Tags …), rutscht er in
   * die zweite Zeile und damit an den linken Rand — oder eben nicht. Ein
   * Breakpoint wie sm: trifft deshalb mal zu und mal nicht.
   *
   * Neu gemessen wird auch bei resize und orientationchange. Ohne das blieb
   * die beim Oeffnen ermittelte Ausrichtung stehen: wer das Menue im
   * Hochformat oeffnete und dann drehte, bekam sie fuer das alte Layout.
   *
   * maxWidth kommt aus derselben Messung statt aus max-w-[calc(100vw-…)].
   * vw-Einheiten schliessen die Scrollleiste ein: ragt das Menue rechts
   * hinaus, waechst die Seite, 100vw aendert sich, das Menue aendert seine
   * Breite — und beim Drehen, wenn iOS die Breite ohnehin laufend neu
   * berechnet, schaukelt sich das zu sichtbarem Flackern auf.
   */
  useEffect(() => {
    if (!open) return;

    const measure = () => {
      const el = ref.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      // documentElement.clientWidth statt innerWidth: ohne Scrollleiste,
      // also genau die Breite, die zum Zeichnen zur Verfuegung steht.
      const viewport = document.documentElement.clientWidth;
      const menuWidth = Math.max(MENU_MIN_WIDTH, rect.width);
      const margin = 8;
      const fitsRightwards = rect.left + menuWidth + margin <= viewport;
      const fitsLeftwards = rect.right - menuWidth >= margin;
      // Passt es in keine Richtung — schmaler Schirm, Knopf in der Mitte —
      // gewinnt linksbuendig: dann laeuft der Text rechts aus, statt am
      // Zeilenanfang abgeschnitten zu werden.
      const nextAlignLeft = fitsRightwards || !fitsLeftwards;
      const nextMaxWidth = Math.max(
        MENU_MIN_WIDTH,
        Math.round(viewport - 2 * margin)
      );

      // Nur setzen, wenn sich etwas aendert. Sonst rendert jedes resize-Event
      // neu, und waehrend der Drehanimation feuert das fortlaufend.
      setAlignLeft((prev) => (prev === nextAlignLeft ? prev : nextAlignLeft));
      setMaxWidth((prev) => (prev === nextMaxWidth ? prev : nextMaxWidth));
    };

    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("orientationchange", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("orientationchange", measure);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        style={{
          borderColor: "var(--brand-border)",
          color: "var(--brand-fg)",
          backgroundColor: open
            ? "var(--brand-surface-hover)"
            : "var(--brand-surface)",
        }}
        className="text-ui-sm px-3 h-8 rounded inline-flex items-center gap-1.5 border transition-colors duration-motion"
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 14 14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M7 1.5v8" />
          <path d="M3.5 6 7 9.5 10.5 6" />
          <path d="M2 12h10" />
        </svg>
        <span>{label}</span>
        <svg
          width="9"
          height="9"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          aria-hidden
          style={{
            transform: open ? "rotate(180deg)" : "none",
            transition: "transform 0.15s",
          }}
        >
          <path d="M2.5 4 5 6.5 7.5 4" />
        </svg>
      </button>
      {/* Immer gerendert, Sichtbarkeit per CSS: die ZipDownloadButtons
          tragen State (laufender Build, Polling, fertiger Download-Link).
          Ein Unmount beim Schließen — oder das frühere Auto-Close per
          onClick auf dem Panel — hat diesen State verworfen: der Klick
          stieß den Build zwar an, aber Spinner und Download-Link waren
          nie zu sehen ("es tut sich nichts"). */}
      <div
        role="menu"
        style={{
          borderColor: "var(--brand-border)",
          backgroundColor: "var(--brand-surface-solid)",
          ...(maxWidth !== null ? { maxWidth } : {}),
        }}
        // Auf schmalen Bildschirmen linksbuendig zum Knopf, ab sm rechts-
        // buendig wie bisher. Der Knopf steht am linken Rand der Leiste; mit
        // right-0 waechst ein 15rem breites Menue nach links aus dem Bild.
        // Sprachunabhaengig, faellt aber je nach Beschriftung unterschiedlich
        // stark auf — "Lataa" ist kuerzer als "Download", der Knopf endet
        // weiter links, das Menue ragt entsprechend weiter hinaus.
        //
        // max-w-[calc(100vw-2rem)] deckelt zusaetzlich: auch linksbuendig
        // wuerde ein breites Menue sonst rechts hinauslaufen, wenn der Knopf
        // nicht ganz am Rand sitzt.
        className={`absolute mt-1 z-30 min-w-[15rem] rounded-md border p-1.5 shadow-xl flex-col gap-1.5 ${
          alignLeft ? "left-0" : "right-0"
        } ${open ? "flex" : "hidden"}`}
      >
        {children}
      </div>
    </div>
  );
}


/** Bilderrahmen-Icon fuer den Print-Shop-Button. Schlichter Outline-
 *  Look der zur dezenten Toolbar-Aesthetik passt — keine Fuelle, kein
 *  Symbol-Drama. */
function PrintIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden>
      <rect x="1.5" y="1.5" width="9" height="9" rx="0.5" />
      <path d="M1.5 8 L4 5.5 L6 7 L8.5 4 L10.5 6" />
      <circle cx="7.5" cy="3.5" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  );
}

// -----------------------------------------------------------------------------
// Tile — IntersectionObserver für Reveal-Animation
// -----------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Sub-Komponenten: FilesGrid + SectionsNav + SectionDivider
// ---------------------------------------------------------------------------

/** Rendert eine Liste von Files im gewählten Grid-Layout. War früher
 *  inline in GalleryView; extrahiert weil Sections-Modus dieselbe
 *  Rendering-Logik mehrfach braucht (Default-Bucket + ein Aufruf pro
 *  Section).
 *
 *  Wichtig zur Lightbox-Navigation: der `onOpen`-Callback bekommt die
 *  File übergeben und der Caller mappt zurück auf den Index in der
 *  GLOBALEN files-Liste — so kann die Lightbox section-übergreifend
 *  navigieren ohne dass sie überhaupt von Sections wissen muss. */
function FilesGrid({
  files,
  mode,
  mySelections,
  commentedIds,
  onOpen,
  pickMode,
  pickedIds,
  onTogglePick,
  selectable,
  selectEditing,
  onToggleSelect,
}: {
  files: PublicFile[];
  mode: "justified" | "equal";
  mySelections: Record<string, MySelection>;
  commentedIds: Set<string>;
  onOpen: (f: PublicFile) => void;
  pickMode: boolean;
  pickedIds: Set<string>;
  onTogglePick: (fileId: string, shift: boolean) => void;
  /** Kollaborations-Galerie mit Auswahlrecht: ausgewählte Bilder zeigen
   *  ihren (roten) Haken. */
  selectable: boolean;
  /** Auswahlmodus aktiv: auch leere Haken zeigen, Klick ändert. */
  selectEditing: boolean;
  onToggleSelect: (fileId: string, shift: boolean) => void;
}) {
  if (mode === "justified") {
    return (
      <div className="flex flex-wrap gap-2 sm:gap-3">
        {files.map((f, i) => (
          <GalleryTile
            key={f.id}
            file={f}
            index={i}
            sel={mySelections[f.id]}
            commented={commentedIds.has(f.id)}
            mode="justified"
            onOpen={() => onOpen(f)}
            pickMode={pickMode}
            isPicked={pickedIds.has(f.id)}
            onTogglePick={(shift) => onTogglePick(f.id, shift)}
            selectable={selectable}
            selectEditing={selectEditing}
            onToggleSelect={(shift) => onToggleSelect(f.id, shift)}
          />
        ))}
        <i className="grow-[10] block" aria-hidden="true" />
      </div>
    );
  }
  // Default: equal — gleichgroße quadratische Tiles in zeilenweise
  // Anordnung. Das war historisch der "masonry"-Modus seit Commit
  // 0b61a86 und ist jetzt der Standard. Echtes CSS-Columns-Masonry
  // ist entfernt weil es die Lese-Reihenfolge gegen die Lightbox-
  // Navigation zerriss (Spalten oben→unten statt Reihen links→rechts).
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
      {files.map((f, i) => (
        <GalleryTile
          key={f.id}
          file={f}
          index={i}
          sel={mySelections[f.id]}
          commented={commentedIds.has(f.id)}
          mode="equal"
          onOpen={() => onOpen(f)}
          pickMode={pickMode}
          isPicked={pickedIds.has(f.id)}
          onTogglePick={(shift) => onTogglePick(f.id, shift)}
          selectable={selectable}
          selectEditing={selectEditing}
          onToggleSelect={(shift) => onToggleSelect(f.id, shift)}
        />
      ))}
    </div>
  );
}

/** Bar mit Section-Titeln als Anker-Links. Versteckt sich wenn nur
 *  eine Section + kein Default-Bucket existieren (Navi wäre
 *  redundant). Klebt nicht selbst — sie sitzt im gemeinsamen
 *  Sticky-Header-Container der GalleryView. */
function SectionsNav({
  sections,
  files,
  hasDefaultBucket,
  stickyHeaderRef,
}: {
  sections: PublicSection[];
  files: PublicFile[];
  hasDefaultBucket: boolean;
  /** Der sticky Header — dessen echte Höhe ist das Scroll-Offset. */
  stickyHeaderRef: React.RefObject<HTMLDivElement | null>;
}) {
  const t = useT();
  // Nur Sections mit mindestens einem File im aktuellen filtered-Set
  // anzeigen — leere Sections in der Navi sind verwirrend.
  const usedSectionIds = new Set(
    files.map((f) => f.sectionId).filter((id): id is string => !!id)
  );
  const visible = sections.filter((s) => usedSectionIds.has(s.id));

  // Wenn nichts zu zeigen ist (alles im Default-Bucket oder gar
  // nichts), Navi unterdrücken.
  if (visible.length === 0) return null;

  // Smooth-Scroll-Handler. Statt nativer Anker-Sprünge nutzen wir
  // window.scrollTo mit smooth-Behavior. Das Offset ist die gemessene
  // Höhe des Sticky-Headers (Toolbar + diese Navi) — ein fester Wert
  // lag daneben, sobald die Toolbar auf schmalen Viewports umbricht,
  // und das Ziel verschwand unter den Leisten.
  const onJump = (id: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    const target = document.getElementById(id);
    if (!target) return;
    const offset = (stickyHeaderRef.current?.offsetHeight ?? 80) + 12;
    const top = target.getBoundingClientRect().top + window.scrollY - offset;
    window.scrollTo({ top, behavior: "smooth" });
  };

  return (
    <nav className="relative z-[1] backdrop-blur bg-[color:rgb(0_0_0/0.15)] border-b border-white/10">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 md:px-12 py-2 flex items-center gap-1 overflow-x-auto">
        {hasDefaultBucket && (
          <a
            href="#section-default"
            onClick={onJump("section-default")}
            className="text-ui-sm px-2.5 h-8 rounded inline-flex items-center hover:bg-white/10 whitespace-nowrap transition-colors duration-motion"
          >
            {t("gallery.sectionDefault")}
          </a>
        )}
        {visible.map((section) => (
          <a
            key={section.id}
            href={`#section-${section.id}`}
            onClick={onJump(`section-${section.id}`)}
            className="text-ui-sm px-2.5 h-8 rounded inline-flex items-center hover:bg-white/10 whitespace-nowrap transition-colors duration-motion"
          >
            {section.title}
          </a>
        ))}
      </div>
    </nav>
  );
}

/** Trennband im Grid: optional Cover-Bild als Banner, dann Titel und
 *  Description. */
function SectionDivider({ section }: { section: PublicSection }) {
  return (
    <div className="pt-4">
      {section.coverThumbUrl ? (
        /* Mit Cover: 25vh hoher Banner, Titel im unteren Drittel mit
           Gradient für Lesbarkeit. */
        <div className="relative h-[25vh] min-h-[160px] sm:min-h-[200px] rounded-lg overflow-hidden mb-6">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={section.coverThumbUrl}
            alt=""
            className="absolute inset-0 w-full h-full object-cover"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/20 to-transparent" />
          <div className="absolute bottom-0 left-0 right-0 p-4 sm:p-6 text-white">
            <h2 className="text-display-md sm:text-display-lg font-medium tracking-tight">
              {section.title}
            </h2>
            {section.description && (
              <p className="text-ui-md opacity-90 mt-1 max-w-2xl">
                {section.description}
              </p>
            )}
          </div>
        </div>
      ) : (
        /* Ohne Cover: dezenter Texttrenner. */
        <div className="border-t border-white/10 pt-6 mb-6">
          <h2 className="text-display-md font-medium tracking-tight">
            {section.title}
          </h2>
          {section.description && (
            <p className="text-ui-md opacity-70 mt-1 max-w-2xl">
              {section.description}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function GalleryTile({
  file,
  index,
  sel,
  mode,
  onOpen,
  pickMode,
  isPicked,
  onTogglePick,
  selectable = false,
  selectEditing = false,
  onToggleSelect,
  commented = false,
}: {
  file: PublicFile;
  index: number;
  sel: MySelection | undefined;
  mode: "justified" | "equal";
  onOpen: () => void;
  /** Wenn true: Klick aufs Tile = toggle pick statt Lightbox. */
  pickMode: boolean;
  isPicked: boolean;
  onTogglePick: (shift: boolean) => void;
  /** Auswahl-Haken immer sichtbar (Kollaborations-Galerie mit
   *  Auswahlrecht). Klick auf den Haken wählt aus, Klick aufs Bild
   *  öffnet die Einzelansicht. */
  selectable?: boolean;
  /** Auswahlmodus: leere Haken zeigen und Klicks annehmen. Außerhalb
   *  zeigen nur ausgewählte Bilder ihren Haken (als reiner Status). */
  selectEditing?: boolean;
  onToggleSelect?: (shift: boolean) => void;
  /** Wenn true: dezentes Sprechblasen-Icon (Visitor hat hier Feedback). */
  commented?: boolean;
}) {
  const { ref, revealed } = useReveal<HTMLDivElement>();
  const { text: labelText, alt: labelAlt } = useFileLabel(file);
  // Thumbnail-Selbstheilung: abgebrochene/transiente Loads (vor allem in
  // Brave durch das Zusammenspiel von content-visibility + lazy) führen
  // sonst zum stehenden Broken-Image-„?". Wir versuchen es bis zu 2x neu
  // (Remount über key, GLEICHE presigned-URL → Signatur bleibt gültig),
  // danach zeigen wir einen neutralen Platzhalter statt des Glyphs.
  const [imgFailed, setImgFailed] = useState(false);
  const [imgAttempt, setImgAttempt] = useState(0);
  const imgAttemptRef = useRef(0);
  // Ist die URL abgelaufen (Seite > 1 h offen, #95), hilft der Retry mit
  // derselben URL nicht — dann Galerie-Daten neu laden. Kommt eine neue
  // URL herein, startet die Selbstheilung von vorn.
  const refreshUrls = useRefreshUrls();
  const t = useT();
  const selected = selectable && !!sel?.liked;
  // Rahmen um die Kachel: gepickt (Merkliste) oder ausgewählt (Haken).
  const highlighted = (pickMode && isPicked) || selected;
  useEffect(() => {
    imgAttemptRef.current = 0;
    setImgFailed(false);
  }, [file.thumbUrl]);
  // Aspect-Ratio aus den File-Dimensionen, mit sicherem Fallback.
  // Nur fürs justified-Layout relevant — masonry und equal sind
  // quadratisch und nutzen aspect-square.
  const aspectRatio =
    file.width && file.height ? file.width / file.height : 1;

  // Reveal-Distanz wird per CSS-Var gesteuert (motion-Setting),
  // hier nur das Delay je nach Index. Cap bei 24, sonst gefühlt zu lang.
  const delay = `${Math.min(index, 24) * 30}ms`;

  // Wrapper-Styling pro Mode.
  let wrapperClass: string;
  let wrapperStyle: React.CSSProperties = {
    opacity: revealed ? 1 : 0,
    transform: revealed
      ? "translateY(0)"
      : "translateY(var(--motion-reveal-y, 8px))",
    transition:
      "opacity var(--motion-reveal, 280ms) var(--motion-ease) " +
      delay +
      ", transform var(--motion-reveal, 280ms) var(--motion-ease) " +
      delay,
  };

  if (mode === "justified") {
    // Justified: feste Reihen-Höhe (ca. 200-260px je nach Viewport),
    // Breite proportional zum Aspect-Ratio, flex-grow erlaubt das
    // Aufpumpen pro Reihe.
    wrapperClass = "relative overflow-hidden rounded";
    wrapperStyle = {
      ...wrapperStyle,
      height: "240px",
      // flex-basis = height * aspect = die "natürliche" Breite
      // für diese Höhe. flex-grow lässt CSS die Bilder pro Reihe
      // aufstrecken bis die Reihe voll ist.
      flexBasis: `${240 * aspectRatio}px`,
      flexGrow: aspectRatio,
    };
  } else {
    // Equal: quadratisch, object-cover macht den Rest.
    wrapperClass = "relative overflow-hidden rounded aspect-square";
  }

  return (
    <div
      ref={ref}
      className={wrapperClass}
      style={{
        ...wrapperStyle,
        // content-visibility: auto erlaubt dem Browser, Layout/Paint
        // für offscreen-Tiles komplett zu überspringen — der DOM-Knoten
        // bleibt, aber Style+Paint+Hit-Test laufen nur wenn das Tile
        // im (erweiterten) Viewport ist. Bei einer Galerie mit 1000
        // Bildern reduziert das die Style-/Layout-Kosten dramatisch
        // — wir testen mit 500-2000 Tiles und kommen auf flüssiges
        // Scrolling auf Mid-Range-Mobiles.
        //
        // contain-intrinsic-size gibt dem Browser eine Größen-
        // Schätzung für nicht-gerenderte Tiles, damit Scrollbar und
        // anchor-Navigation funktionieren. Bei equal-Mode sind alle
        // Tiles quadratisch und ca. 240px breit; justified hat
        // variable Breiten, aber 240px Höhe ist hardgecoded oben.
        // Der Wert ist eine Schätzung — Browser cached die echte
        // Größe nach dem ersten Render und nutzt sie ab dann.
        contentVisibility: "auto",
        // WICHTIG: führendes `auto` lässt den Browser die TATSÄCHLICHE
        // gerenderte Größe merken und beim Auslagern (offscreen) wieder
        // verwenden — sonst kollabiert das Tile auf den festen Schätzwert,
        // die Gesamthöhe ändert sich und die Seite springt beim Scrollen
        // von selbst. 240px ist nur der Startwert vor dem ersten Render.
        containIntrinsicSize: "auto 240px",
      }}
    >
      <button
        onClick={(e) => (pickMode ? onTogglePick(e.shiftKey) : onOpen())}
        // Shift-Klick soll keinen Text markieren.
        onMouseDown={(e) => {
          if (pickMode && e.shiftKey) e.preventDefault();
        }}
        className="block w-full h-full overflow-hidden rounded bg-white/5 relative group focus:outline-none"
        aria-pressed={pickMode ? isPicked : undefined}
      >
        {file.thumbUrl && !imgFailed ? (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            key={imgAttempt}
            src={file.thumbUrl}
            alt={labelAlt}
            loading="lazy"
            decoding="async"
            onError={() => {
              void refreshUrls(ERROR_MIN_AGE_MS);
              if (imgAttemptRef.current < 2) {
                imgAttemptRef.current += 1;
                const next = imgAttemptRef.current;
                window.setTimeout(() => setImgAttempt(next), 400 * next);
              } else {
                setImgFailed(true);
              }
            }}
            className="w-full h-full object-cover transition-transform duration-motion ease-out group-hover:scale-[1.02]"
            draggable={false}
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-ui-xs opacity-40">
            {file.thumbUrl ? "—" : file.kind}
          </div>
        )}

        {/* Video-Indikator */}
        {file.kind === "video" && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="w-12 h-12 bg-black/50 backdrop-blur-sm rounded-full flex items-center justify-center text-white text-lg drop-shadow">
              ▶
            </div>
          </div>
        )}

        {/* Format-Indikator für RAW + HEIC. Beide kommen aus
            Pro/Smartphone-Workflows, in beiden Fällen rendert Lumio dem
            Kunden eine Web-Variante (WebP) — das Original wäre auf
            Windows ohne Codec eh schwierig. Das Badge ist Information,
            nicht Warnung. */}
        {(file.kind === "raw" || file.kind === "heic") && (
          <div className="absolute bottom-2 right-2 text-ui-xs font-mono uppercase bg-black/60 backdrop-blur-sm text-white px-1.5 py-0.5 rounded-xs">
            {file.kind === "raw" ? "RAW" : "HEIC"}
          </div>
        )}

        {/* Selection-Indikatoren */}
        {sel?.color && (
          <div className="absolute top-2.5 left-2.5">
            <span
              className={`block w-3 h-3 rounded-full ring-2 ring-white/60 ${
                sel.color === "red"
                  ? "bg-red-500"
                  : sel.color === "yellow"
                  ? "bg-yellow-500"
                  : "bg-green-500"
              }`}
            />
          </div>
        )}

        {/* Feedback-Indikator — dezente Sprechblase, wenn der Visitor auf
            diesem File eine Markierung/Kommentar hinterlassen hat. Sitzt
            unten LINKS, damit es nicht mit dem Format-Badge (RAW/HEIC,
            unten rechts) kollidiert. Oben sind die Auswahl-Indikatoren. */}
        {commented && (
          <div
            className="absolute bottom-2 left-2 flex items-center justify-center w-6 h-6 rounded-full bg-black/55 backdrop-blur-sm text-white/95 ring-1 ring-white/20"
            aria-hidden="true"
          >
            <svg
              viewBox="0 0 24 24"
              className="w-3.5 h-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
            </svg>
          </div>
        )}

        {/* Pick-Checkbox-Overlay — nur sichtbar im pickMode. Bei
            isPicked: voller Akzent-Kreis mit Häkchen. Sonst: weißer
            outlined Kreis, semi-transparent damit das Bild durch-
            scheint. Position oben-links überlappt mit color-Selektor
            (sel.color), aber sel.color nur in Collaboration und
            pickMode kann der User selber temporär aktivieren — in
            der Praxis kommt selten beides gleichzeitig vor. Wir
            verschieben den Pick-Checkbox bei vorhandenem sel.color
            ein bisschen. */}
        {pickMode && (
          <div
            className={`absolute ${sel?.color ? "top-2 left-9" : "top-2.5 left-2.5"}`}
            aria-hidden="true"
          >
            <span
              className="flex items-center justify-center w-6 h-6 rounded-full border-2 backdrop-blur-sm transition-colors duration-motion"
              style={
                isPicked
                  ? {
                      backgroundColor: "rgb(var(--brand-accent))",
                      borderColor: "rgb(var(--brand-accent))",
                      color: "rgb(var(--brand-accent-contrast))",
                    }
                  : {
                      backgroundColor: "rgba(0,0,0,0.4)",
                      borderColor: "rgba(255,255,255,0.7)",
                      color: "transparent",
                    }
              }
            >
              {isPicked && <CheckIcon className="w-4 h-4" strokeWidth={2.5} />}
            </span>
          </div>
        )}

        {/* Rahmen in Akzentfarbe um gewählte Kacheln — als eigene Ebene
            ÜBER dem Bild (ein box-shadow am Button läge darunter bzw.
            würde vom overflow-hidden des Wrappers abgeschnitten). */}
        {highlighted && (
          <span
            aria-hidden="true"
            className="absolute inset-0 rounded pointer-events-none"
            style={{ boxShadow: "inset 0 0 0 3px rgb(var(--brand-accent))" }}
          />
        )}

        {/* Bild-Bezeichnung (Dateiname oder neutrale Nummer). Als
            Overlay im unteren Rand mit Gradient, damit sie auf hellen
            wie dunklen Bildern lesbar bleibt. Dauerhaft sichtbar (nicht
            nur bei Hover) — auf Touch-Geraeten gibt es kein Hover, und
            wer sie eingeschaltet hat, will sie sehen. */}
        {labelText && (
          <div className="absolute bottom-0 inset-x-0 px-2 pt-4 pb-1.5 bg-gradient-to-t from-black/75 via-black/35 to-transparent text-white text-ui-xs truncate pointer-events-none">
            {labelText}
          </div>
        )}
      </button>

      {/* Auswahl-Haken (#93, #97). Außerhalb des Auswahlmodus nur bei
          ausgewählten Bildern als Status (nicht klickbar) — so wirkt die
          Galerie nicht wie eine Datei-Mehrfachauswahl. Im Auswahlmodus
          auf jeder Kachel, als eigener Button neben dem Bild-Button. */}
      {selectable && onToggleSelect && selectEditing && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggleSelect(e.shiftKey);
          }}
          onMouseDown={(e) => {
            if (e.shiftKey) e.preventDefault();
          }}
          aria-pressed={selected}
          aria-label={
            selected ? t("gallery.selectRemove") : t("gallery.selectAdd")
          }
          title={selected ? t("gallery.selectRemove") : t("gallery.selectAddTitle")}
          className="absolute top-1 right-1 p-1.5 rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
        >
          <CheckCircle checked={selected} />
        </button>
      )}
      {selected && !selectEditing && (
        <span
          className="absolute top-1 right-1 p-1.5 pointer-events-none"
          aria-label={t("gallery.selected")}
          role="img"
        >
          <CheckCircle checked />
        </span>
      )}
    </div>
  );
}

/** Runder Auswahl-Haken. Leer: halbtransparenter Kreis mit weißem Rand
 *  (auf hellen wie dunklen Bildern erkennbar). Ausgewählt: Akzentfarbe. */
function CheckCircle({ checked }: { checked: boolean }) {
  return (
    <span
      className="flex items-center justify-center w-7 h-7 rounded-full border-2 backdrop-blur-sm shadow transition-colors duration-motion"
      style={
        checked
          ? {
              backgroundColor: "rgb(var(--brand-accent))",
              borderColor: "rgb(var(--brand-accent))",
              color: "rgb(var(--brand-accent-contrast))",
            }
          : {
              backgroundColor: "rgba(0,0,0,0.35)",
              borderColor: "rgba(255,255,255,0.85)",
              color: "rgba(255,255,255,0.55)",
            }
      }
    >
      <CheckIcon className="w-4 h-4" strokeWidth={2.5} />
    </span>
  );
}

function FilterChip({
  active,
  onClick,
  label,
  dot,
  icon,
  title,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  dot?: string;
  /** Icon vor dem Label (z. B. Auswahl-Haken). */
  icon?: React.ReactNode;
  title?: string;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      aria-label={title ? `${title}: ${label}` : undefined}
      aria-pressed={active}
      style={{
        backgroundColor: active ? "var(--brand-fg)" : "transparent",
        color: active ? "var(--brand-bg, transparent)" : "var(--brand-fg)",
        borderColor: active ? "var(--brand-fg)" : "var(--brand-border)",
        opacity: active ? 1 : 0.7,
      }}
      className="text-ui-xs h-7 px-3 rounded-full border transition-colors duration-motion ease-out flex items-center gap-1.5 hover:opacity-100"
    >
      {dot && <span className={`w-2 h-2 rounded-full ${dot}`} />}
      {icon}
      {label}
    </button>
  );
}

// -----------------------------------------------------------------------------
// Lightbox
// -----------------------------------------------------------------------------
// iOS lässt sich nicht zuverlässig allein über die UA erkennen — iPadOS
// gibt sich als "Macintosh" aus. Wir kombinieren die klassische iPhone/iPad-
// Erkennung mit dem iPad-auf-macOS-Sonderfall (Touch + Macintosh). Nur auf
// iOS lohnt der Web-Share-Umweg: dort landet ein normaler Browser-Download
// in der "Dateien"-App statt in der Foto-App. Desktop und Android behalten
// den direkten Download (dort funktioniert die Galerie-Integration ohnehin).
function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const iOSClassic = /iP(hone|ad|od)/.test(ua);
  const iPadOS =
    /Macintosh/.test(ua) &&
    typeof navigator.maxTouchPoints === "number" &&
    navigator.maxTouchPoints > 1;
  return iOSClassic || iPadOS;
}

function Lightbox({
  files,
  index,
  slug,
  meta,
  interactive,
  selectEditing,
  canComment,
  mySelections,
  onClose,
  onNavigate,
  onSelectionChange,
  onFeedbackSaved,
}: {
  files: PublicFile[];
  index: number;
  slug: string;
  meta: PublicGalleryMeta;
  interactive: boolean;
  /** Auswahlmodus aktiv und nicht abgegeben: Auswählen/Farben möglich. */
  selectEditing: boolean;
  /** Schreibrecht für Kommentare/Markierungen (persönlicher Link). */
  canComment: boolean;
  mySelections: Record<string, MySelection>;
  onClose: () => void;
  onNavigate: (idx: number) => void;
  onSelectionChange: (fileId: string, sel: MySelection) => void;
  /** Wird gerufen, sobald der Visitor auf einer Datei Feedback
   *  (Markierung/Kommentar) gespeichert hat — fürs sofortige Grid-Icon. */
  onFeedbackSaved?: (fileId: string) => void;
}) {
  const t = useT();
  // Defensiv: wenn `index` aus der Range fällt (z.B. weil der User die
  // Liste gefiltert hat und das letzte sichtbare Bild war weiter
  // hinten), schließen wir die Lightbox lautlos. Vor dem Fix war der
  // Crash 'cannot read properties of undefined (id)'.
  const file = files[index];
  const { text: labelText, alt: labelAlt } = useFileLabel(file);
  // Bild lädt nicht, weil die presigned URL abgelaufen ist (#95)?
  const refreshUrls = useRefreshUrls();
  useEffect(() => {
    if (!file) onClose();
  }, [file, onClose]);
  if (!file) return null;

  const sel = mySelections[file.id] ?? {
    color: null,
    rating: null,
    liked: false,
  };
  // Kommentare/Annotation-Werkzeuge sind nur in Collaboration-Galerien
  // sinnvoll — Presentation-Galerien sollen "reine Anzeige" sein.
  // Wir gaten alle Kommentar-bezogenen UI-Elemente und das
  // Annotation-Overlay daher zusaetzlich mit dem Mode-Check.
  const commentsActive =
    meta.commentsEnabled && meta.mode === "collaboration";
  // Schreiben (Textkommentar + Markieren) nur mit persönlichem Link und
  // canComment — sonst lehnt die API mit 403 access_token_required ab.
  // Lesen bleibt für alle Besucher möglich (#78).
  const canWriteComments = commentsActive && canComment;
  const [comments, setComments] = useState<Comment[] | null>(null);
  const [showComments, setShowComments] = useState(false);
  const [showHints, setShowHints] = useState(true);
  const [newComment, setNewComment] = useState("");
  const [commentPending, setCommentPending] = useState(false);
  const [limitMessage, setLimitMessage] = useState<string | null>(null);
  // Welche Variante gerade für den iOS-Web-Share vorbereitet wird (Bytes
  // werden geladen). null = nichts läuft. Steuert den Busy-Zustand der
  // Download-Buttons.
  const [sharingVariant, setSharingVariant] = useState<
    "original" | "web" | null
  >(null);

  // PDF: aktuelle Seite im mehrseitigen Dokument. pdfPages ist leer bei
  // normalen Bildern/Videos -> isPdfDoc false -> kein Paging-UI. Reset
  // bei Datei-Wechsel.
  const pdfPages = file.pages ?? [];
  const isPdfDoc = file.kind === "pdf" && pdfPages.length > 1;
  const [pdfPage, setPdfPage] = useState(0);
  useEffect(() => {
    setPdfPage(0);
  }, [file.id]);

  // Markieren: ein Entwurf (Zeichnung + optionaler Text) pro Bild. Er
  // wird erst mit „Speichern" in der Entwurfskarte der Kommentarleiste
  // zu EINEM Kommentar. Foto-Entwurf: draft.t === null; Video-Entwurf:
  // draft.t = markierte Sekunde (siehe VideoMarkup).
  const [annotationTool, setAnnotationTool] =
    useState<AnnotationTool | null>("freehand");
  const [annotationColor, setAnnotationColor] =
    useState<AnnotationColor>("red");
  const [draft, setDraft] = useState<MarkupDraft | null>(null);
  // Ref-Mirror für Cleanup-Effect (state ist beim Cleanup-Run schon stale)
  const draftRef = useRef<MarkupDraft | null>(null);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const [draftSaving, setDraftSaving] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  // Gerade gespeicherter Kommentar — leuchtet kurz in der Leiste auf.
  const [flashId, setFlashId] = useState<string | null>(null);
  useEffect(() => {
    if (!flashId) return;
    const id = setTimeout(() => setFlashId(null), 2500);
    return () => clearTimeout(id);
  }, [flashId]);
  // „mark" = Foto-Zeichenmodus aktiv (Zoom aus, Overlay interaktiv).
  const bottomMode: "pick" | "mark" =
    draft && draft.t === null ? "mark" : "pick";
  // Maximalhöhe des Bilds: auf dem Handy teilt es sich die Höhe mit der
  // Kommentarleiste darunter (45dvh), am Desktop nicht.
  const sidebarOpen = (showComments || draft !== null) && commentsActive;
  const mediaMaxH = sidebarOpen
    ? "max-h-[calc(55dvh-110px)] sm:max-h-[calc(100vh-160px)]"
    : "max-h-[calc(100dvh-160px)] sm:max-h-[calc(100vh-160px)]";

  function startImageMarking() {
    setAnnotationTool("freehand");
    setDraftError(null);
    setDraft(emptyDraft());
  }
  function changeDraft(d: MarkupDraft | null) {
    setDraftError(null);
    setDraft(d);
  }
  function setDraftStrokes(strokes: AnnotationStroke[]) {
    setDraft((d) => (d ? { ...d, strokes } : d));
  }

  // Zoom + Pan. Beim Wechsel in den 'mark'-Mode deaktivieren wir den
  // Zoom-Hook komplett — sonst würde Maus-Drag versuchen zu pannen
  // statt zu zeichnen. Bei jedem Bildwechsel (file.id) wird der Zoom
  // zurückgesetzt, sonst landet der Visitor nach "Weiter" auf einem
  // willkürlich heran-/herausgezoomten neuen Bild.
  const zoom = useImageZoom({ disabled: bottomMode === "mark" });
  useEffect(() => {
    zoom.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file?.id, bottomMode]);

  // Zusatz-Keyboard für Zoom: + / − / 0
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (shouldIgnoreShortcut(e)) return;
      if (e.key === "+" || e.key === "=") {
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
  }, [zoom]);

  // Tastatur-Navigation
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // Not while typing a comment (#67): Space would like the photo.
      if (shouldIgnoreShortcut(e)) return;
      if (e.key === "Escape") {
        // Erst den Entwurf verwerfen, erst beim nächsten Esc schließen.
        if (draftRef.current) setDraft(null);
        else onClose();
      }
      else if (e.key === "ArrowLeft" && index > 0) onNavigate(index - 1);
      else if (e.key === "ArrowRight" && index < files.length - 1)
        onNavigate(index + 1);
      else if (e.key === " " && selectEditing) {
        e.preventDefault();
        void toggleLike();
      } else if (
        ["1", "2", "3"].includes(e.key) &&
        selectEditing
      ) {
        const color =
          e.key === "1" ? "red" : e.key === "2" ? "yellow" : "green";
        void setColor(color as "red" | "yellow" | "green");
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, files, onClose, onNavigate, sel.liked, sel.color, selectEditing]);

  // Keyboard-Hints nach 5s ausblenden, damit sie nicht stören
  useEffect(() => {
    const id = setTimeout(() => setShowHints(false), 5000);
    return () => clearTimeout(id);
  }, []);

  // Kommentare lazy laden — UND immer für die Annotation-Extraktion.
  // Wir laden einmal pro Bild, egal ob die Sidebar offen ist, damit
  // gespeicherte Annotationen anderer auf dem Bild sichtbar werden.
  // Im Presentation-Mode skippen wir den Fetch komplett: es gibt
  // keine UI-Elemente die Annotations zeigen, also waere der Call
  // verschwendet.
  useEffect(() => {
    if (!commentsActive) {
      setComments([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await api.listComments(slug, file.id);
        if (!cancelled) setComments(res.comments);
      } catch {
        if (!cancelled) setComments([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slug, file.id, commentsActive]);

  // Gespeicherte Foto-Markierungen aller Comments, getaggt nach Autor
  // (Studio = gestrichelt) und Comment-ID (für das Hervorheben).
  const existingAnnotations: AnnotationStroke[] = useMemo(
    () => extractImageStrokes(comments),
    [comments]
  );

  // Aus der Kommentarleiste angesprungene Markierung. Bild: Strokes
  // dieses Comments hervorheben (4 s). Video: VideoMarkup springt via
  // `focus` an die Sekunde.
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [videoFocus, setVideoFocus] = useState<{ id: string; n: number } | null>(
    null
  );
  useEffect(() => {
    setHighlightId(null);
    setVideoFocus(null);
  }, [file.id]);
  useEffect(() => {
    if (!highlightId) return;
    const id = setTimeout(() => setHighlightId(null), 4000);
    return () => clearTimeout(id);
  }, [highlightId]);
  function jumpToMark(commentId: string, kind: "image" | "video") {
    if (kind === "video") {
      setVideoFocus((f) => ({ id: commentId, n: (f?.n ?? 0) + 1 }));
    } else {
      zoom.reset();
      setHighlightId(commentId);
    }
  }

  // Sicherheitsnetz: ungespeicherter Entwurf wird beim Bild-Wechsel
  // ODER beim Schließen der Lightbox automatisch gespeichert (Zeichnung
  // + Text). Die fileId merken wir per ref, weil beim nächsten Render
  // `file.id` schon das NEUE Bild ist.
  const savedFileIdRef = useRef<string>(file.id);
  useEffect(() => {
    const previousFileId = savedFileIdRef.current;
    if (previousFileId !== file.id) {
      const d = draftRef.current;
      if (d && draftHasContent(d) && canWriteComments) {
        void api
          .postComment(slug, previousFileId, draftToCommentInput(d))
          .catch(() => {
            /* Bild ist schon verlassen — ein Toast wäre verwirrend. */
          });
        onFeedbackSaved?.(previousFileId);
      }
      draftRef.current = null;
      setDraft(null);
      setDraftError(null);
      savedFileIdRef.current = file.id;
    }
    return () => {
      const d = draftRef.current;
      if (
        d &&
        draftHasContent(d) &&
        canWriteComments &&
        savedFileIdRef.current === file.id
      ) {
        void api
          .postComment(slug, file.id, draftToCommentInput(d))
          .catch(() => {});
        onFeedbackSaved?.(file.id);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id]);

  async function saveDraft() {
    const d = draftRef.current;
    if (!d || !draftHasContent(d) || draftSaving) return;
    setDraftSaving(true);
    setDraftError(null);
    try {
      const res = await api.postComment(slug, file.id, draftToCommentInput(d));
      draftRef.current = null;
      setDraft(null);
      setComments((prev) => [...(prev ?? []), res.comment]);
      setFlashId(res.comment.id);
      if (annotationInfo(res.comment.annotation)?.kind === "image")
        setHighlightId(res.comment.id);
      onFeedbackSaved?.(file.id);
    } catch (err) {
      console.error(err);
      setDraftError(t("annotation.draft.saveError"));
    } finally {
      setDraftSaving(false);
    }
  }

  const updateSelection = useCallback(
    async (patch: Partial<MySelection>) => {
      // Wir merken uns den vorherigen Stand, damit wir bei Server-Fehler
      // sauber zurückrollen können. Optimistic-Update bleibt, sonst fühlt
      // sich der Like-Klick zäh an — aber bei selection_limit_reached
      // setzen wir den UI-State zurück und zeigen einen kurzen Hinweis.
      const previous: MySelection = { ...sel };
      const next: MySelection = { ...sel, ...patch };
      onSelectionChange(file.id, next);
      try {
        await api.setSelection(slug, file.id, next);
      } catch (err) {
        // Rollback
        onSelectionChange(file.id, previous);
        if (err instanceof ApiError && err.code === "selection_limit_reached") {
          // Limit ist in meta.selectionLimit bekannt — der Server schickt's
          // im Body auch nochmal, aber wir nehmen die UI-Wahrheit.
          setLimitMessage(
            t("gallery.selectionLimitReached", {
              limit: meta.selectionLimit ?? 0,
            })
          );
        } else {
          console.error(err);
        }
      }
    },
    [sel, file.id, slug, onSelectionChange, meta.selectionLimit, t]
  );

  // Limit-Hinweis nach 3s ausblenden
  useEffect(() => {
    if (!limitMessage) return;
    const id = setTimeout(() => setLimitMessage(null), 3000);
    return () => clearTimeout(id);
  }, [limitMessage]);

  async function toggleLike() {
    await updateSelection({ liked: !sel.liked });
  }
  async function setColor(c: "red" | "yellow" | "green") {
    await updateSelection({ color: sel.color === c ? null : c });
  }

  async function postComment(e: React.FormEvent) {
    e.preventDefault();
    if (!newComment.trim()) return;
    setCommentPending(true);
    try {
      const res = await api.postComment(slug, file.id, { body: newComment });
      setComments((prev) => [...(prev ?? []), res.comment]);
      setNewComment("");
      onFeedbackSaved?.(file.id);
    } catch (err) {
      console.error(err);
    } finally {
      setCommentPending(false);
    }
  }

  // Zwei mögliche Download-Varianten: Original (volle Auflösung) und Web
  // (verkleinert). Das Studio kann jede der beiden abschalten (#70), aber
  // nie beide: dafür gibt es "Downloads aus".
  const originalDownloadUrl =
    meta.downloadEnabled && meta.downloadOriginalsEnabled
      ? api.publicDownloadUrl(slug, file.id, "original")
      : null;
  const webDownloadUrl =
    meta.downloadEnabled && offersWeb(meta)
      ? api.publicDownloadUrl(slug, file.id, "web")
      : null;

  // Download bzw. — auf iOS — "In Fotos sichern". Ein normaler Browser-
  // Download landet auf iOS in der "Dateien"-App; das ist für Kunden, die
  // ihre Bilder erwarten, unintuitiv. Auf iOS holen wir daher die Bytes über
  // den Blob-Endpoint (gleiche Origin wie die API → CORS ok) und reichen sie
  // ans native Teilen-Sheet weiter, wo "In Fotos sichern" zur Verfügung steht.
  // Überall sonst (Desktop, Android) bleibt es beim direkten Download.
  // Jeder Fehler fällt sauber auf den normalen Download zurück; ein vom
  // Nutzer abgebrochenes Teilen-Sheet (AbortError) tut nichts.
  const handleSaveOrDownload = useCallback(
    async (variant: "original" | "web") => {
      const downloadUrl = api.publicDownloadUrl(slug, file.id, variant);

      const triggerDownload = () => {
        const a = document.createElement("a");
        a.href = downloadUrl;
        a.rel = "noopener";
        // download-Attribut wird cross-origin ignoriert; der Server setzt
        // Content-Disposition: attachment, daher lädt es trotzdem herunter.
        document.body.appendChild(a);
        a.click();
        a.remove();
      };

      if (!isIosDevice() || typeof navigator.share !== "function") {
        triggerDownload();
        return;
      }

      setSharingVariant(variant);
      try {
        const res = await fetch(api.publicBlobUrl(slug, file.id, variant), {
          credentials: "include",
        });
        if (!res.ok) throw new Error(`blob status ${res.status}`);
        const blob = await res.blob();
        // Nicht file.filename direkt: der ist null, wenn die Galerie dem
        // Kunden keine Dateinamen zeigt. shareFilename() baut dann einen
        // neutralen Namen aus der Position ("image-012.jpg").
        const shareFile = new File([blob], shareFilename(file), {
          type: blob.type || file.mimeType || "application/octet-stream",
        });
        if (
          typeof navigator.canShare === "function" &&
          navigator.canShare({ files: [shareFile] })
        ) {
          await navigator.share({ files: [shareFile] });
        } else {
          // Browser kann doch keine Dateien teilen → normaler Download.
          triggerDownload();
        }
      } catch (err) {
        // Nutzer hat das Teilen-Sheet abgebrochen → nichts tun.
        if (err instanceof DOMException && err.name === "AbortError") return;
        // Alles andere (Netz, CORS, Berechtigung) → sauberer Fallback.
        triggerDownload();
      } finally {
        setSharingVariant(null);
      }
    },
    [slug, file.id, file.filename, file.labelIndex, file.mimeType]
  );

  return (
    <div className="fixed inset-0 bg-black text-white z-50 flex flex-col animate-fade-in">
      {/* Top Bar */}
      <div className="flex items-center justify-between px-3 sm:px-5 py-2.5 border-b border-white/5 text-ui-sm">
        <button
          onClick={onClose}
          className="h-8 px-2 rounded inline-flex items-center gap-1.5 text-white/80 hover:text-white hover:bg-white/10 transition-colors duration-motion"
          aria-label={t("gallery.close")}
        >
          <span className="text-base leading-none">✕</span>
          <span className="hidden sm:inline">{t("gallery.close")}</span>
        </button>
        {/* Mitte: Bezeichnung (wenn aktiv) plus der Navigations-Zaehler.
            Die beiden sind bewusst verschieden: labelText ist die STABILE
            Nummer bzw. der Dateiname aus der Galerie-Reihenfolge, der
            Zaehler zeigt die Position in der gerade durchblaetterten
            (ggf. gefilterten) Liste. Darum unterschiedlich gesetzt —
            Bezeichnung normal, Zaehler klein und mono. */}
        <div className="min-w-0 px-2 text-center">
          {labelText && (
            <div className="text-ui-xs text-white/75 truncate">
              {labelText}
            </div>
          )}
          <div className="text-ui-xs text-white/50 font-mono">
            {index + 1} / {files.length}
          </div>
        </div>
        <div className="flex items-center gap-1">
          {/* Auswählen oben in der Kopfzeile wie im Studio (#97): die
              wichtigste Aktion des Kunden, fest an einer Stelle, und
              getrennt von den Farbmarkierungen unten am Bild. */}
          {selectEditing && (
            <button
              type="button"
              onClick={() => void toggleLike()}
              aria-pressed={sel.liked}
              aria-label={sel.liked ? t("gallery.selected") : t("gallery.like")}
              title={t("gallery.likeTitle")}
              className={`h-8 px-2.5 sm:px-3 mr-1 rounded-full border inline-flex items-center gap-1.5 text-ui-xs font-medium transition-all duration-motion ${
                sel.liked
                  ? ""
                  : "border-white/25 text-white/85 hover:text-white hover:border-white/55"
              }`}
              style={
                sel.liked
                  ? {
                      backgroundColor: "rgb(var(--brand-accent))",
                      borderColor: "rgb(var(--brand-accent))",
                      color: "rgb(var(--brand-accent-contrast))",
                    }
                  : undefined
              }
            >
              <CheckIcon className="w-4 h-4" />
              <span className="hidden sm:inline">
                {sel.liked ? t("gallery.selected") : t("gallery.like")}
              </span>
            </button>
          )}
          {/* Außerhalb des Auswahlmodus: nur Status, nicht klickbar. */}
          {interactive && !selectEditing && sel.liked && (
            <span
              className="h-8 px-2.5 sm:px-3 mr-1 rounded-full inline-flex items-center gap-1.5 text-ui-xs font-medium"
              style={{
                backgroundColor: "rgb(var(--brand-accent))",
                color: "rgb(var(--brand-accent-contrast))",
              }}
            >
              <CheckIcon className="w-4 h-4" />
              <span className="hidden sm:inline">{t("gallery.selected")}</span>
            </span>
          )}
          {commentsActive && (
            <button
              onClick={() => setShowComments((s) => !s)}
              className={`h-8 px-3 rounded text-ui-xs transition-colors duration-motion ${
                showComments
                  ? "bg-white/15 text-white"
                  : "text-white/70 hover:text-white hover:bg-white/10"
              }`}
            >
              {t("gallery.comments")}
            </button>
          )}
          {originalDownloadUrl && (
            <button
              onClick={() => handleSaveOrDownload("original")}
              disabled={sharingVariant !== null}
              className="h-8 px-3 rounded text-ui-xs inline-flex items-center text-white/70 hover:text-white hover:bg-white/10 disabled:opacity-50 disabled:cursor-wait transition-colors duration-motion"
              title={
                file.kind === "heic"
                  ? t("gallery.downloadHeicHint")
                  : t("gallery.downloadOriginalHint")
              }
            >
              {sharingVariant === "original" ? (
                t("gallery.downloadSharing")
              ) : (
                <>
                  ↓ {t("gallery.downloadOriginal")}
                  {file.kind === "heic" && (
                    <span className="ml-1.5 font-mono text-[10px] opacity-70">
                      HEIC
                    </span>
                  )}
                </>
              )}
            </button>
          )}
          {webDownloadUrl && (
            <button
              onClick={() => handleSaveOrDownload("web")}
              disabled={sharingVariant !== null}
              className="h-8 px-3 rounded text-ui-xs inline-flex items-center text-white/70 hover:text-white hover:bg-white/10 disabled:opacity-50 disabled:cursor-wait transition-colors duration-motion"
              title={
                file.kind === "video"
                  ? t("gallery.downloadWebVideoHint")
                  : t("gallery.downloadWebHint")
              }
            >
              {sharingVariant === "web" ? (
                t("gallery.downloadSharing")
              ) : (
                <>
                  ↓ {t("gallery.downloadWeb")}
                  {file.kind === "video" && (
                    <span className="ml-1.5 font-mono text-[10px] opacity-70">
                      MP4
                    </span>
                  )}
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Main. Handy: Kommentare UNTER Bild/Video (flex-col), Desktop:
          rechts daneben. min-w-0/min-h-0, damit der Medienbereich
          schrumpfen darf — sonst schob ein breites Video die Leiste aus
          dem sichtbaren Bereich. */}
      <div className="flex-1 flex flex-col sm:flex-row overflow-hidden min-h-0">
        <div className="flex-1 min-w-0 min-h-0 flex items-center justify-center relative">
          <button
            disabled={index === 0}
            onClick={() => onNavigate(index - 1)}
            className="absolute left-2 sm:left-4 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-black/50 hover:bg-black/70 disabled:opacity-20 disabled:cursor-not-allowed text-2xl text-white/90 flex items-center justify-center transition-colors duration-motion z-20 backdrop-blur-sm"
            aria-label={t("gallery.previous")}
          >
            ‹
          </button>
          <button
            disabled={index === files.length - 1}
            onClick={() => onNavigate(index + 1)}
            className="absolute right-2 sm:right-4 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-black/50 hover:bg-black/70 disabled:opacity-20 disabled:cursor-not-allowed text-2xl text-white/90 flex items-center justify-center transition-colors duration-motion z-20 backdrop-blur-sm"
            aria-label={t("gallery.next")}
          >
            ›
          </button>

          {file.kind === "video" && file.hlsUrl ? (
            <VideoMarkup
              src={file.hlsUrl}
              poster={file.previewUrl ?? file.thumbUrl}
              sprite={file.sprite}
              className="w-full max-w-5xl"
              comments={comments}
              canAnnotate={canWriteComments}
              author="customer"
              focus={videoFocus}
              draft={draft}
              onDraftChange={changeDraft}
            />
          ) : file.previewUrl || file.webUrl ? (
            /* Bild + Annotation-Overlay übereinander, eingebettet in einen
               Zoom-Container (absolute, inset-0) der die volle Hit-Area
               für Wheel/Pinch/Pan stellt — auch im schwarzen Bereich
               rechts/links neben dem Bild. Wenn der Visitor in 'mark'-Mode
               ist, ist der Zoom deaktiviert (siehe useImageZoom-Aufruf
               oben) und die Pointer-Handler sind no-ops — Klicks fallen
               dann durch zum AnnotationOverlay.

               Wichtig: bei zoom > 1 darf der `inline-block`-Wrapper nicht
               mehr max-h/max-w begrenzen, sonst skaliert die CSS-
               transform zwar visuell, aber das Bild würde inhaltlich
               clipped — also bleibt max-h und scale auf dem transformierten
               Wrapper. overflow:hidden am äußeren Container schneidet
               das gezoomte Bild sauber am Lightbox-Rand ab. */
            <div
              ref={zoom.containerRef}
              {...zoom.containerProps}
              className="absolute inset-0 overflow-hidden flex items-center justify-center z-0"
              // Wheel + double-click + pointer: alle vom Hook
              // Cursor & touchAction kommen aus zoom.containerProps.style
            >
              <div
                className={`relative inline-block ${mediaMaxH}`}
                style={{ lineHeight: 0, ...zoom.style }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={
                    isPdfDoc
                      ? pdfPages[pdfPage]?.webUrl ??
                        pdfPages[pdfPage]?.thumbUrl ??
                        file.webUrl ??
                        ""
                      : file.webUrl ?? file.previewUrl ?? ""
                  }
                  alt={labelAlt}
                  className={`${mediaMaxH} max-w-full object-contain animate-fade-in block`}
                  draggable={false}
                  onError={() => void refreshUrls(ERROR_MIN_AGE_MS)}
                  key={`${file.id}-${pdfPage}`}
                />
                {/* Annotation-Overlay deckt das Bild exakt ab (gleiche
                    width/height über inset-0). Da das Overlay mit
                    viewBox=0 0 1 1 + preserveAspectRatio=none arbeitet,
                    skaliert es automatisch korrekt mit dem äußeren
                    CSS-transform — wir müssen die Strokes nicht
                    explizit transformieren.

                    pointer-events auf Annotations-Layer deaktivieren wir
                    während Pan/Zoom (zoom.zoomed), sodass Drag im
                    leeren Bildbereich nicht auf dem SVG hängen bleibt.
                    Im 'mark'-Mode bleibt das Overlay interaktiv —
                    dort ist der Zoom selbst deaktiviert. */}
                {commentsActive && (
                  <div
                    style={{
                      position: "absolute",
                      inset: 0,
                      pointerEvents:
                        zoom.zoomed && bottomMode !== "mark"
                          ? "none"
                          : undefined,
                    }}
                  >
                    <AnnotationOverlay
                      existing={existingAnnotations}
                      value={bottomMode === "mark" ? draft?.strokes : undefined}
                      onChange={
                        canWriteComments && bottomMode === "mark"
                          ? setDraftStrokes
                          : undefined
                      }
                      author={
                        canWriteComments && bottomMode === "mark"
                          ? "customer"
                          : null
                      }
                      tool={
                        canWriteComments && bottomMode === "mark"
                          ? annotationTool
                          : null
                      }
                      color={annotationColor}
                      displayScale={zoom.scale}
                      highlightGroup={highlightId}
                      dimExisting={bottomMode === "mark"}
                    />
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="opacity-50 text-ui">
              {t("gallery.previewMissing")}
            </div>
          )}

          {/* PDF-Seiten-Navigation — nur bei mehrseitigen Dokumenten.
              Eigene Leiste, damit die Links/Rechts-Pfeile weiterhin
              zwischen Dateien blättern und diese hier zwischen Seiten. */}
          {isPdfDoc && (
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-30 flex items-center gap-1 bg-black/50 backdrop-blur-sm rounded-full px-2 py-1 text-white/90">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setPdfPage((p) => Math.max(0, p - 1));
                }}
                disabled={pdfPage === 0}
                className="w-8 h-8 rounded-full hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed text-xl flex items-center justify-center transition-colors duration-motion"
                aria-label={t("gallery.previous")}
              >
                ‹
              </button>
              <span className="text-ui-xs tabular-nums select-none px-1 min-w-[3.5rem] text-center">
                {pdfPage + 1} / {pdfPages.length}
              </span>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setPdfPage((p) => Math.min(pdfPages.length - 1, p + 1));
                }}
                disabled={pdfPage >= pdfPages.length - 1}
                className="w-8 h-8 rounded-full hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed text-xl flex items-center justify-center transition-colors duration-motion"
                aria-label={t("gallery.next")}
              >
                ›
              </button>
            </div>
          )}

          {/* Zoom-Controls oben rechts. Buttons sind absolut positioniert
              und werden nur eingeblendet wenn es ein Bild gibt (nicht
              für Videos). Bei zoom=1 ist nur "+" sichtbar; sobald
              gezoomt wurde, kommen "−" und "Reset" dazu. */}
          {file.kind !== "video" && (file.previewUrl || file.webUrl) && (
            <div className="absolute top-3 right-3 z-30 flex items-center gap-1 bg-black/50 backdrop-blur-sm rounded-full p-1">
              {zoom.zoomed && (
                <span className="text-ui-xs text-white/80 px-2 tabular-nums select-none">
                  {Math.round(zoom.scale * 100)}%
                </span>
              )}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  zoom.zoomOut();
                }}
                disabled={!zoom.zoomed}
                className="w-8 h-8 rounded-full hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed text-white/90 flex items-center justify-center transition-colors duration-motion"
                aria-label={t("gallery.zoomOut")}
                title={t("gallery.zoomOut")}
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
                onClick={(e) => {
                  e.stopPropagation();
                  zoom.zoomIn();
                }}
                className="w-8 h-8 rounded-full hover:bg-white/10 text-white/90 flex items-center justify-center transition-colors duration-motion"
                aria-label={t("gallery.zoomIn")}
                title={t("gallery.zoomIn")}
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
                  onClick={(e) => {
                    e.stopPropagation();
                    zoom.reset();
                  }}
                  className="h-8 px-2.5 rounded-full hover:bg-white/10 text-ui-xs text-white/90 transition-colors duration-motion"
                  aria-label={t("gallery.zoomReset")}
                  title={t("gallery.zoomReset")}
                >
                  1:1
                </button>
              )}
            </div>
          )}

          {/* Farbmarkierungen unten am Bild. Auswählen sitzt oben in der
              Kopfzeile (#97). Beim Markieren ausgeblendet: dann gilt oben
              die Stiftfarben-Leiste, und zwei gleich aussehende
              Rot/Gelb/Grün-Leisten mit verschiedener Bedeutung
              verwirrten (#97). */}
          {selectEditing && bottomMode !== "mark" && (
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10">
              <ColorRatingPill selColor={sel.color} onSetColor={setColor} t={t} />
            </div>
          )}

          {/* Markieren-Steuerung OBEN am Bild (nur Fotos; Videos haben
              ihren eigenen Markieren-Button im Player). Nicht-markieren:
              ein „Markieren"-Button. Markieren aktiv: Werkzeugleiste +
              „Fertig". Einheitlich mit dem Video-Markup. */}
          {canWriteComments &&
            file.kind !== "video" &&
            (file.previewUrl || file.webUrl) && (
              <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2">
                {bottomMode !== "mark" ? (
                  <button
                    type="button"
                    onClick={startImageMarking}
                    className="h-8 px-3 rounded-full bg-black/65 backdrop-blur text-white text-ui-xs inline-flex items-center gap-1.5 hover:bg-black/80 transition-colors duration-motion"
                  >
                    <PencilIcon />
                    {t("gallery.modeMark")}
                  </button>
                ) : (
                  <>
                    <AnnotationToolbar
                      tool={annotationTool}
                      setTool={setAnnotationTool}
                      color={annotationColor}
                      setColor={setAnnotationColor}
                      hasMine={(draft?.strokes.length ?? 0) > 0}
                      onUndo={() =>
                        setDraftStrokes((draft?.strokes ?? []).slice(0, -1))
                      }
                      onClear={() => setDraftStrokes([])}
                    />
                    <button
                      type="button"
                      onClick={() => changeDraft(null)}
                      disabled={draftSaving}
                      className="h-8 px-3 rounded-full bg-black/65 backdrop-blur text-white/85 text-ui-xs hover:bg-black/80 transition-colors duration-motion"
                    >
                      {t("annotation.draft.discard")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void saveDraft()}
                      disabled={draftSaving || !draftHasContent(draft)}
                      className="h-8 px-3 rounded-full bg-white text-black text-ui-xs font-medium hover:bg-white/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-motion"
                    >
                      {draftSaving
                        ? t("annotation.draft.saving")
                        : t("annotation.draft.save")}
                    </button>
                  </>
                )}
              </div>
            )}

          {/* Keyboard-Hint-Overlay — verschwindet nach 5s. Sitzt
              höher weil die schwebende Werkzeug-Toolbar immer da
              ist (Selection ODER Markieren). */}
          {showHints && selectEditing && (
            <div
              className="absolute bottom-16 left-1/2 -translate-x-1/2 px-3 py-1.5 bg-black/60 backdrop-blur-sm rounded-full text-ui-xs text-white/70 flex items-center gap-3 pointer-events-none animate-fade-in z-10"
              style={{ transition: "opacity 600ms ease-out" }}
            >
              <span><Kbd>←</Kbd> <Kbd>→</Kbd> {t("gallery.hintNavigate")}</span>
              <span className="inline-flex items-center gap-1"><Kbd>Space</Kbd> <CheckIcon className="w-3.5 h-3.5" /></span>
              <span><Kbd>1</Kbd><Kbd>2</Kbd><Kbd>3</Kbd> ●</span>
              <span><Kbd>Esc</Kbd> ✕</span>
            </div>
          )}

          {/* Limit-Reached-Toast: erscheint wenn der Server einen Like
              wegen erreichtem Auswahllimit ablehnt. Sitzt höher als der
              Hint, damit beide bei Bedarf gleichzeitig lesbar bleiben. */}
          {limitMessage && (
            <div
              className="absolute bottom-16 left-1/2 -translate-x-1/2 px-4 py-2 bg-semantic-warning/95 text-surface-canvas rounded text-ui-sm font-medium pointer-events-none animate-fade-in shadow-lg"
              role="status"
            >
              {limitMessage}
            </div>
          )}
        </div>

        {/* Sidebar (Kommentare) */}
        {(showComments || draft !== null) && commentsActive && (
          <aside className="shrink-0 w-full h-[45dvh] border-t sm:h-auto sm:w-80 sm:border-t-0 sm:border-l border-white/10 flex flex-col bg-black/90 sm:bg-black/50 backdrop-blur-sm text-white">
            <div className="px-4 py-3 border-b border-white/5 text-ui-sm font-medium text-white/90 flex items-center justify-between">
              <span>{t("gallery.comments")}</span>
              {/* Schließen — vor allem fürs Handy, wo die Leiste die
                  halbe Höhe belegt. Während eines Entwurfs bleibt sie
                  offen (Speichern/Verwerfen passiert in der Karte). */}
              {draft === null && (
                <button
                  type="button"
                  onClick={() => setShowComments(false)}
                  aria-label={t("gallery.commentsClose")}
                  title={t("gallery.commentsClose")}
                  className="w-7 h-7 -mr-1 rounded-full inline-flex items-center justify-center text-white/70 hover:text-white hover:bg-white/10 transition-colors duration-motion"
                >
                  ✕
                </button>
              )}
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {comments === null ? (
                <div className="text-ui-xs opacity-50">{t("gallery.commentsLoading")}</div>
              ) : comments.length === 0 ? (
                draft ? null : (
                  <div className="text-ui-xs opacity-50">{t("gallery.commentsEmpty")}</div>
                )
              ) : (
                comments.map((c) => {
                  const info = annotationInfo(c.annotation);
                  return (
                    <CommentCard
                      key={c.id}
                      tone="dark"
                      author={c.authorLabel}
                      isStudio={c.authorIsStudio}
                      studioBadge={t("gallery.commentStudioBadge")}
                      body={c.body}
                      mark={info}
                      active={
                        info?.kind === "image"
                          ? highlightId === c.id
                          : info?.kind === "video" && videoFocus?.id === c.id
                      }
                      flash={flashId === c.id}
                      onMarkClick={() => info && jumpToMark(c.id, info.kind)}
                    />
                  );
                })
              )}
              {draft && canWriteComments && (
                <MarkupDraftCard
                  tone="dark"
                  draft={draft}
                  onText={(text) => setDraft((d) => (d ? { ...d, text } : d))}
                  onSave={() => void saveDraft()}
                  onCancel={() => changeDraft(null)}
                  saving={draftSaving}
                  error={draftError}
                />
              )}
            </div>
            {draft ? null : canWriteComments ? (
            <form
              onSubmit={postComment}
              className="border-t border-white/5 p-3 space-y-2"
            >
              <textarea
                value={newComment}
                onChange={(e) => setNewComment(e.target.value)}
                placeholder={t("gallery.commentPlaceholder")}
                rows={2}
                className="w-full bg-white/5 border border-white/15 rounded p-2 text-ui text-white placeholder:text-white/40 focus:outline-none focus:border-brand-accent transition-colors duration-motion"
              />
              <div className="flex gap-2">
                {file.kind !== "video" && (file.previewUrl || file.webUrl) && (
                  <button
                    type="button"
                    onClick={() => {
                      // Bereits getippten Text in den Entwurf übernehmen.
                      startImageMarking();
                      setDraft({ ...emptyDraft(), text: newComment });
                      setNewComment("");
                    }}
                    title={t("annotation.draft.addMark")}
                    className="shrink-0 h-8 px-3 rounded bg-white/10 text-white/85 text-ui-xs inline-flex items-center gap-1.5 hover:bg-white/20 transition-colors duration-motion"
                  >
                    <PencilIcon />
                    {t("gallery.modeMark")}
                  </button>
                )}
                <button
                  type="submit"
                  disabled={commentPending || !newComment.trim()}
                  className="flex-1 text-ui-xs h-8 rounded bg-brand-accent text-brand-accent-contrast font-medium disabled:opacity-50 transition-opacity duration-motion"
                >
                  {commentPending ? t("gallery.commentSending") : t("gallery.commentSend")}
                </button>
              </div>
            </form>
            ) : (
              <div className="border-t border-white/5 p-3 text-ui-xs text-white/50">
                {t("gallery.commentReadOnlyHint")}
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Der frühere untere „Auswahl/Markieren"-Umschalter entfällt:
          Auswahl liegt als Pille über dem Bild, Markieren über den
          Button oben am Bild — einheitlich mit dem Video-Player. */}
    </div>
  );
}

/** Kleiner Helfer für die Color-Pills. Bewusst klein gehalten — sonst stehlen
    sie den Bildern die Aufmerksamkeit. */
function ColorPill({
  color,
  active,
  onClick,
  label,
  title,
}: {
  color: "red" | "yellow" | "green";
  active: boolean;
  onClick: () => void;
  label: string;
  title: string;
}) {
  const bg = {
    red: active ? "bg-red-500" : "bg-red-500/30 hover:bg-red-500/55",
    yellow: active ? "bg-yellow-500" : "bg-yellow-500/30 hover:bg-yellow-500/55",
    green: active ? "bg-green-500" : "bg-green-500/30 hover:bg-green-500/55",
  }[color];
  return (
    <button
      onClick={onClick}
      className={`w-9 h-9 rounded-full transition-all duration-motion ease-out ${bg} ${
        active ? "ring-2 ring-white/70" : ""
      }`}
      aria-label={label}
      title={title}
    />
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="font-mono px-1 py-0.5 mx-px text-[10px] rounded border border-white/20 bg-white/5">
      {children}
    </kbd>
  );
}

/** Schwebende Werkzeug-Pille für den Auswahl-Modus: drei Farb-Tags +
 *  Auswahl-Stern. Sitzt über dem Bild und ersetzt die alte fest-am-
 *  Boden-Bar — der Boden ist jetzt für die Mode-Tabs reserviert. */
function ColorRatingPill({
  selColor,
  onSetColor,
  t,
}: {
  selColor: string | null;
  onSetColor: (c: "red" | "yellow" | "green") => void;
  t: ReturnType<typeof useT>;
}) {
  return (
    <div className="inline-flex items-center gap-2 bg-black/60 backdrop-blur rounded-full px-2 py-1.5">
      <ColorPill
        color="red"
        active={selColor === "red"}
        onClick={() => onSetColor("red")}
        label={t("gallery.markRed")}
        title={t("gallery.markRedTitle")}
      />
      <ColorPill
        color="yellow"
        active={selColor === "yellow"}
        onClick={() => onSetColor("yellow")}
        label={t("gallery.markYellow")}
        title={t("gallery.markYellowTitle")}
      />
      <ColorPill
        color="green"
        active={selColor === "green"}
        onClick={() => onSetColor("green")}
        label={t("gallery.markGreen")}
        title={t("gallery.markGreenTitle")}
      />
    </div>
  );
}

/** Tab-Button für die Mode-Umschaltung am unteren Rand. Bewusst groß
 *  und mit Label+Icon — das ist die zentrale Bedien-Entscheidung des
 *  Kunden, soll nicht versteckt sein. */

/** Stift-Icon für den Markieren-Mode-Tab. */
function PencilIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M11.5 2 L14 4.5 L5 13.5 L1.5 14.5 L2.5 11 Z" />
    </svg>
  );
}

/** Whether the gallery offers the web version for download (#70). Older API
 *  responses without the field mean yes, as before. */
function offersWeb(meta: { downloadWebEnabled?: boolean }): boolean {
  return meta.downloadWebEnabled !== false;
}

/** Schloss für den Sperr-/Entsperr-Zustand der Auswahl. */
function LockIcon({ open = false }: { open?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="7" width="10" height="7" rx="1.5" />
      {open ? <path d="M5.5 7V5a2.5 2.5 0 0 1 4.8-1" /> : <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />}
    </svg>
  );
}
