"use client";

/**
 * GalleryTagFilterBar — Tag-Leiste der Galerie-Übersicht (#102).
 *
 * Gleiche Bedienung wie der Datei-Tag-Filter in der Galerie
 * (GalleryFileTagFilter): mit ✕ auf eine Zeile einklappen („N Tags ·
 * Tag-Filter anzeigen →“), ab 15 Tags „+N mehr“. Ob eingeklappt, merkt
 * sich der Browser studioweit. Anders als dort ist die Leiste
 * standardmäßig offen, weil sie das schon immer war.
 *
 * Einklappen setzt einen aktiven Filter zurück, damit keine Galerien
 * unsichtbar weggefiltert bleiben, deren Filter man nicht mehr sieht.
 */
import { useEffect, useState } from "react";
import type { TagSummary } from "@/lib/api";
import { useT } from "@/lib/i18n";

const STORAGE_KEY = "lumio.gallery-tag-filter.enabled";
const VISIBLE_LIMIT = 15;

export function GalleryTagFilterBar({
  tags,
  selected,
  inFolder,
  onToggle,
  onClear,
}: {
  tags: TagSummary[];
  selected: Set<string>;
  /** Ordner offen: Zusammenfassung nennt „in diesem Ordner“. */
  inFolder: boolean;
  onToggle: (tagId: string) => void;
  onClear: () => void;
}) {
  const t = useT();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    try {
      setEnabled(window.localStorage.getItem(STORAGE_KEY) !== "0");
    } catch {
      setEnabled(true);
    }
  }, []);

  function persist(v: boolean) {
    setEnabled(v);
    try {
      window.localStorage.setItem(STORAGE_KEY, v ? "1" : "0");
    } catch {
      /* Storage gesperrt: gilt nur für diese Sitzung */
    }
    if (!v && selected.size > 0) onClear();
  }

  if (enabled === null || tags.length === 0) return null;

  if (!enabled) {
    const key = inFolder
      ? tags.length === 1
        ? "studio.galleryTagsInFolderSg"
        : "studio.galleryTagsInFolderPl"
      : tags.length === 1
        ? "studio.galleryTagsSg"
        : "studio.galleryTagsPl";
    return (
      <div className="mb-4 flex items-center gap-3 flex-wrap text-ui-xs text-ink-tertiary">
        <span>{t(key, { n: tags.length })}</span>
        <button
          type="button"
          onClick={() => persist(true)}
          className="text-ink-secondary hover:text-accent"
        >
          {t("tagFilter.showFilter")}
        </button>
      </div>
    );
  }

  // Gewählte Tags immer in der sichtbaren Auswahl, auch jenseits der 15.
  const ordered = [
    ...tags.filter((tag) => selected.has(tag.id)),
    ...tags.filter((tag) => !selected.has(tag.id)),
  ];
  const hasMore = ordered.length > VISIBLE_LIMIT;
  const visible = showAll || !hasMore ? tags : ordered.slice(0, VISIBLE_LIMIT);

  return (
    <div className="mb-4 flex items-start gap-3">
      <div className="flex flex-wrap gap-1.5 items-center flex-1 min-w-0">
        <span className="text-ui-xs uppercase tracking-[0.12em] text-ink-tertiary mr-2">
          {t("studio.tagsFilterBy")}
        </span>
        {visible.map((tag) => {
          const active = selected.has(tag.id);
          return (
            <button
              key={tag.id}
              type="button"
              onClick={() => onToggle(tag.id)}
              aria-pressed={active}
              title={t(
                tag.galleryCount === 1 ? "studio.tagGalleriesSg" : "studio.tagGalleriesPl",
                { name: tag.name, count: tag.galleryCount }
              )}
              className="inline-flex items-center gap-1 h-6 px-2 rounded-xs text-ui-xs transition-all duration-motion"
              style={{
                backgroundColor: active ? tag.color : tag.color + "22",
                color: active ? "#fff" : tag.color,
                border: `1px solid ${tag.color}${active ? "" : "44"}`,
              }}
            >
              {tag.name}
            </button>
          );
        })}
        {hasMore && (
          <button
            type="button"
            onClick={() => setShowAll((s) => !s)}
            className="text-ui-xs px-1.5 text-ink-tertiary hover:text-ink-secondary"
          >
            {showAll
              ? t("tagFilter.less")
              : t("tagFilter.moreCount", { n: ordered.length - VISIBLE_LIMIT })}
          </button>
        )}
        {selected.size > 0 && (
          <button
            type="button"
            onClick={onClear}
            className="text-ui-xs text-ink-tertiary hover:text-ink-secondary ml-2"
          >
            {t("studio.tagsFilterClear")}
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={() => persist(false)}
        aria-label={t("tagFilter.hideFilter")}
        title={t("tagFilter.hideFilter")}
        className="shrink-0 w-6 h-6 inline-flex items-center justify-center rounded text-ink-tertiary hover:text-ink-secondary hover:bg-black/5 dark:hover:bg-white/5"
      >
        <svg viewBox="0 0 16 16" className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </button>
    </div>
  );
}
