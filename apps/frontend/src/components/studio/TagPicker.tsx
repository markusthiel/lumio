"use client";

/**
 * TagPicker — wiederverwendbare Tag-Assign-UI.
 *
 * Verhalten:
 *   - Zeigt die aktuell zugewiesenen Tags als Chips mit X zum Entfernen
 *   - „+ Tag“ öffnet ein Popover mit Suchfeld und Tag-Liste; Pfeiltasten
 *     + Enter wählen, Esc schließt
 *   - Mit `allowCreate` (#88): „Anlegen mit Vorschlag“. Beim Tippen
 *     schlagen wir vorhandene Tags vor — auch bei anderer Schreibweise
 *     oder Tippfehlern (lib/tagMatch). „Neu anlegen“ erscheint NUR, wenn
 *     kein Tag im Kern gleich heißt. So bleibt der Schutz gegen
 *     Tippfehler-Wildwuchs, ohne dass man fürs Anlegen nach /studio/tags
 *     muss. Ohne `allowCreate` wie bisher nur vorhandene Tags.
 *
 * Wird sowohl für Galerien als auch für Files verwendet — der Caller
 * gibt den passenden onAssign/onRemove-Callback rein.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { Tag, TagSummary } from "@/lib/api";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import {
  cleanTagName,
  findSameTag,
  suggestTags,
  tagPath,
} from "@/lib/tagMatch";

interface Props {
  current: Tag[];
  onAssign: (tagId: string, tag?: Tag) => Promise<void> | void;
  onRemove: (tagId: string) => Promise<void> | void;
  /** Neue Tags direkt hier anlegen dürfen (mit Vorschlägen, s. o.). */
  allowCreate?: boolean;
  /** Popover nach oben öffnen (z. B. am unteren Bildschirmrand). */
  placement?: "bottom" | "top";
  /** Beschriftung des Auslösers (Default „Tag hinzufügen"). */
  label?: string;
  /** Bereits zugeordnete Tags nicht als Chips anzeigen (z. B. Bulk-Aktionen). */
  hideChips?: boolean;
}

type Option =
  | { kind: "tag"; tag: TagSummary; label: string }
  | { kind: "create"; name: string };

export function TagPicker({
  current,
  onAssign,
  onRemove,
  allowCreate = false,
  placement = "bottom",
  label,
  hideChips = false,
}: Props) {
  const t = useT();
  const [allTags, setAllTags] = useState<TagSummary[] | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Lazy-Load: erst beim Öffnen die Tag-Liste holen. Sonst feuert jede
  // Galerie-Detail-Page einen unnötigen /tags-Call.
  useEffect(() => {
    if (!open || allTags) return;
    void api.listTags().then((res) => setAllTags(res.tags));
  }, [open, allTags]);

  // Beim Öffnen: Suche leeren und fokussieren.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    setError(null);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  // Click-Outside zum Schließen
  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
    }
    window.addEventListener("mousedown", handler);
    return () => window.removeEventListener("mousedown", handler);
  }, [open]);

  const currentIds = useMemo(
    () => new Set(current.map((x) => x.id)),
    [current]
  );

  const options = useMemo<Option[]>(() => {
    if (!allTags) return [];
    const byId = new Map(allTags.map((x) => [x.id, x]));
    const assignable = allTags.filter((x) => !currentIds.has(x.id));
    const list = query.trim()
      ? suggestTags(assignable, query, 8)
      : [...assignable].sort((a, b) =>
          tagPath(a, byId).localeCompare(tagPath(b, byId))
        );
    const out: Option[] = list.map((tag) => ({
      kind: "tag",
      tag,
      label: tagPath(tag, byId),
    }));
    const name = cleanTagName(query);
    if (allowCreate && name && !findSameTag(allTags, name)) {
      out.push({ kind: "create", name });
    }
    return out;
  }, [allTags, currentIds, query, allowCreate]);

  // Hervorhebung im gültigen Bereich halten
  useEffect(() => {
    setActive((a) => Math.min(a, Math.max(0, options.length - 1)));
  }, [options.length]);

  // Bereits zugewiesener Tag mit genau diesem Namen? Dann Hinweis statt
  // „nichts gefunden“.
  const alreadyAssigned =
    !!allTags &&
    !!query.trim() &&
    (() => {
      const same = findSameTag(allTags, query);
      return !!same && currentIds.has(same.id);
    })();

  async function choose(opt: Option) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (opt.kind === "tag") {
        await onAssign(opt.tag.id, opt.tag);
      } else {
        const { tag } = await api.createTag({ name: opt.name });
        setAllTags((prev) => (prev ? [...prev, tag] : [tag]));
        await onAssign(tag.id, tag);
      }
      setOpen(false);
    } catch {
      setError(t("studio.tagSaveFailed"));
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Nicht an globale Tastenkürzel (Lightbox: Esc, Pfeile, Leertaste)
    // durchreichen, solange hier getippt wird.
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, options.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const opt = options[active];
      if (opt) void choose(opt);
    }
  }

  return (
    <div
      ref={containerRef}
      className="relative inline-flex flex-wrap gap-1 items-center"
    >
      {!hideChips && current.map((tag) => (
        <Chip key={tag.id} tag={tag} onRemove={() => onRemove(tag.id)} />
      ))}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="inline-flex items-center gap-1 h-6 px-2 rounded-xs text-ui-xs text-ink-tertiary hover:text-ink-secondary border border-dashed border-line-subtle hover:border-line-strong transition-colors duration-motion"
      >
        <PlusIcon />
        {label ?? t("studio.tagAdd")}
      </button>

      {open && (
        <div
          className={`absolute z-30 left-0 w-72 rounded-md border border-line-strong bg-surface-raised shadow-lg ${
            placement === "top" ? "bottom-full mb-1" : "top-full mt-1"
          }`}
        >
          <div className="p-1.5 border-b border-line-subtle">
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
              placeholder={
                allowCreate
                  ? t("studio.tagSearchOrCreate")
                  : t("studio.tagSearch")
              }
              aria-label={t("studio.tagSearch")}
              className="w-full h-8 px-2 rounded-xs bg-surface-sunken border border-line-subtle text-ui-sm text-ink-primary placeholder:text-ink-tertiary focus:outline-none focus:border-accent"
            />
          </div>
          <div className="max-h-64 overflow-y-auto p-1" role="listbox">
            {allTags === null ? (
              <div className="text-ui-sm text-ink-tertiary px-2 py-1.5">
                {t("common.loading")}
              </div>
            ) : options.length === 0 ? (
              <div className="text-ui-sm text-ink-tertiary px-2 py-1.5">
                {alreadyAssigned
                  ? t("studio.tagAlreadyAssigned")
                  : query.trim()
                    ? t("studio.tagNoMatch")
                    : allTags.length === 0
                      ? allowCreate
                        ? t("studio.tagTypeToCreate")
                        : t("studio.tagPickerNoneYet")
                      : t("studio.tagPickerAllAssigned")}
              </div>
            ) : (
              options.map((opt, i) => (
                <button
                  key={opt.kind === "tag" ? opt.tag.id : "__create"}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  disabled={busy}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => void choose(opt)}
                  className={`w-full text-left flex items-center gap-2 px-2 py-1.5 rounded-xs text-ui-sm text-ink-primary transition-colors duration-motion disabled:opacity-60 ${
                    i === active ? "bg-surface-sunken" : ""
                  } ${opt.kind === "create" ? "mt-0.5 border-t border-line-subtle" : ""}`}
                >
                  {opt.kind === "tag" ? (
                    <>
                      <span
                        className="block w-2.5 h-2.5 rounded-full flex-shrink-0"
                        style={{ backgroundColor: opt.tag.color }}
                        aria-hidden
                      />
                      <span className="truncate">{opt.label}</span>
                    </>
                  ) : (
                    <>
                      <span className="w-2.5 flex justify-center text-accent">
                        <PlusIcon />
                      </span>
                      <span className="truncate">
                        {t("studio.tagCreateNamed", { name: opt.name })}
                      </span>
                    </>
                  )}
                </button>
              ))
            )}
          </div>
          {error && (
            <div className="px-3 py-2 border-t border-line-subtle text-ui-xs text-semantic-danger">
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PlusIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      className="w-3 h-3 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

function XIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      className="w-2.5 h-2.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

// -----------------------------------------------------------------------------
function Chip({ tag, onRemove }: { tag: Tag; onRemove: () => void }) {
  const t = useT();
  return (
    <span
      className="inline-flex items-center gap-1 h-6 pl-1.5 pr-1 rounded-xs text-ui-xs"
      style={{
        backgroundColor: tag.color + "22", // 13% alpha
        color: tag.color,
        border: `1px solid ${tag.color}44`,
      }}
    >
      <span className="truncate max-w-[160px]">{tag.name}</span>
      <button
        type="button"
        onClick={onRemove}
        aria-label={t("studio.removeTag")}
        className="w-4 h-4 inline-flex items-center justify-center rounded-xs hover:bg-black/10 dark:hover:bg-white/10"
      >
        <XIcon />
      </button>
    </span>
  );
}

/**
 * Kleine read-only Chip-Anzeige, die wir in Listen verwenden (z.B.
 * Galerie-Übersicht). Kein Remove-Button, weniger Padding.
 */
export function TagChip({ tag }: { tag: Tag }) {
  return (
    <span
      className="inline-flex items-center h-5 px-1.5 rounded-xs text-[10px] tracking-wide"
      style={{
        backgroundColor: tag.color + "22",
        color: tag.color,
        border: `1px solid ${tag.color}44`,
      }}
    >
      {tag.name}
    </span>
  );
}
