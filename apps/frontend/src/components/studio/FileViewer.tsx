"use client";

/**
 * FileViewer – Einzelansicht in „Alle Dateien" (#104).
 *
 * Gleiche Optik und Bedienung wie die Lightbox der Galerie-Detailseite:
 * Vor/Zurück (Pfeiltasten), Zoom (Mausrad, Pinch, +/−/0), Leertaste wählt
 * aus, Escape schließt. Blättert durch die Dateien der aktuellen Seite der
 * Liste. Unten: Tags bearbeiten, Dateiname, Galerie (mit Link) und Eckdaten.
 */
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type BrowseFile, type Tag } from "@/lib/api";
import { useFormat, useT } from "@/lib/i18n";
import { useImageZoom } from "@/lib/useImageZoom";
import { shouldIgnoreShortcut } from "@/lib/keyboard";
import { VideoPlayer } from "@/components/gallery/VideoPlayer";
import { CheckIcon } from "@/components/ui/CheckIcon";
import { TagPicker } from "@/components/studio/TagPicker";

export function FileViewer({
  files,
  currentId,
  selected,
  onToggleSelect,
  onTagsChange,
  onClose,
}: {
  files: BrowseFile[];
  currentId: string;
  selected: Set<string>;
  onToggleSelect: (id: string) => void;
  onTagsChange: (fileId: string, tags: Tag[]) => void;
  onClose: () => void;
}) {
  const t = useT();
  const fmt = useFormat();
  const start = files.findIndex((f) => f.id === currentId);
  const [i, setI] = useState(start >= 0 ? start : 0);
  const iRef = useRef(i);
  iRef.current = i;

  const prev = useCallback(() => setI((x) => (x > 0 ? x - 1 : x)), []);
  const next = useCallback(
    () => setI((x) => (x < files.length - 1 ? x + 1 : x)),
    [files.length]
  );

  const zoom = useImageZoom();
  useEffect(() => {
    zoom.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [i]);

  // Seite der Liste hinter dem Overlay nicht mitscrollen lassen.
  useEffect(() => {
    const old = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = old;
    };
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (shouldIgnoreShortcut(e)) return;
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft") prev();
      else if (e.key === "ArrowRight") next();
      else if (e.key === " ") {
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
  const isSelected = selected.has(file.id);

  const meta = [
    file.width && file.height ? `${file.width}×${file.height}` : null,
    fmt.bytes(file.sizeBytes),
    file.takenAt ? t("allFiles.viewTaken", { date: fmt.date(file.takenAt) }) : null,
    t("allFiles.viewUploaded", { date: fmt.date(file.uploadedAt) }),
  ].filter(Boolean);

  // Portal an <body>: im Seiteninhalt würde ein Vorfahr mit eigenem
  // Stacking-Context das fixed-Overlay oben nicht ganz abdecken.
  return createPortal(
    <div
      className="fixed inset-0 z-[200] bg-black/90 flex items-center justify-center"
      role="dialog"
      aria-modal="true"
      aria-label={file.filename}
    >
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
        <NavButton side="left" label={t("studio.lbPrev")} onClick={prev}>
          ‹
        </NavButton>
      )}

      {file.kind === "video" ? (
        file.videoUrl ? (
          <div
            className="absolute inset-0 flex items-center justify-center p-6 pb-32 z-0"
            onClick={(e) => {
              if (e.target === e.currentTarget) onClose();
            }}
          >
            <VideoPlayer
              key={file.id}
              src={file.videoUrl}
              srcType="mp4"
              poster={url}
              sprite={null}
              className="w-full max-w-5xl"
              videoMaxHeight="calc(100vh - 220px)"
            />
          </div>
        ) : (
          <NoPreview />
        )
      ) : url ? (
        <div
          ref={zoom.containerRef}
          {...zoom.containerProps}
          onClick={(e) => {
            if (e.target === e.currentTarget && !zoom.zoomed) onClose();
          }}
          className="absolute inset-0 overflow-hidden flex items-center justify-center z-0"
        >
          <div
            className="relative inline-block max-h-[72vh] -mt-16"
            style={{ lineHeight: 0, ...zoom.style }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={url}
              alt={file.filename}
              draggable={false}
              key={file.id}
              className="max-h-[72vh] max-w-[92vw] object-contain block select-none rounded-sm"
            />
          </div>
        </div>
      ) : (
        <NoPreview />
      )}

      {i < files.length - 1 && (
        <NavButton side="right" label={t("studio.lbNext")} onClick={next}>
          ›
        </NavButton>
      )}

      {/* Oben rechts: Auswahl und Zoom */}
      <div
        className="absolute top-3 right-3 z-30 flex items-center gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        {selected.size > 0 && (
          <span className="hidden sm:inline text-white/60 text-ui-sm tabular-nums whitespace-nowrap">
            {t("studio.lbSelectedCount", { count: selected.size })}
          </span>
        )}
        <button
          type="button"
          onClick={() => onToggleSelect(file.id)}
          aria-pressed={isSelected}
          title={t("studio.lbSelectTitle")}
          className={`h-10 pl-3 pr-4 rounded-full inline-flex items-center gap-2 text-ui-sm backdrop-blur-sm transition-colors duration-motion ${
            isSelected
              ? "bg-accent text-accent-contrast"
              : "bg-black/50 text-white/90 hover:bg-black/70"
          }`}
        >
          <CheckIcon className="w-4 h-4" strokeWidth={2.5} />
          {isSelected ? t("studio.lbSelected") : t("studio.lbSelect")}
        </button>
        {url && file.kind !== "video" && (
          <div className="hidden sm:flex items-center gap-1 bg-black/50 backdrop-blur-sm rounded-full p-1">
            {zoom.zoomed && (
              <span className="text-ui-xs text-white/80 px-2 tabular-nums select-none">
                {Math.round(zoom.scale * 100)}%
              </span>
            )}
            <ZoomButton label={t("studio.lbZoomOut")} onClick={() => zoom.zoomOut()} disabled={!zoom.zoomed}>
              <path d="M4.5 7h5M11 11l3 3" />
            </ZoomButton>
            <ZoomButton label={t("studio.lbZoomIn")} onClick={() => zoom.zoomIn()}>
              <path d="M4.5 7h5M7 4.5v5M11 11l3 3" />
            </ZoomButton>
            {zoom.zoomed && (
              <button
                onClick={() => zoom.reset()}
                className="h-8 px-2.5 rounded-full hover:bg-white/10 text-ui-xs text-white/90 transition-colors duration-motion"
                aria-label={t("studio.lbActualSize")}
              >
                1:1
              </button>
            )}
          </div>
        )}
      </div>

      {/* Unten: Tags, Dateiname, Galerie, Eckdaten. Dunkle Tokens erzwungen,
          weil die Leiste immer über Schwarz liegt. */}
      <div className="lumio-force-dark absolute bottom-3 inset-x-0 z-30 flex flex-col items-center gap-2 px-4 pointer-events-none">
        <div
          className="pointer-events-auto max-w-[92vw] flex items-center gap-2 bg-black/60 backdrop-blur-sm rounded-full pl-3 pr-2 py-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          <TagIcon />
          <TagPicker
            current={file.tags}
            allowCreate
            placement="top"
            onAssign={async (tagId, tag) => {
              await api.assignTagToFile(file.id, tagId);
              if (tag && !file.tags.some((x) => x.id === tag.id)) {
                onTagsChange(file.id, [...file.tags, { id: tag.id, name: tag.name, color: tag.color }]);
              }
            }}
            onRemove={async (tagId) => {
              await api.removeTagFromFile(file.id, tagId);
              onTagsChange(file.id, file.tags.filter((x) => x.id !== tagId));
            }}
          />
        </div>
        <div className="pointer-events-auto text-center max-w-[90vw]">
          <div className="text-white/90 text-ui truncate">{file.filename}</div>
          <div className="text-white/55 text-ui-xs flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 mt-0.5">
            <Link
              href={`/studio/${file.gallery.id}`}
              className="inline-flex items-center gap-1 text-white/80 hover:text-white underline-offset-2 hover:underline"
            >
              {file.gallery.title}
              <span aria-hidden>↗</span>
            </Link>
            {meta.map((m) => (
              <span key={m as string} className="tabular-nums">
                · {m}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

function NoPreview() {
  const t = useT();
  return (
    <div className="text-white/50 text-ui px-12 py-24">
      {t("annotation.studioDetail.noPreview")}
    </div>
  );
}

function NavButton({
  side,
  label,
  onClick,
  children,
}: {
  side: "left" | "right";
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      aria-label={label}
      className={`absolute ${side === "left" ? "left-2 sm:left-4" : "right-2 sm:right-4"} top-1/2 -translate-y-1/2 z-20 h-10 w-10 flex items-center justify-center rounded-full bg-black/50 hover:bg-black/70 backdrop-blur-sm text-white/90 transition-colors text-2xl leading-none`}
    >
      {children}
    </button>
  );
}

function ZoomButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className="w-8 h-8 rounded-full hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed text-white/90 flex items-center justify-center transition-colors duration-motion"
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden>
        <circle cx="7" cy="7" r="5" />
        {children}
      </svg>
    </button>
  );
}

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
