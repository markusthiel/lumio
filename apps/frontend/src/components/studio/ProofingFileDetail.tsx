"use client";

/**
 * ProofingFileDetail — Detail-Ansicht eines einzelnen Files im
 * Studio-Proofing-Tab.
 *
 * Zeigt das große Bild mit allen Annotationen (Customer + Studio)
 * und einer Studio-Editor-Schicht, mit der das Studio eigene
 * Markierungen drauf zeichnen kann. Plus eine Sidebar mit der
 * Comment-Liste.
 *
 * Im Gegensatz zur Customer-Lightbox ist hier:
 *   - author='studio' → Strokes werden gestrichelt gerendert
 *   - Keine Like/Color-UI, kein Slideshow-Button
 *   - Studio sieht IMMER alle Comments (auch Customer-zu-Customer-
 *     Replies, falls die existieren — heute nicht möglich, aber
 *     defensiv designed)
 *   - Speichern explizit via Button, nicht via Auto-Save beim
 *     Wechseln. Studio-Annotationen sind kuratierter, der User
 *     soll bewusst auf "Speichern" drücken.
 *
 * Markieren läuft wie in der Kundengalerie: „Markieren" → Entwurf
 * (Zeichnung + optionaler Text) als Karte in der Kommentarleiste →
 * „Speichern" legt EINEN Kommentar an. Kommentare mit Zeichnung haben
 * ein Pinsel-Icon, das die Zeichnung hervorhebt.
 */

import { useEffect, useRef, useState } from "react";
import {
  api,
  type Comment,
  type GalleryFile,
} from "@/lib/api";
import { useT, useFormat} from "@/lib/i18n";
import { useImageZoom } from "@/lib/useImageZoom";
import { useShowFilenames } from "@/lib/useShowFilenames";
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
  PencilIcon,
  draftHasContent,
  draftToCommentInput,
  emptyDraft,
  type MarkupDraft,
} from "@/components/annotation/MarkupComments";
import { AutoTagsSection } from "@/components/studio/AutoTagsSection";
import { FileTagsSection } from "@/components/studio/FileTagsSection";
import { VideoMarkup } from "@/components/gallery/VideoMarkup";
import { shouldIgnoreShortcut } from "@/lib/keyboard";

interface Props {
  galleryId: string;
  file: GalleryFile;
  onClose: () => void;
}

export function ProofingFileDetail({ galleryId, file, onClose }: Props) {
  const fmt = useFormat();
  const t = useT();
  const { showFilenames } = useShowFilenames();
  const [comments, setComments] = useState<Comment[] | null>(null);
  // Entwurf: Foto (t === null) oder Video (t = Sekunde). Siehe
  // MarkupComments.tsx.
  const [draft, setDraft] = useState<MarkupDraft | null>(null);
  const draftRef = useRef<MarkupDraft | null>(null);
  draftRef.current = draft;
  const [saving, setSaving] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [flashId, setFlashId] = useState<string | null>(null);
  useEffect(() => {
    if (!flashId) return;
    const id = setTimeout(() => setFlashId(null), 2500);
    return () => clearTimeout(id);
  }, [flashId]);
  const imageDrafting = draft !== null && draft.t === null;
  // Werkzeug für den Zeichenmodus (Stift als Standard). Zeichnen ist
  // opt-in über „Markieren" — bis dahin sind Zoom + Pan frei.
  const [tool, setTool] = useState<AnnotationTool | null>("freehand");
  const [color, setColor] = useState<AnnotationColor>("red");
  const [newComment, setNewComment] = useState("");

  // Zoom + Pan, identisches Verhalten wie in der Customer-Lightbox.
  // Während eines Foto-Entwurfs ist der Zoom aus — sonst würde Maus-Drag
  // pannen statt zeichnen. „Verwerfen"/„Speichern"/Esc gibt ihn frei.
  // Reset bei File-Wechsel — sonst landet das Studio nach Klick auf
  // ein anderes Foto auf einem willkürlich gezoomten neuen Bild.
  const zoom = useImageZoom({ disabled: imageDrafting });
  useEffect(() => {
    zoom.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, imageDrafting]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (shouldIgnoreShortcut(e)) return;
      if (e.key === "Escape" && draftRef.current) {
        e.preventDefault();
        setDraft(null);
        return;
      }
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

  // Comments laden bei File-Wechsel
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.studioListComments(galleryId, file.id);
        if (!cancelled) setComments(res.comments);
      } catch {
        if (!cancelled) setComments([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [galleryId, file.id]);

  // Existierende Annotationen aus allen Comments extrahieren (getaggt
  // nach Comment-ID, damit die Kommentarleiste sie hervorheben kann).
  const existingAnnotations: AnnotationStroke[] = extractImageStrokes(comments);

  // Sprung aus der Kommentarleiste (siehe GalleryView, gleiche Logik).
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [videoFocus, setVideoFocus] = useState<{ id: string; n: number } | null>(
    null
  );
  useEffect(() => {
    setHighlightId(null);
    setVideoFocus(null);
    setDraft(null);
    setDraftError(null);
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

  function startImageMarking(initialText = "") {
    setTool("freehand");
    setDraftError(null);
    setDraft({ ...emptyDraft(), text: initialText });
  }
  function changeDraft(d: MarkupDraft | null) {
    setDraftError(null);
    setDraft(d);
  }
  function setDraftStrokes(strokes: AnnotationStroke[]) {
    setDraft((d) => (d ? { ...d, strokes } : d));
  }

  async function postComment(input: { body: string; annotation?: unknown }) {
    const res = await api.studioPostComment(galleryId, file.id, input);
    setComments((prev) => [...(prev ?? []), res.comment]);
    setFlashId(res.comment.id);
    if (annotationInfo(res.comment.annotation)?.kind === "image")
      setHighlightId(res.comment.id);
  }

  async function saveDraft() {
    const d = draftRef.current;
    if (!d || !draftHasContent(d) || saving) return;
    setSaving(true);
    setDraftError(null);
    try {
      await postComment(draftToCommentInput(d));
      setDraft(null);
    } catch (err) {
      console.error("[lumio-proofing] saveDraft", err);
      setDraftError(t("annotation.draft.saveError"));
    } finally {
      setSaving(false);
    }
  }

  async function sendText() {
    if (!newComment.trim() || saving) return;
    setSaving(true);
    setDraftError(null);
    try {
      await postComment({ body: newComment.trim() });
      setNewComment("");
    } catch (err) {
      console.error("[lumio-proofing] sendText", err);
      setDraftError(t("annotation.draft.saveError"));
    } finally {
      setSaving(false);
    }
  }

  const previewUrl = file.webUrl ?? file.thumbUrl;
  const isVideo = file.kind === "video";

  return (
    <div className="fixed inset-0 bg-surface-canvas z-50 flex flex-col">
      {/* Top-Bar */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-line-subtle">
        <button
          onClick={onClose}
          className="h-8 px-3 rounded text-ui-sm text-ink-secondary hover:text-ink-primary hover:bg-surface-overlay transition-colors duration-motion"
        >
          ✕ {t("annotation.studioDetail.close")}
        </button>
        {/* Dateiname nur wenn der Studio-User Dateinamen eingeschaltet
            hat. Ausgeschaltet bleibt der Platz leer — der Spacer rechts
            haelt die Kopfzeile trotzdem symmetrisch. */}
        <div className="text-ui-sm font-medium text-ink-primary truncate max-w-md">
          {showFilenames ? file.originalFilename : ""}
        </div>
        <div className="w-20" /> {/* Spacer für Symmetrie */}
      </div>

      {/* Main. Schmale Bildschirme: Leiste UNTER dem Bild, sonst daneben. */}
      <div className="flex-1 flex flex-col md:flex-row overflow-hidden min-h-0">
        {/* Bild + Annotation-Overlay */}
        <div className="flex-1 min-w-0 min-h-0 flex items-center justify-center relative bg-black/95 overflow-hidden">
          {isVideo ? (
            file.videoUrl ? (
              <div className="relative z-0 w-full h-full flex items-center justify-center p-4">
                <VideoMarkup
                  src={file.videoUrl}
                  srcType="mp4"
                  poster={previewUrl}
                  sprite={file.sprite ?? null}
                  className="w-full max-w-4xl"
                  comments={comments}
                  canAnnotate
                  author="studio"
                  focus={videoFocus}
                  draft={draft}
                  onDraftChange={changeDraft}
                />
              </div>
            ) : (
              <div className="text-white/50">
                {t("annotation.studioDetail.videoUnavailable")}
              </div>
            )
          ) : previewUrl ? (
            /* Zoom-Container (absolute, inset-0) liefert die volle
               Hit-Area für Wheel/Pinch/Pan auch im schwarzen Bereich
               rechts/links neben dem Bild. Wenn ein Zeichen-Tool aktiv
               ist (tool !== null), wird der Zoom-Hook disabled — er
               liefert dann pass-through-Props und der Container ist
               event-mäßig transparent. Das Annotation-Overlay sitzt im
               transformierten Wrapper und skaliert geometrisch
               automatisch mit (viewBox 0 0 1 1, preserveAspectRatio
               none). displayScale=zoom.scale lässt die Strichbreite
               via sqrt(scale) gedämpft mit-skalieren. */
            <div
              ref={zoom.containerRef}
              {...zoom.containerProps}
              className="absolute inset-0 overflow-hidden flex items-center justify-center z-0"
            >
              <div
                className="relative inline-block max-h-[calc(50dvh-110px)] md:max-h-[calc(100vh-180px)]"
                style={{ lineHeight: 0, ...zoom.style }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={previewUrl}
                  alt={showFilenames ? file.originalFilename : ""}
                  className="max-h-[calc(50dvh-110px)] md:max-h-[calc(100vh-180px)] max-w-full object-contain block"
                  draggable={false}
                />
                {/* Bei zoom>1 ohne aktives Zeichen-Tool: pointer-events
                    am Overlay deaktivieren, damit Drag im leeren
                    Bildbereich nicht am SVG hängen bleibt. Im
                    Zeichen-Modus (tool !== null) bleibt das Overlay
                    interaktiv — Zoom ist dann sowieso disabled. */}
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    pointerEvents:
                      zoom.zoomed && !imageDrafting ? "none" : undefined,
                  }}
                >
                  <AnnotationOverlay
                    existing={existingAnnotations}
                    value={imageDrafting ? draft?.strokes : undefined}
                    onChange={imageDrafting ? setDraftStrokes : undefined}
                    author={imageDrafting ? "studio" : null}
                    tool={imageDrafting ? tool : null}
                    dimExisting={imageDrafting}
                    color={color}
                    displayScale={zoom.scale}
                    highlightGroup={highlightId}
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="text-white/50">{t("annotation.studioDetail.noPreview")}</div>
          )}

          {/* Zoom-Controls oben rechts. Identisches Layout wie in der
              Customer-Lightbox — bewusste Konsistenz, sodass User die
              den Studio-Detail-View aus der Lightbox kennen die UI
              wiedererkennen. */}
          {previewUrl && !isVideo && (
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

          {/* Markieren-Steuerung oben am Bild (wie in der Kundengalerie).
              Videos haben ihren eigenen Markieren-Button im Player. */}
          {!isVideo && previewUrl && (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2">
              {!imageDrafting ? (
                <button
                  type="button"
                  onClick={() => startImageMarking()}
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
                    hasMine={(draft?.strokes.length ?? 0) > 0}
                    onUndo={() => setDraftStrokes((draft?.strokes ?? []).slice(0, -1))}
                    onClear={() => setDraftStrokes([])}
                  />
                  <button
                    type="button"
                    onClick={() => changeDraft(null)}
                    disabled={saving}
                    className="h-8 px-3 rounded-full bg-black/65 backdrop-blur text-white/85 text-ui-xs hover:bg-black/80 transition-colors duration-motion"
                  >
                    {t("annotation.draft.discard")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void saveDraft()}
                    disabled={saving || !draftHasContent(draft)}
                    className="h-8 px-3 rounded-full bg-white text-black text-ui-xs font-medium hover:bg-white/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-motion"
                  >
                    {saving ? t("annotation.draft.saving") : t("annotation.draft.save")}
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Sidebar: Tags + Auto-Tags + Comments + Studio-Reply-Form */}
        <aside className="shrink-0 w-full h-[50dvh] border-t md:h-auto md:w-96 md:border-t-0 md:border-l border-line-subtle bg-surface-raised flex flex-col overflow-y-auto md:overflow-hidden">
          {/* File-Tags — manuelles Tagging via TagPicker. Reload-Trigger
              setzt nicht das ganze File-Detail neu — wir wollen den
              State erhalten. */}
          <FileTagsSection fileId={file.id} />

          {/* KI-Vorschlaege — versteckt sich selbst wenn Feature aus */}
          <AutoTagsSection fileId={file.id} />

          <div className="px-4 py-3 border-b border-line-subtle text-ui-sm font-medium text-ink-primary">
            {t("annotation.studioDetail.commentsHeading")} ({comments?.length ?? 0})
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {comments === null ? (
              <div className="text-ui-sm text-ink-tertiary">
                {t("annotation.studioDetail.loading")}
              </div>
            ) : comments.length === 0 && !draft ? (
              <div className="text-ui-sm text-ink-tertiary text-center py-8">
                {t("annotation.studioDetail.noComments")}
              </div>
            ) : (
              comments.map((c) => {
                const info = annotationInfo(c.annotation);
                return (
                  <CommentCard
                    key={c.id}
                    tone="light"
                    author={c.authorLabel}
                    isStudio={c.authorIsStudio}
                    date={new Date(c.createdAt).toLocaleString(fmt.bcp47, {
                      dateStyle: "short",
                      timeStyle: "short",
                    })}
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
            {draft && (
              <MarkupDraftCard
                tone="light"
                draft={draft}
                onText={(text) => setDraft((d) => (d ? { ...d, text } : d))}
                onSave={() => void saveDraft()}
                onCancel={() => changeDraft(null)}
                saving={saving}
                error={draftError}
              />
            )}
          </div>

          {/* Antwort-Bereich (Text). Während eines Entwurfs ausgeblendet —
              dann schreibt man direkt in der Entwurfskarte. */}
          {!draft && (
            <div className="border-t border-line-subtle p-3 space-y-2">
              <textarea
                value={newComment}
                onChange={(e) => setNewComment(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void sendText();
                  }
                }}
                placeholder={t("annotation.studioDetail.replyPlaceholder")}
                rows={2}
                maxLength={5000}
                className="w-full px-2 py-1.5 rounded border border-line-subtle bg-surface-sunken text-ui-sm text-ink-primary focus:border-accent focus:outline-none resize-none"
              />
              {draftError && (
                <div role="alert" className="text-ui-xs text-semantic-danger">
                  {draftError}
                </div>
              )}
              <div className="flex items-center justify-end gap-2">
                {!isVideo && previewUrl && (
                  <button
                    type="button"
                    onClick={() => {
                      startImageMarking(newComment);
                      setNewComment("");
                    }}
                    title={t("annotation.draft.addMark")}
                    className="h-8 px-3 rounded text-ui-sm inline-flex items-center gap-1.5 text-ink-secondary hover:text-ink-primary hover:bg-surface-overlay transition-colors duration-motion"
                  >
                    <PencilIcon />
                    {t("annotation.videoMarkup.annotate")}
                  </button>
                )}
                <button
                  onClick={() => void sendText()}
                  disabled={saving || !newComment.trim()}
                  className="h-8 px-3 rounded text-ui-sm bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed transition-colors duration-motion"
                >
                  {saving
                    ? t("annotation.studioDetail.saving")
                    : t("annotation.studioDetail.save")}
                </button>
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
