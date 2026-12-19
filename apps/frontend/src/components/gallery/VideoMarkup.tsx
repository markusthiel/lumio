"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  VideoPlayer,
  type VideoPlayerHandle,
  type SpriteSheet,
} from "./VideoPlayer";
import {
  AnnotationOverlay,
  AnnotationToolbar,
  extractVideoMarkers,
  formatMarkTime,
  type AnnotationTool,
  type AnnotationColor,
} from "@/components/annotation/AnnotationOverlay";
import {
  emptyDraft,
  PencilIcon,
  type MarkupDraft,
} from "@/components/annotation/MarkupComments";
import { useT } from "@/lib/i18n";

/**
 * VideoMarkup — annotierbarer Video-Player. Gemeinsam genutzt von der
 * Kundengalerie und dem Studio-Proofing.
 *
 * Markierungen sind zeitverankert (Sekunde `t`) und werden als
 * version-2-AnnotationData an einem Comment gespeichert.
 *
 * Der Entwurf (`draft`) gehört dem Parent: „Markieren" pausiert das
 * Video, friert die Sekunde ein und legt über `onDraftChange` einen
 * Entwurf an. Gezeichnet wird hier, Text + Speichern passieren in der
 * Entwurfskarte der Kommentarleiste (MarkupDraftCard). So laufen Foto
 * und Video gleich ab.
 */

type CommentLike = {
  id: string;
  annotation?: unknown;
  authorIsStudio?: boolean;
  body?: string;
};

const TICK_COLOR = {
  customer: "#38bdf8", // sky
  studio: "#f59e0b", // amber
};

// Eine Markierung wird nur sichtbar, wenn die aktuelle Zeit innerhalb
// dieses Fensters (Sekunden) um ihren Zeitpunkt liegt.
const MARKER_WINDOW = 0.5;

export function VideoMarkup({
  src,
  poster,
  sprite,
  srcType,
  className,
  comments,
  canAnnotate,
  author,
  draft,
  onDraftChange,
  focus,
}: {
  src: string;
  poster?: string | null;
  sprite?: SpriteSheet | null;
  srcType?: "hls" | "mp4";
  className?: string;
  comments: CommentLike[] | null;
  canAnnotate: boolean;
  author: "customer" | "studio";
  /** Laufender Entwurf. Nur einer mit `t !== null` gilt als Video-Entwurf. */
  draft: MarkupDraft | null;
  onDraftChange: (d: MarkupDraft | null) => void;
  /** Aus der Kommentarleiste angesprungene Markierung. `n` ändert sich
   *  bei jedem Klick, damit auch ein erneuter Klick wieder springt. */
  focus?: { id: string; n: number } | null;
}) {
  const t = useT();
  const playerRef = useRef<VideoPlayerHandle | null>(null);

  const markers = useMemo(() => extractVideoMarkers(comments), [comments]);

  const [tool, setTool] = useState<AnnotationTool | null>("freehand");
  const [color, setColor] = useState<AnnotationColor>("red");
  const [current, setCurrent] = useState(0);
  const [highlightId, setHighlightId] = useState<string | null>(null);

  const markT = draft && draft.t !== null ? draft.t : null;
  const drawing = markT !== null;

  // Sichtbar = ALLE Marker im Fenster um die aktuelle Sekunde (mehrere
  // Markierungen an derselben Sekunde sind erlaubt).
  const refT = markT ?? current;
  const visibleMarkers = markers.filter(
    (m) => Math.abs(m.t - refT) <= MARKER_WINDOW
  );
  const activeMarker =
    visibleMarkers.find((m) => m.id === highlightId) ??
    visibleMarkers.reduce<(typeof markers)[number] | null>(
      (best, m) =>
        !best || Math.abs(m.t - refT) < Math.abs(best.t - refT) ? m : best,
      null
    );

  useEffect(() => {
    if (!highlightId) return;
    const id = setTimeout(() => setHighlightId(null), 4000);
    return () => clearTimeout(id);
  }, [highlightId]);

  // Sprung aus der Kommentarleiste: Sekunde anfahren, pausieren,
  // Markierung hervorheben.
  useEffect(() => {
    if (!focus) return;
    const m = markers.find((x) => x.id === focus.id);
    const p = playerRef.current;
    if (!m || !p) return;
    p.pause();
    p.seekTo(m.t);
    setCurrent(m.t);
    setHighlightId(m.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.n]);

  function startMarking() {
    const p = playerRef.current;
    if (!p) return;
    p.pause();
    setTool("freehand");
    onDraftChange(emptyDraft(p.getCurrentTime()));
  }

  function onMarkerClick(id: string) {
    playerRef.current?.pause();
    setHighlightId(id);
  }

  let overlay: React.ReactNode = undefined;
  if (drawing && draft) {
    overlay = (
      <AnnotationOverlay
        existing={visibleMarkers.flatMap((m) => m.strokes)}
        value={draft.strokes}
        onChange={(strokes) => onDraftChange({ ...draft, strokes })}
        author={author}
        tool={tool}
        color={color}
        dimExisting
      />
    );
  } else if (visibleMarkers.length > 0) {
    overlay = (
      <AnnotationOverlay
        existing={visibleMarkers.flatMap((m) => m.strokes)}
        author={null}
        tool={null}
        color="red"
        highlightGroup={
          visibleMarkers.length > 1 &&
          visibleMarkers.some((m) => m.id === highlightId)
            ? highlightId
            : null
        }
      />
    );
  }

  const tickMarkers = markers.map((m) => ({
    id: m.id,
    t: m.t,
    color: m.authorIsStudio ? TICK_COLOR.studio : TICK_COLOR.customer,
  }));

  return (
    <div className={`relative flex flex-col ${className ?? ""}`}>
      <VideoPlayer
        ref={playerRef}
        src={src}
        poster={poster}
        sprite={sprite}
        srcType={srcType}
        className="w-full"
        markers={tickMarkers}
        activeMarkerId={activeMarker?.id ?? null}
        onMarkerClick={onMarkerClick}
        onTimeUpdate={setCurrent}
        overlay={overlay}
        overlayInteractive={drawing}
      />

      {canAnnotate && (
        <div className="absolute top-2 left-1/2 -translate-x-1/2 z-20 flex flex-col items-center gap-2">
          {!drawing || !draft ? (
            <button
              type="button"
              onClick={startMarking}
              className="h-8 px-3 rounded-full bg-black/65 backdrop-blur text-white text-ui-xs inline-flex items-center gap-1.5 hover:bg-black/80 transition-colors duration-motion"
            >
              <PencilIcon />
              {t("annotation.videoMarkup.annotate")}
            </button>
          ) : (
            <>
              <AnnotationToolbar
                tool={tool}
                setTool={setTool}
                color={color}
                setColor={setColor}
                hasMine={draft.strokes.length > 0}
                onUndo={() =>
                  onDraftChange({ ...draft, strokes: draft.strokes.slice(0, -1) })
                }
                onClear={() => onDraftChange({ ...draft, strokes: [] })}
              />
              <span className="text-ui-xs text-white/85 font-mono bg-black/65 backdrop-blur rounded-full px-3 py-1">
                {t("annotation.videoMarkup.at", { time: formatMarkTime(markT!) })}
              </span>
            </>
          )}
        </div>
      )}

      {/* Beschriftungen der sichtbaren Marker (zeitgebunden). */}
      {visibleMarkers.length > 0 && !drawing && (
        <div className="absolute top-14 left-1/2 -translate-x-1/2 z-10 flex flex-col items-center gap-1 max-w-[90%] pointer-events-none">
          {visibleMarkers.map((m) => (
            <div
              key={m.id}
              className={`flex items-center gap-2 backdrop-blur rounded-full px-3 py-1 max-w-full ${
                m.id === highlightId
                  ? "bg-black/85 ring-1 ring-white/70"
                  : "bg-black/70"
              }`}
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{
                  background: m.authorIsStudio
                    ? TICK_COLOR.studio
                    : TICK_COLOR.customer,
                }}
              />
              <span className="text-ui-xs text-white/70 font-mono shrink-0">
                {formatMarkTime(m.t)}
              </span>
              {m.body && (
                <span className="text-ui-xs text-white/90 truncate">
                  {m.body}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
