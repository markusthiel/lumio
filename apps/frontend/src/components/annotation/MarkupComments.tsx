"use client";

/**
 * Gemeinsame Bausteine für Markierung + Kommentar (Kundengalerie und
 * Studio, Foto und Video).
 *
 * Ablauf:
 *   „Markieren" → Entwurf (MarkupDraft) entsteht, die Kommentarleiste
 *   zeigt dafür eine Entwurfskarte mit Textfeld. Zeichnen + optional
 *   Text, dann „Speichern" → EIN Kommentar mit Zeichnung und Text.
 *   Gespeicherte Kommentare mit Zeichnung tragen ein Pinsel-Icon; ein
 *   Klick darauf hebt genau diese Zeichnung hervor.
 */

import { useEffect, useRef } from "react";
import { useT } from "@/lib/i18n";
import {
  formatMarkTime,
  type AnnotationData,
  type AnnotationStroke,
} from "./AnnotationOverlay";

export interface MarkupDraft {
  /** Video: Sekunde der Markierung. Foto: null. */
  t: number | null;
  strokes: AnnotationStroke[];
  text: string;
}

export function emptyDraft(t: number | null = null): MarkupDraft {
  return { t, strokes: [], text: "" };
}

/** Hat der Entwurf etwas, das sich zu speichern lohnt? */
export function draftHasContent(d: MarkupDraft | null): boolean {
  if (!d) return false;
  return d.strokes.length > 0 || d.text.trim().length > 0;
}

/** Entwurf → Payload für postComment / studioPostComment. */
export function draftToCommentInput(d: MarkupDraft): {
  body: string;
  annotation?: AnnotationData;
} {
  const body = d.text.trim();
  // Striche ohne `group`/`author` speichern — das sind Laufzeit-Tags.
  const strokes = d.strokes.map(({ group: _g, author: _a, ...s }) => s) as AnnotationStroke[];
  if (d.t !== null) return { body, annotation: { version: 2, strokes, t: d.t } };
  if (strokes.length > 0) return { body, annotation: { version: 1, strokes } };
  return { body };
}

export function PencilIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M11.2 2.3a1.6 1.6 0 0 1 2.3 2.3L5.3 12.8 2.2 13.8l1-3.1z" />
      <path d="M9.8 3.7l2.5 2.5" />
    </svg>
  );
}

type Tone = "dark" | "light";

/** Pinsel-Button an einem gespeicherten Kommentar mit Zeichnung. */
export function CommentMarkButton({
  onClick,
  active,
  time,
  tone,
}: {
  onClick: () => void;
  active: boolean;
  /** Video-Markierung: Sekunde, wird neben dem Pinsel angezeigt. */
  time?: number;
  tone: Tone;
}) {
  const t = useT();
  const cls =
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
      title={t("annotation.jumpTo")}
      aria-label={t("annotation.jumpTo")}
      aria-pressed={active}
      className={`shrink-0 inline-flex items-center gap-1 h-7 px-2 rounded-full text-ui-xs transition-colors duration-motion ${cls}`}
    >
      <PencilIcon />
      {typeof time === "number" && (
        <span className="font-mono">{formatMarkTime(time)}</span>
      )}
    </button>
  );
}

/**
 * Ein Eintrag in der Kommentarleiste. Rahmen leuchtet kurz auf, wenn er
 * gerade gespeichert wurde (`flash`) oder seine Zeichnung hervorgehoben
 * ist (`active`).
 */
export function CommentCard({
  tone,
  author,
  isStudio,
  studioBadge,
  date,
  body,
  mark,
  active,
  flash,
  onMarkClick,
}: {
  tone: Tone;
  author: string;
  isStudio: boolean;
  studioBadge?: string;
  date?: string;
  body: string;
  mark: { kind: "image" } | { kind: "video"; t: number } | null;
  active: boolean;
  flash: boolean;
  onMarkClick: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (flash) ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [flash]);
  const ring =
    active || flash
      ? tone === "dark"
        ? "ring-1 ring-white/70"
        : "ring-1 ring-accent"
      : "";
  const box =
    tone === "dark"
      ? "bg-white/5 border border-white/10 text-white"
      : isStudio
      ? "bg-accent/10 border border-accent/30"
      : "bg-surface-sunken border border-line-subtle";
  return (
    <div ref={ref} className={`rounded p-3 transition-shadow duration-motion ${box} ${ring}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className={`text-ui-xs font-medium truncate ${tone === "dark" ? "text-white/70" : "text-ink-primary"}`}>
            {author}
            {isStudio && studioBadge && (
              <span className="ml-1.5 text-[10px] bg-brand-accent/30 text-brand-accent px-1.5 py-0.5 rounded-xs">
                {studioBadge}
              </span>
            )}
          </div>
          {date && (
            <div className={`text-ui-xs ${tone === "dark" ? "text-white/40" : "text-ink-tertiary"}`}>
              {date}
            </div>
          )}
        </div>
        {mark && (
          <CommentMarkButton
            tone={tone}
            active={active}
            time={mark.kind === "video" ? mark.t : undefined}
            onClick={onMarkClick}
          />
        )}
      </div>
      {body ? (
        <div className={`mt-1.5 whitespace-pre-wrap leading-relaxed ${tone === "dark" ? "text-ui text-white" : "text-ui-sm text-ink-secondary"}`}>
          {body}
        </div>
      ) : mark ? (
        <div className={`mt-1 text-ui-xs italic ${tone === "dark" ? "text-white/45" : "text-ink-tertiary"}`}>
          {t("annotation.markOnly")}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Entwurfskarte unten in der Kommentarleiste, solange markiert wird.
 * Text + Zeichnung werden zusammen als EIN Kommentar gespeichert.
 */
export function MarkupDraftCard({
  tone,
  draft,
  onText,
  onSave,
  onCancel,
  saving,
  error,
}: {
  tone: Tone;
  draft: MarkupDraft;
  onText: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  saving: boolean;
  error: string | null;
}) {
  const t = useT();
  const n = draft.strokes.length;
  const canSave = !saving && draftHasContent(draft);
  const dark = tone === "dark";
  const status =
    n === 0
      ? t("annotation.draft.drawHint")
      : t(n === 1 ? "annotation.draft.strokes1" : "annotation.draft.strokesN", { n });
  return (
    <div
      className={`rounded p-3 space-y-2 border ${
        dark ? "bg-white/10 border-white/25 text-white" : "bg-surface-raised border-accent/50"
      }`}
    >
      <div className="flex items-center gap-2">
        <span
          className={`inline-flex items-center justify-center w-7 h-7 rounded-full ${
            dark ? "bg-white text-black" : "bg-accent text-accent-contrast"
          }`}
        >
          <PencilIcon />
        </span>
        <div className="min-w-0">
          <div className={`text-ui-xs font-medium ${dark ? "text-white" : "text-ink-primary"}`}>
            {draft.t !== null
              ? t("annotation.draft.titleAt", { time: formatMarkTime(draft.t) })
              : t("annotation.draft.title")}
          </div>
          <div className={`text-ui-xs ${dark ? "text-white/55" : "text-ink-tertiary"}`}>{status}</div>
        </div>
      </div>
      <textarea
        value={draft.text}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canSave) {
            e.preventDefault();
            onSave();
          }
        }}
        placeholder={t("annotation.draft.placeholder")}
        rows={3}
        maxLength={5000}
        className={`w-full rounded p-2 text-ui resize-none focus:outline-none transition-colors duration-motion ${
          dark
            ? "bg-black/30 border border-white/15 text-white placeholder:text-white/40 focus:border-brand-accent"
            : "bg-surface-sunken border border-line-subtle text-ink-primary focus:border-accent"
        }`}
      />
      {error && (
        <div role="alert" className="text-ui-xs text-semantic-danger">
          {error}
        </div>
      )}
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className={`h-8 px-3 rounded text-ui-xs transition-colors duration-motion ${
            dark ? "text-white/75 hover:bg-white/10" : "text-ink-secondary hover:bg-surface-overlay"
          }`}
        >
          {t("annotation.draft.discard")}
        </button>
        <button
          type="button"
          onClick={onSave}
          disabled={!canSave}
          className={`h-8 px-3 rounded text-ui-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-motion ${
            dark ? "bg-brand-accent text-brand-accent-contrast" : "bg-accent text-accent-contrast hover:bg-accent-hover"
          }`}
        >
          {saving ? t("annotation.draft.saving") : t("annotation.draft.save")}
        </button>
      </div>
    </div>
  );
}
