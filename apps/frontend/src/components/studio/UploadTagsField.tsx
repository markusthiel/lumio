"use client";

/**
 * UploadTagsField — Tags für die nächsten Uploads (#98).
 *
 * Unter der Drop-Zone: Tags eintippen (Enter, Komma oder Einfügen einer
 * kommagetrennten Liste), sie gelten für alle Dateien, die ab jetzt
 * hochgeladen werden, und bleiben für weitere Uploads stehen, bis man
 * sie entfernt.
 *
 * „Anlegen mit Vorschlag“: Beim Tippen schlagen wir vorhandene Tags vor
 * (auch bei anderer Schreibweise/Tippfehlern). Ein Name, zu dem kein Tag
 * im Kern gleich heißt, erscheint als gestrichelter Chip mit „neu“ —
 * angelegt wird er erst beim Start des Uploads (resolveUploadTags).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type TagSummary } from "@/lib/api";
import { useT } from "@/lib/i18n";
import {
  cleanTagName,
  findSameTag,
  normalizeTagName,
  splitTagInput,
  suggestTags,
  tagPath,
} from "@/lib/tagMatch";

/** Ein Eintrag: vorhandener Tag ODER neuer Name (tag fehlt). */
export interface UploadTagEntry {
  name: string;
  tag?: TagSummary;
}

/**
 * Vor dem Upload: fehlende Tags anlegen, IDs zurückgeben und die
 * Einträge (jetzt alle mit Tag) für die Anzeige.
 */
export async function resolveUploadTags(
  entries: UploadTagEntry[]
): Promise<{ tagIds: string[]; entries: UploadTagEntry[] }> {
  if (entries.length === 0) return { tagIds: [], entries };
  const needCreate = entries.some((e) => !e.tag);
  // Frische Liste, falls jemand inzwischen (anderer Tab) angelegt hat.
  let all: TagSummary[] = needCreate ? (await api.listTags()).tags : [];
  const out: UploadTagEntry[] = [];
  for (const e of entries) {
    if (e.tag) {
      out.push(e);
      continue;
    }
    const same = findSameTag(all, e.name);
    if (same) {
      out.push({ name: same.name, tag: same });
      continue;
    }
    const { tag } = await api.createTag({ name: e.name });
    all = [...all, tag];
    out.push({ name: tag.name, tag });
  }
  return { tagIds: out.map((e) => e.tag!.id), entries: out };
}

export function UploadTagsField({
  value,
  onChange,
  disabled = false,
}: {
  value: UploadTagEntry[];
  onChange: (next: UploadTagEntry[]) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const [allTags, setAllTags] = useState<TagSummary[] | null>(null);
  const [input, setInput] = useState("");
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Tag-Liste erst laden, wenn jemand das Feld benutzt.
  useEffect(() => {
    if (!focused || allTags) return;
    void api
      .listTags()
      .then((r) => setAllTags(r.tags))
      .catch(() => setAllTags([]));
  }, [focused, allTags]);

  const byId = useMemo(
    () => new Map((allTags ?? []).map((x) => [x.id, x])),
    [allTags]
  );
  const taken = useMemo(
    () => new Set(value.map((e) => normalizeTagName(e.tag?.name ?? e.name))),
    [value]
  );

  const suggestions = useMemo(() => {
    if (!allTags || !input.trim()) return [];
    return suggestTags(
      allTags.filter((x) => !taken.has(normalizeTagName(x.name))),
      input,
      6
    );
  }, [allTags, input, taken]);

  const name = cleanTagName(input);
  const offerNew =
    !!name &&
    !taken.has(normalizeTagName(name)) &&
    !(allTags && findSameTag(allTags, name));
  const optionCount = suggestions.length + (offerNew ? 1 : 0);

  useEffect(() => {
    setActive((a) => Math.min(a, Math.max(0, optionCount - 1)));
  }, [optionCount]);

  function addNames(names: string[]) {
    const next = [...value];
    const seen = new Set(taken);
    for (const raw of names) {
      const n = normalizeTagName(raw);
      if (!n || seen.has(n)) continue;
      const same = allTags ? findSameTag(allTags, raw) : null;
      if (same) {
        if (seen.has(normalizeTagName(same.name))) continue;
        next.push({ name: same.name, tag: same });
        seen.add(normalizeTagName(same.name));
      } else {
        next.push({ name: cleanTagName(raw) });
      }
      seen.add(n);
    }
    onChange(next);
    setInput("");
    setActive(0);
  }

  function addTag(tag: TagSummary) {
    if (taken.has(normalizeTagName(tag.name))) return;
    onChange([...value, { name: tag.name, tag }]);
    setInput("");
    setActive(0);
    inputRef.current?.focus();
  }

  function remove(i: number) {
    onChange(value.filter((_, j) => j !== i));
  }

  function chooseActive() {
    if (active < suggestions.length) addTag(suggestions[active]);
    else if (offerNew) addNames([name]);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" || e.key === "," || e.key === "Tab") {
      if (!input.trim()) return; // Tab ohne Eingabe: normal weiter
      e.preventDefault();
      // Enter auf einem Vorschlag übernimmt ihn; sonst der getippte Name
      // (bei Gleichheit im Kern wird der vorhandene Tag genommen).
      if (e.key === "Enter" && optionCount > 0) chooseActive();
      else addNames([input]);
    } else if (e.key === "Backspace" && !input && value.length > 0) {
      remove(value.length - 1);
    } else if (e.key === "ArrowDown" && optionCount > 0) {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, optionCount - 1));
    } else if (e.key === "ArrowUp" && optionCount > 0) {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Escape") {
      setInput("");
    }
  }

  const hasNew = value.some((e) => !e.tag);
  const open = focused && input.trim() !== "" && optionCount > 0;

  return (
    <div className="min-w-0 flex-1 max-w-2xl">
      <label
        htmlFor="upload-tags-input"
        className="block text-ui-xs font-medium text-ink-secondary mb-1"
      >
        {t("studio.uploadTagsLabel")}
      </label>
      <div
        ref={boxRef}
        onClick={() => inputRef.current?.focus()}
        className={`relative flex flex-wrap items-center gap-1 min-h-9 px-2 py-1 rounded-md border bg-surface-sunken transition-colors duration-motion ${
          focused ? "border-accent" : "border-line-subtle hover:border-line-strong"
        } ${disabled ? "opacity-60 pointer-events-none" : "cursor-text"}`}
      >
        {value.map((e, i) =>
          e.tag ? (
            <span
              key={e.tag.id}
              className="inline-flex items-center gap-1 h-6 pl-1.5 pr-1 rounded-xs text-ui-xs"
              style={{
                backgroundColor: e.tag.color + "22",
                color: e.tag.color,
                border: `1px solid ${e.tag.color}44`,
              }}
            >
              <span className="truncate max-w-[160px]">
                {tagPath(e.tag, byId.size ? byId : new Map([[e.tag.id, e.tag]]))}
              </span>
              <RemoveButton onClick={() => remove(i)} label={t("studio.removeTag")} />
            </span>
          ) : (
            <span
              key={`new-${normalizeTagName(e.name)}`}
              className="inline-flex items-center gap-1.5 h-6 pl-1.5 pr-1 rounded-xs text-ui-xs text-ink-primary border border-dashed border-line-strong"
              title={t("studio.uploadTagsNewTitle")}
            >
              <span className="truncate max-w-[160px]">{e.name}</span>
              <span className="text-[10px] uppercase tracking-wide text-accent font-medium">
                {t("studio.uploadTagsNew")}
              </span>
              <RemoveButton onClick={() => remove(i)} label={t("studio.removeTag")} />
            </span>
          )
        )}
        <input
          id="upload-tags-input"
          ref={inputRef}
          type="text"
          value={input}
          disabled={disabled}
          onChange={(e) => {
            setInput(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text");
            if (/[,;\n]/.test(text)) {
              e.preventDefault();
              addNames(splitTagInput(input + text));
            }
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            // Angefangenen Namen nicht verlieren.
            if (input.trim()) addNames([input]);
          }}
          placeholder={value.length === 0 ? t("studio.uploadTagsPlaceholder") : ""}
          className="flex-1 min-w-[10rem] h-7 bg-transparent text-ui-sm text-ink-primary placeholder:text-ink-tertiary focus:outline-none"
        />

        {open && (
          <div
            className="absolute z-30 left-0 top-full mt-1 w-72 rounded-md border border-line-strong bg-surface-raised shadow-lg p-1"
            role="listbox"
            // mousedown statt click: sonst feuert vorher onBlur.
            onMouseDown={(e) => e.preventDefault()}
          >
            {suggestions.map((tag, i) => (
              <button
                key={tag.id}
                type="button"
                role="option"
                aria-selected={i === active}
                onMouseEnter={() => setActive(i)}
                onClick={() => addTag(tag)}
                className={`w-full text-left flex items-center gap-2 px-2 py-1.5 rounded-xs text-ui-sm text-ink-primary ${
                  i === active ? "bg-surface-sunken" : ""
                }`}
              >
                <span
                  className="block w-2.5 h-2.5 rounded-full flex-shrink-0"
                  style={{ backgroundColor: tag.color }}
                  aria-hidden
                />
                <span className="truncate">{tagPath(tag, byId)}</span>
              </button>
            ))}
            {offerNew && (
              <button
                type="button"
                role="option"
                aria-selected={active === suggestions.length}
                onMouseEnter={() => setActive(suggestions.length)}
                onClick={() => addNames([name])}
                className={`w-full text-left flex items-center gap-2 px-2 py-1.5 rounded-xs text-ui-sm text-ink-primary ${
                  suggestions.length > 0 ? "mt-0.5 border-t border-line-subtle" : ""
                } ${active === suggestions.length ? "bg-surface-sunken" : ""}`}
              >
                <span className="w-2.5 flex justify-center text-accent">
                  <svg viewBox="0 0 16 16" className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                    <path d="M8 3v10M3 8h10" />
                  </svg>
                </span>
                <span className="truncate">
                  {t("studio.tagCreateNamed", { name })}
                </span>
              </button>
            )}
          </div>
        )}
      </div>
      <p className="mt-1 text-ui-xs text-ink-tertiary">
        {value.length === 0
          ? t("studio.uploadTagsHintEmpty")
          : hasNew
            ? t("studio.uploadTagsHintNew")
            : t("studio.uploadTagsHint")}
      </p>
    </div>
  );
}

function RemoveButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      aria-label={label}
      className="w-4 h-4 inline-flex items-center justify-center rounded-xs hover:bg-black/10 dark:hover:bg-white/10"
    >
      <svg viewBox="0 0 16 16" className="w-2.5 h-2.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <path d="M4 4l8 8M12 4l-8 8" />
      </svg>
    </button>
  );
}
