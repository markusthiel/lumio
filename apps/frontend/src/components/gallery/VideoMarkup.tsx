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
  type AnnotationStroke,
  type AnnotationTool,
  type AnnotationColor,
} from "@/components/annotation/AnnotationOverlay";
import { useT } from "@/lib/i18n";

/**
 * VideoMarkup — annotierbarer Video-Player. Gemeinsam genutzt von der
 * Kundengalerie und dem Studio-Proofing.
 *
 * Markierungen sind zeitverankert (ein Zeit-Punkt, `t` Sekunden) und
 * werden als version-2-AnnotationData an einem Comment gespeichert.
 * Der Parent entscheidet via `onCreate`, über welche API persistiert
 * wird (Kunde: postComment, Studio: studioPostComment) und lädt danach
 * die Comments neu — die Marker-Ticks aktualisieren sich automatisch.
 *
 * Ablauf: „Markieren" pausiert das Video und friert die aktuelle Sekunde
 * als Marker-Zeit ein → Pfeil/Freihand aufs Standbild → Speichern.
 * Klick auf einen Tick springt dorthin, pausiert und zeigt die
 * Markierung als Overlay.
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
  onCreate,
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
  onCreate: (input: {
    strokes: AnnotationStroke[];
    t: number;
    body: string;
  }) => Promise<void>;
  /** Aus der Kommentarleiste angesprungene Markierung. `n` ändert sich
   *  bei jedem Klick, damit auch ein erneuter Klick auf denselben
   *  Eintrag wieder springt. */
  focus?: { id: string; n: number } | null;
}) {
  const t = useT();
  const playerRef = useRef<VideoPlayerHandle | null>(null);

  const markers = useMemo(() => extractVideoMarkers(comments), [comments]);

  // Draw-State: markT != null ⇒ wir sind im Zeichen-Modus, eingefroren
  // auf dieser Sekunde.
  const [markT, setMarkT] = useState<number | null>(null);
  // Stift als Standard — der häufigste Fall ist „hier einkreisen".
  const [tool, setTool] = useState<AnnotationTool | null>("freehand");
  const [color, setColor] = useState<AnnotationColor>("red");
  const [strokes, setStrokes] = useState<AnnotationStroke[]>([]);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  // Aktuelle Wiedergabezeit — bestimmt, welcher Marker gerade „aktiv" ist.
  const [current, setCurrent] = useState(0);

  const drawing = markT !== null;

  // Hervorgehobene Markierung (aus Kommentarleiste oder Tick-Klick).
  const [highlightId, setHighlightId] = useState<string | null>(null);

  // Sichtbare Marker = ALLE innerhalb eines schmalen Fensters um die
  // aktuelle Sekunde. Früher war es nur der nächstgelegene — liegen zwei
  // Markierungen auf derselben Sekunde (z. B. erst Pfeil, dann Stift),
  // blieb die zweite unsichtbar. Beim Zeichnen aus.
  const visibleMarkers = drawing
    ? []
    : markers.filter((m) => Math.abs(m.t - current) <= MARKER_WINDOW);
  // Für Tick-Hervorhebung: der hervorgehobene, sonst der nächstgelegene.
  const activeMarker =
    visibleMarkers.find((m) => m.id === highlightId) ??
    visibleMarkers.reduce<(typeof markers)[number] | null>(
      (best, m) =>
        !best || Math.abs(m.t - current) < Math.abs(best.t - current)
          ? m
          : best,
      null
    );

  // Hervorhebung nach ein paar Sekunden automatisch lösen.
  useEffect(() => {
    if (!highlightId) return;
    const id = setTimeout(() => setHighlightId(null), 4000);
    return () => clearTimeout(id);
  }, [highlightId]);

  // Sprung aus der Kommentarleiste: zur Sekunde springen, pausieren,
  // Markierung hervorheben.
  useEffect(() => {
    if (!focus) return;
    const m = markers.find((x) => x.id === focus.id);
    const p = playerRef.current;
    if (!m || !p) return;
    if (markT !== null) cancelMarking();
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
    setMarkT(p.getCurrentTime());
    setTool("freehand");
    setStrokes([]);
    setNote("");
  }

  function cancelMarking() {
    setMarkT(null);
    setStrokes([]);
    setNote("");
  }

  async function save() {
    if (markT === null) return;
    if (strokes.length === 0 && !note.trim()) {
      cancelMarking();
      return;
    }
    setSaving(true);
    try {
      await onCreate({ strokes, t: markT, body: note.trim() });
      cancelMarking();
    } catch {
      /* Fehler werden vom Parent gehandhabt; UI bleibt im Draw-Modus,
       * damit der User nochmal speichern kann. */
    } finally {
      setSaving(false);
    }
  }

  function onMarkerClick(id: string) {
    // VideoPlayer ist bereits zu m.t gesprungen; nur pausieren, damit
    // der Frame (und die Markierung) stehen bleibt.
    playerRef.current?.pause();
    setHighlightId(id);
  }

  // Welches Overlay liegt über dem Frame?
  let overlay: React.ReactNode = undefined;
  if (drawing) {
    overlay = (
      <AnnotationOverlay
        value={strokes}
        onChange={setStrokes}
        author={author}
        tool={tool}
        color={color}
      />
    );
  } else if (visibleMarkers.length > 0) {
    const hl =
      highlightId && visibleMarkers.some((m) => m.id === highlightId)
        ? highlightId
        : null;
    overlay = (
      <AnnotationOverlay
        existing={visibleMarkers.flatMap((m) => m.strokes)}
        author={null}
        tool={null}
        color="red"
        highlightGroup={visibleMarkers.length > 1 ? hl : null}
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

      {/* Steuerleiste oben über dem Video */}
      {canAnnotate && (
        <div className="absolute top-2 left-1/2 -translate-x-1/2 z-20 flex flex-col items-center gap-2">
          {!drawing ? (
            <button
              type="button"
              onClick={startMarking}
              className="h-8 px-3 rounded-full bg-black/65 backdrop-blur text-white text-ui-xs inline-flex items-center gap-1.5 hover:bg-black/80 transition-colors duration-motion"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="2" y1="13" x2="13" y2="3" />
                <polyline points="8,3 13,3 13,8" />
              </svg>
              {t("annotation.videoMarkup.annotate")}
            </button>
          ) : (
            <>
              <AnnotationToolbar
                tool={tool}
                setTool={setTool}
                color={color}
                setColor={setColor}
                hasMine={strokes.length > 0}
                onUndo={() => setStrokes((arr) => arr.slice(0, -1))}
                onClear={() => setStrokes([])}
              />
              <div className="flex items-center gap-1.5 bg-black/65 backdrop-blur rounded-full px-2 py-1.5">
                <span className="text-ui-xs text-white/80 font-mono px-1 whitespace-nowrap">
                  {t("annotation.videoMarkup.at", {
                    time: formatTime(markT ?? 0),
                  })}
                </span>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={t("annotation.videoMarkup.notePlaceholder")}
                  maxLength={5000}
                  className="w-40 sm:w-52 bg-white/10 text-white text-ui-xs placeholder:text-white/40 rounded px-2 py-1 focus:outline-none focus:bg-white/15"
                />
                <button
                  type="button"
                  onClick={cancelMarking}
                  className="h-7 px-2.5 rounded-full text-ui-xs text-white/80 hover:bg-white/15 transition-colors duration-motion"
                >
                  {t("annotation.videoMarkup.cancel")}
                </button>
                <button
                  type="button"
                  onClick={save}
                  disabled={saving || (strokes.length === 0 && !note.trim())}
                  className="h-7 px-3 rounded-full text-ui-xs bg-white text-black font-medium hover:bg-white/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-motion"
                >
                  {saving
                    ? t("annotation.videoMarkup.saving")
                    : t("annotation.videoMarkup.save")}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Caption des aktiven Markers (zeitgebunden). Sitzt UNTERHALB des
          „Markieren"-Buttons (der ebenfalls oben mittig liegt), damit sich
          beide nicht überlagern. */}
      {visibleMarkers.length > 0 && !drawing && (
        <div className="absolute top-14 left-1/2 -translate-x-1/2 z-10 flex flex-col items-center gap-1 max-w-[90%] pointer-events-none">
          {visibleMarkers.map((m) => (
            <div
              key={m.id}
              className={`flex items-center gap-2 backdrop-blur rounded-full px-3 py-1 max-w-full ${
                m.id === highlightId ? "bg-black/85 ring-1 ring-white/70" : "bg-black/70"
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
                {formatTime(m.t)}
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

const formatTime = formatMarkTime;
