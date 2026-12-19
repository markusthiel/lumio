"use client";

/**
 * AnnotationOverlay — SVG-basiertes Zeichen-Overlay auf einem Bild.
 *
 * Zwei Werkzeuge:
 *   - freehand: einfache Stift-Linie, Punkte werden als polyline gerendert
 *   - arrow:    gerade Linie mit Pfeilspitze am Ende
 *
 * Drei Farben (rot, gelb, grün) — semantisch frei nutzbar; Kunde
 * benutzt typisch rot=weg, gelb=überlegen, grün=top.
 *
 * Optische Trennung Kunde-vs-Studio: durchgezogen vs. gestrichelt.
 * Das Author-Bit kommt von außen, der Renderer macht den Stil-Switch.
 *
 * Koordinaten: normalisiert auf [0..1] der Bildfläche. Wir kennen die
 * Display-Größe nicht (Lightbox-Container, Proofing-Tab-Container,
 * Mobile/Desktop), aber die Bild-Dimensionen sind in den File-Daten.
 * Speichert man so kann jeder Viewer wieder skalieren ohne Verluste.
 *
 * SVG statt Canvas:
 *   - Einfach zu animieren (cursor-tracking)
 *   - DOM-strokes sind individuell adressierbar (Undo, Löschen)
 *   - Auflösungsunabhängig, kein Pixel-Aliasing
 *   - Toolchain-frei
 */

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";

export type AnnotationColor = "red" | "yellow" | "green";
export type AnnotationTool = "freehand" | "arrow";

/** Ein einzelner Pfeil ODER eine Frei-Hand-Linie. Strokes sind das,
 *  was geschickt + persistiert wird. */
export type AnnotationStroke =
  | {
      kind: "freehand";
      color: AnnotationColor;
      author?: "customer" | "studio";
      /** Nur zur Laufzeit: ID des Comments, aus dem der Stroke stammt.
       *  Wird nicht persistiert; dient dem Hervorheben aus der
       *  Kommentarleiste heraus. */
      group?: string;
      /** Punkte als [x, y]-Tupel, normalisiert auf [0..1]. Mindestens
       *  2 Punkte, sonst wird der Stroke verworfen. */
      points: Array<[number, number]>;
    }
  | {
      kind: "arrow";
      color: AnnotationColor;
      author?: "customer" | "studio";
      group?: string;
      from: [number, number];
      to: [number, number];
    };

export interface AnnotationData {
  /** version 1 = Bild-Annotation (immer sichtbar). version 2 = Video-
   *  Markierung, zeitlich an `t` (Sekunde) verankert. */
  version: 1 | 2;
  strokes: AnnotationStroke[];
  /** Nur bei Video (version 2): Sekunde im Video, an der die Markierung
   *  sitzt. Bei Bildern weggelassen. */
  t?: number;
}

/** Eine aus einem Comment extrahierte Video-Markierung (version 2). */
export interface VideoMarker {
  id: string;
  t: number;
  authorIsStudio: boolean;
  body: string;
  strokes: AnnotationStroke[];
}

/** Filtert aus einer Comment-Liste die zeitverankerten Video-Markierungen
 *  (version 2) heraus, getaggt nach Autor, sortiert nach Zeit. Comments
 *  ohne `t` (Bild-Annotationen) werden ignoriert. */
export function extractVideoMarkers(
  comments:
    | Array<{
        id: string;
        annotation?: unknown;
        authorIsStudio?: boolean;
        body?: string;
      }>
    | null
    | undefined
): VideoMarker[] {
  if (!comments) return [];
  const out: VideoMarker[] = [];
  for (const c of comments) {
    const data = c.annotation as AnnotationData | null | undefined;
    if (
      !data ||
      data.version !== 2 ||
      typeof data.t !== "number" ||
      !Array.isArray(data.strokes)
    )
      continue;
    const author: "customer" | "studio" = c.authorIsStudio
      ? "studio"
      : "customer";
    out.push({
      id: c.id,
      t: data.t,
      authorIsStudio: !!c.authorIsStudio,
      body: c.body ?? "",
      strokes: data.strokes.map((s) => ({ ...s, author, group: c.id })),
    });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/** Sammelt die Bild-Annotationen (version 1) aller Comments in eine
 *  flache Stroke-Liste, getaggt nach Autor und Comment-ID (`group`). */
export function extractImageStrokes(
  comments:
    | Array<{ id: string; annotation?: unknown; authorIsStudio?: boolean }>
    | null
    | undefined
): AnnotationStroke[] {
  if (!comments) return [];
  const out: AnnotationStroke[] = [];
  for (const c of comments) {
    const data = c.annotation as AnnotationData | null | undefined;
    if (!data || data.version !== 1 || !Array.isArray(data.strokes)) continue;
    const author: "customer" | "studio" = c.authorIsStudio
      ? "studio"
      : "customer";
    for (const s of data.strokes) out.push({ ...s, author, group: c.id });
  }
  return out;
}

/** Hat dieser Comment eine (nicht-leere) Markierung? Liefert bei Video-
 *  Markierungen zusätzlich die Sekunde. */
export function annotationInfo(
  annotation: unknown
): { kind: "image" } | { kind: "video"; t: number } | null {
  const data = annotation as AnnotationData | null | undefined;
  if (!data || typeof data !== "object" || !Array.isArray(data.strokes))
    return null;
  if (data.version === 2 && typeof data.t === "number")
    return { kind: "video", t: data.t };
  if (data.version === 1 && data.strokes.length > 0) return { kind: "image" };
  return null;
}

/** m:ss für Video-Zeitpunkte. */
export function formatMarkTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, "0")}`;
}

/** Hex-Farben pro Annotation-Color. Bewusst kräftig, weil sie auf
 *  Foto-Hintergrund lesbar bleiben müssen. Mit dunklem Stroke-Halo
 *  für Lesbarkeit auf hellen Bildflächen. */
const COLOR_MAP: Record<AnnotationColor, string> = {
  red: "#ef4444",
  yellow: "#fbbf24",
  green: "#22c55e",
};

// Die Strokes verwenden vector-effect="non-scaling-stroke", damit die
// Linienbreite konstant in Display-Pixeln bleibt unabhängig von der
// Bild-Größe. Der Wert ist daher in REAL PIXELS, nicht in viewBox-
// Einheiten. 4 Pixel ist eine gut sichtbare Bleistift-Linie ohne zu
// breit zu werden. Halo: 7px (1.6× Faktor), kontrastiert dezent ohne
// die Farbe zu überdecken.
const STROKE_WIDTH = 4;
const STROKE_HALO_WIDTH = 7;

interface Props {
  /** Existierende, persistierte Strokes — werden gerendert aber sind
   *  read-only. Eigene Edits kommen ins separate `value`-Array.
   *  Dieser Split macht es möglich dass Kunde + Studio gleichzeitig
   *  ein Bild annotieren ohne dass einer das andere kaputt macht. */
  existing?: AnnotationStroke[];

  /** Editierbare Strokes — UNCONTROLLED während des Zeichnens, der
   *  Wert kommt am Ende eines Strokes via onCommit nach außen. */
  value?: AnnotationStroke[];
  onChange?: (next: AnnotationStroke[]) => void;

  /** Wer zeichnet gerade. Bestimmt den Linien-Stil (durchgezogen
   *  für customer, gestrichelt für studio). Wenn null → read-only. */
  author: "customer" | "studio" | null;

  /** Aktiv-Werkzeug + Farbe. null/null → Pan-Modus, keine Eingaben. */
  tool: AnnotationTool | null;
  color: AnnotationColor;

  /** Optionaler CSS-Skalierungsfaktor des Vorfahren-Elements (z. B.
   *  beim Lightbox-Zoom). Wird genutzt um die Strichbreite mit-skalieren
   *  zu lassen — sonst bleiben Striche dank `non-scaling-stroke` bei
   *  konstanter Display-Pixel-Breite und wirken im stark gezoomten Bild
   *  unangenehm dünn. Wir nutzen sqrt(scale) als gedämpfte Skalierung:
   *  bei 4× Zoom werden Striche nur 2× dicker, bei 9× nur 3× — das
   *  fühlt sich "natürlich mit-gezoomt" an, ohne dass die Markierungen
   *  bei Extremzoom absurd fett werden und das Bild verdecken.
   *  Default 1 (kein Skalieren) hält das bisherige Verhalten an allen
   *  anderen Verwendungsstellen (Studio-Proofing-Detail) unverändert. */
  displayScale?: number;

  /** Comment-ID, deren Strokes hervorgehoben werden (aus der
   *  Kommentarleiste angesprungen). Alle anderen Strokes werden dann
   *  abgedimmt. null/undefined → alles normal. */
  highlightGroup?: string | null;
}

export function AnnotationOverlay({
  existing,
  value,
  onChange,
  author,
  tool,
  color,
  displayScale = 1,
  highlightGroup = null,
}: Props) {
  const svgRef = useRef<SVGSVGElement>(null);

  // Effektive Strichbreite. sqrt-Dämpfung — siehe Kommentar bei
  // displayScale-Prop. Math.max gegen 1, falls jemand displayScale=0
  // reinreicht (würde Striche unsichtbar machen).
  const swFactor = Math.sqrt(Math.max(1, displayScale));
  const sw = STROKE_WIDTH * swFactor;
  const swHalo = STROKE_HALO_WIDTH * swFactor;

  // Aktiver Draw-Stroke (Frei-Hand: wächst, Pfeil: Start+End)
  const [drawing, setDrawing] = useState<
    | { kind: "freehand"; points: Array<[number, number]> }
    | { kind: "arrow"; from: [number, number]; to: [number, number] }
    | null
  >(null);

  const readonly = author === null || tool === null || !onChange;

  /** Konvertiert ein Pointer-Event in [0..1]-Koordinaten relativ zur SVG. */
  function pointFromEvent(
    e: React.PointerEvent<SVGSVGElement>
  ): [number, number] {
    const svg = svgRef.current;
    if (!svg) return [0, 0];
    const r = svg.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const y = (e.clientY - r.top) / r.height;
    return [Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))];
  }

  function onPointerDown(e: React.PointerEvent<SVGSVGElement>) {
    if (readonly || !tool) return;
    e.preventDefault();
    // Pointer auf das SVG selbst capturen — wenn auf ein Kind-Element
    // (path/line) geklickt wird, würde setPointerCapture auf dem Kind
    // dazu führen dass die Move-Events das Kind als Target tragen, was
    // pointFromEvent durcheinanderbringt. SVG ist immer das richtige
    // Capture-Target weil pointFromEvent gegen die SVG-Bounding-Box
    // rechnet.
    const svg = svgRef.current;
    if (svg) {
      try {
        svg.setPointerCapture(e.pointerId);
      } catch {
        /* manche Browser scheitern beim Capture wenn der Pointer
         * bereits oben anders gecaptured wurde — egal, wir verlieren
         * dann nur die Capture-Eigenschaft, das Zeichnen geht trotzdem */
      }
    }
    const p = pointFromEvent(e);
    if (tool === "freehand") {
      setDrawing({ kind: "freehand", points: [p] });
    } else {
      setDrawing({ kind: "arrow", from: p, to: p });
    }
  }

  function onPointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (!drawing) return;
    const p = pointFromEvent(e);
    if (drawing.kind === "freehand") {
      // Einfacher Distanz-Filter — keine Punkte näher als 0.003 dran.
      // Sonst werden die Strokes riesig und das JSON teuer.
      const last = drawing.points[drawing.points.length - 1];
      const dx = p[0] - last[0];
      const dy = p[1] - last[1];
      if (dx * dx + dy * dy < 0.003 * 0.003) return;
      setDrawing({ kind: "freehand", points: [...drawing.points, p] });
    } else {
      setDrawing({ kind: "arrow", from: drawing.from, to: p });
    }
  }

  function onPointerUp(e: React.PointerEvent<SVGSVGElement>) {
    const svg = svgRef.current;
    if (svg && svg.hasPointerCapture?.(e.pointerId)) {
      try {
        svg.releasePointerCapture(e.pointerId);
      } catch {
        /* nicht kritisch */
      }
    }
    if (!drawing || !author || !onChange) {
      setDrawing(null);
      return;
    }

    // Stroke nur commiten wenn er substantiell ist — kurze Mini-
    // Wackler beim Klick sollen keine 1-Punkt-Stroke produzieren.
    let stroke: AnnotationStroke | null = null;
    if (drawing.kind === "freehand") {
      if (drawing.points.length >= 2) {
        stroke = {
          kind: "freehand",
          color,
          author,
          points: drawing.points,
        };
      }
    } else {
      const [fx, fy] = drawing.from;
      const [tx, ty] = drawing.to;
      const dx = tx - fx;
      const dy = ty - fy;
      // Pfeil mind. 2 % der Bildlänge sein lassen, sonst war's ein Klick.
      if (dx * dx + dy * dy >= 0.02 * 0.02) {
        stroke = {
          kind: "arrow",
          color,
          author,
          from: drawing.from,
          to: drawing.to,
        };
      }
    }
    if (stroke) onChange([...(value ?? []), stroke]);
    setDrawing(null);
  }

  // Beim Verlassen des SVG ohne PointerUp: trotzdem committen
  function onPointerCancel() {
    setDrawing(null);
  }

  const allRendered: Array<AnnotationStroke & { _idx: number }> = [
    ...(existing ?? []).map((s, i) => ({ ...s, _idx: i })),
    ...(value ?? []).map((s, i) => ({ ...s, _idx: 1000 + i })),
  ];

  // Cursor-Style: crosshair während Tool aktiv, sonst default.
  const cursor = readonly ? "default" : "crosshair";

  return (
    <svg
      ref={svgRef}
      viewBox="0 0 1 1"
      preserveAspectRatio="none"
      className="absolute inset-0 w-full h-full"
      style={{
        cursor,
        touchAction: "none",
        // Im Readonly-Modus (nur Anzeige, z.B. Marker-Overlay über einem
        // Video) darf das Overlay KEINE Pointer-Events fangen — sonst
        // blockiert die Hit-Box unten (rect pointerEvents="all") die
        // nativen Video-Controls / Pan-Zoom darunter. pointer-events am
        // SVG schaltet alle Kinder mit ab.
        pointerEvents: readonly ? "none" : undefined,
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      {/* KRITISCH: ein unsichtbares Rechteck als Pointer-Event-Target
          über die gesamte SVG-Fläche. SVG-Root-Elemente selbst sind
          per W3C-Spec niemals Hit-Test-Target — ohne gemaltes Element
          unter dem Pointer feuert KEIN pointerdown auf dem SVG.
          Cursor: crosshair zeigt zwar (CSS-Hover funktioniert ohne
          Hit-Test), aber Klicks gehen durch das SVG hindurch zum
          darunterliegenden <img>. Mit diesem fill='transparent'-Rect
          haben wir eine vollflächige Hit-Box, an der die Pointer-
          Events ankommen. Events bubblen zum SVG hoch wo die React-
          Handler hängen. */}
      <rect
        x="0"
        y="0"
        width="1"
        height="1"
        fill="transparent"
        pointerEvents={readonly ? "none" : "all"}
      />
      {/* Pfeilspitzen-Definitionen pro Farbe. Wir verwenden ein
          orientiertes Marker-Element, damit die Spitze immer auf
          das Pfeil-Ende zeigt unabhängig von der Pfeil-Richtung. */}
      <defs>
        {(["red", "yellow", "green"] as const).map((c) => (
          <marker
            key={c}
            id={`lumio-arrow-${c}`}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
            markerUnits="strokeWidth"
          >
            <path d="M0,0 L10,5 L0,10 z" fill={COLOR_MAP[c]} />
          </marker>
        ))}
      </defs>

      {/* Persistierte + neue Strokes */}
      {allRendered.map((s) => {
        const stroke = COLOR_MAP[s.color];
        // strokeDasharray in Pixel-Einheiten (passend zu non-scaling-stroke).
        // 8 Pixel Strich / 5 Pixel Lücke = gut sichtbares Gestrichelt.
        const dash = s.author === "studio" ? "8 5" : undefined;
        // Hervorhebung aus der Kommentarleiste: die angesprungene
        // Markierung bekommt einen pulsierenden weißen Schein, alle
        // anderen werden abgedimmt.
        const hl = !!highlightGroup && s.group === highlightGroup;
        const dim = !!highlightGroup && !hl;
        const gProps = {
          opacity: dim ? 0.2 : 1,
          className: hl ? "animate-pulse" : undefined,
        };
        if (s.kind === "freehand") {
          const d = strokeToPath(s.points);
          return (
            <g key={s._idx} {...gProps}>
              {hl && (
                <path
                  d={d}
                  fill="none"
                  stroke="rgba(255,255,255,0.9)"
                  strokeWidth={swHalo * 2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {/* Halo für Lesbarkeit auf hellen Bildflächen */}
              <path
                d={d}
                fill="none"
                stroke="rgba(0,0,0,0.35)"
                strokeWidth={swHalo}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={d}
                fill="none"
                stroke={stroke}
                strokeWidth={sw}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={dash}
                vectorEffect="non-scaling-stroke"
              />
            </g>
          );
        }
        return (
          <g key={s._idx} {...gProps}>
            {hl && (
              <line
                x1={s.from[0]}
                y1={s.from[1]}
                x2={s.to[0]}
                y2={s.to[1]}
                stroke="rgba(255,255,255,0.9)"
                strokeWidth={swHalo * 2.2}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            )}
            <line
              x1={s.from[0]}
              y1={s.from[1]}
              x2={s.to[0]}
              y2={s.to[1]}
              stroke="rgba(0,0,0,0.35)"
              strokeWidth={swHalo}
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <line
              x1={s.from[0]}
              y1={s.from[1]}
              x2={s.to[0]}
              y2={s.to[1]}
              stroke={stroke}
              strokeWidth={sw}
              strokeLinecap="round"
              strokeDasharray={dash}
              markerEnd={`url(#lumio-arrow-${s.color})`}
              vectorEffect="non-scaling-stroke"
            />
          </g>
        );
      })}

      {/* Live-Preview des aktuellen Strokes (während die Maus runter ist) */}
      {drawing && drawing.kind === "freehand" && drawing.points.length > 0 && (
        <path
          d={strokeToPath(drawing.points)}
          fill="none"
          stroke={COLOR_MAP[color]}
          strokeWidth={sw}
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
          opacity={0.85}
        />
      )}
      {drawing && drawing.kind === "arrow" && (
        <line
          x1={drawing.from[0]}
          y1={drawing.from[1]}
          x2={drawing.to[0]}
          y2={drawing.to[1]}
          stroke={COLOR_MAP[color]}
          strokeWidth={sw}
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
          markerEnd={`url(#lumio-arrow-${color})`}
          opacity={0.85}
        />
      )}
    </svg>
  );
}

/** Polyline mit gerundeten Ecken via quadratischen Beziers durch die
 *  Punkt-Mittelpunkte. Liefert glattere Frei-Hand-Linien als pures
 *  polyline ohne Performance-Aufwand. */
function strokeToPath(points: Array<[number, number]>): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0][0]} ${points[0][1]}`;
  if (points.length === 2)
    return `M ${points[0][0]} ${points[0][1]} L ${points[1][0]} ${points[1][1]}`;
  let d = `M ${points[0][0]} ${points[0][1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [cx, cy] = points[i];
    const [nx, ny] = points[i + 1];
    const mx = (cx + nx) / 2;
    const my = (cy + ny) / 2;
    d += ` Q ${cx} ${cy} ${mx} ${my}`;
  }
  const last = points[points.length - 1];
  d += ` L ${last[0]} ${last[1]}`;
  return d;
}

/** Schmaler Tool-Picker-Strip — wird vom Caller über der Lightbox
 *  oder dem Proofing-Image gerendert. Hier weil Tool+Color+Author
 *  hier definiert sind und der Picker exakt diese Begriffe nutzt. */
export function AnnotationToolbar({
  tool,
  setTool,
  color,
  setColor,
  onUndo,
  onClear,
  hasMine,
}: {
  tool: AnnotationTool | null;
  setTool: (t: AnnotationTool | null) => void;
  color: AnnotationColor;
  setColor: (c: AnnotationColor) => void;
  /** Letzten EIGENEN Stroke entfernen. existing-Strokes (vom anderen
   *  Author oder bereits persistiert) bleiben unberührt. */
  onUndo: () => void;
  /** Alle eigenen Strokes löschen. */
  onClear: () => void;
  /** True wenn mind. einer eigener Stroke existiert — sonst sind
   *  Undo/Clear ausgegraut. */
  hasMine: boolean;
}) {
  const t = useT();
  return (
    <div className="inline-flex items-center gap-1 bg-black/60 backdrop-blur rounded-full px-2 py-1.5 text-white">
      {/* Tool */}
      <ToolButton
        active={tool === "freehand"}
        onClick={() => setTool(tool === "freehand" ? null : "freehand")}
        title={t("annotation.freehand")}
        aria-label={t("annotation.freehand")}
      >
        <FreehandIcon />
      </ToolButton>
      <ToolButton
        active={tool === "arrow"}
        onClick={() => setTool(tool === "arrow" ? null : "arrow")}
        title={t("annotation.arrow")}
        aria-label={t("annotation.arrow")}
      >
        <ArrowIcon />
      </ToolButton>

      <span className="w-px h-5 bg-white/20 mx-1" aria-hidden />

      {/* Farben */}
      {(["red", "yellow", "green"] as const).map((c) => (
        <button
          key={c}
          type="button"
          onClick={() => setColor(c)}
          aria-label={t(`annotation.color.${c}`)}
          title={t(`annotation.color.${c}`)}
          className={`w-7 h-7 rounded-full inline-flex items-center justify-center transition-transform duration-motion ${
            color === c ? "scale-110 ring-2 ring-white/80" : "opacity-80 hover:opacity-100"
          }`}
        >
          <span
            className="block w-4 h-4 rounded-full"
            style={{ backgroundColor: COLOR_MAP[c] }}
          />
        </button>
      ))}

      <span className="w-px h-5 bg-white/20 mx-1" aria-hidden />

      <ToolButton
        onClick={onUndo}
        disabled={!hasMine}
        title={t("annotation.undo")}
        aria-label={t("annotation.undo")}
      >
        <UndoIcon />
      </ToolButton>
      <ToolButton
        onClick={onClear}
        disabled={!hasMine}
        title={t("annotation.clear")}
        aria-label={t("annotation.clear")}
      >
        <ClearIcon />
      </ToolButton>
    </div>
  );
}

function ToolButton({
  active,
  disabled,
  onClick,
  title,
  children,
  ...rest
}: {
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  title: string;
  children: React.ReactNode;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "onClick">) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={`w-8 h-8 rounded-full inline-flex items-center justify-center transition-colors duration-motion ${
        disabled
          ? "opacity-30 cursor-not-allowed"
          : active
          ? "bg-white text-black"
          : "hover:bg-white/15"
      }`}
      {...rest}
    >
      {children}
    </button>
  );
}

function FreehandIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 13 Q 4 6, 7 9 T 14 4" />
    </svg>
  );
}
function ArrowIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <line x1="2" y1="13" x2="13" y2="3" />
      <polyline points="8,3 13,3 13,8" />
    </svg>
  );
}
function UndoIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 6 L5 3 M2 6 L5 9 M2 6 H9 a3 3 0 0 1 0 6" />
    </svg>
  );
}
function ClearIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 3 L11 11 M11 3 L3 11" />
    </svg>
  );
}

/** Kleiner Icon-Button in der Kommentarleiste: springt zur Markierung
 *  (Video: zum Zeitpunkt) und hebt sie im Bild hervor. */
export function AnnotationJumpButton({
  onClick,
  label,
  time,
  active,
  tone = "dark",
}: {
  onClick: () => void;
  label: string;
  /** Bei Video-Markierungen: Zeitpunkt, wird neben dem Icon gezeigt. */
  time?: number;
  active?: boolean;
  /** dark = Kunden-Lightbox (weiß auf schwarz), light = Studio-Sidebar. */
  tone?: "dark" | "light";
}) {
  const base =
    tone === "dark"
      ? active
        ? "bg-white text-black"
        : "bg-white/10 text-white/85 hover:bg-white/20"
      : active
      ? "bg-accent text-accent-contrast"
      : "bg-surface-overlay text-ink-secondary hover:text-ink-primary hover:bg-surface-sunken";
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={`inline-flex items-center gap-1 h-6 px-2 rounded-full text-ui-xs transition-colors duration-motion ${base}`}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <circle cx="8" cy="8" r="5.5" />
        <circle cx="8" cy="8" r="1.5" fill="currentColor" />
        <path d="M8 0.5v2M8 13.5v2M0.5 8h2M13.5 8h2" />
      </svg>
      {typeof time === "number" ? (
        <span className="font-mono">{formatMarkTime(time)}</span>
      ) : (
        <span>{label}</span>
      )}
    </button>
  );
}
