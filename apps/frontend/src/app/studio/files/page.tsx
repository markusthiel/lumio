"use client";

/**
 * Studio /studio/files – „Alle Dateien" (#103)
 *
 * Galerie-übergreifende Dateiliste mit Filtern (Name/Tags mit `*`-Platz-
 * haltern, Tags, Zeitraum, Art, Ordner), sortierbaren Spalten und Paging.
 * Auswahl einzelner Zeilen oder aller Treffer, dann Tags in einem Rutsch
 * hinzufügen oder entfernen – über Galeriegrenzen hinweg.
 *
 * Filter liegen in der URL (?q=…), damit „Alle Treffer anzeigen" aus der
 * Suche (⌘K) direkt hierher verlinken kann und Links teilbar bleiben.
 */
import Link from "next/link";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  api,
  type BrowseFile,
  type FileQuery,
  type GalleryFolder,
  type Tag,
  type TagSummary,
} from "@/lib/api";
import { useFormat, useT } from "@/lib/i18n";
import { PageHeader } from "@/components/studio/PageHeader";
import { TagChip, TagPicker } from "@/components/studio/TagPicker";
import { FileViewer } from "@/components/studio/FileViewer";
import { CollectionDialog } from "@/components/studio/CollectionDialog";
import { Button } from "@/components/ui";
import { useNotify } from "@/components/ui/dialogs";
import { useErrorText } from "@/lib/error-i18n";

const PAGE_SIZE = 100;
type SortKey = NonNullable<FileQuery["sort"]>;

export default function FilesPage() {
  // useSearchParams braucht eine Suspense-Grenze, sonst bricht der Build ab.
  return (
    <Suspense fallback={null}>
      <FilesBrowser />
    </Suspense>
  );
}

function FilesBrowser() {
  const t = useT();
  const fmt = useFormat();
  const notify = useNotify();
  const errText = useErrorText();
  const router = useRouter();
  const sp = useSearchParams();

  // --- Filter aus der URL -----------------------------------------------
  const q = sp.get("q") ?? "";
  const inParam = (sp.get("in") as FileQuery["in"]) ?? "both";
  const tagIds = useMemo(
    () => (sp.get("tags") ?? "").split(",").filter(Boolean),
    [sp]
  );
  const from = sp.get("from") ?? "";
  const to = sp.get("to") ?? "";
  const kind = sp.get("kind") ?? "";
  const folder = sp.get("folder") ?? "";
  const sort = (sp.get("sort") as SortKey) ?? "uploaded";
  const dir = (sp.get("dir") as "asc" | "desc") ?? (sort === "uploaded" ? "desc" : "asc");
  const page = Math.max(0, Number(sp.get("page") ?? 0) || 0);

  const setParams = useCallback(
    (patch: Record<string, string | null>, keepPage = false) => {
      const next = new URLSearchParams(sp.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === "") next.delete(k);
        else next.set(k, v);
      }
      if (!keepPage) next.delete("page");
      const s = next.toString();
      router.replace(s ? `/studio/files?${s}` : "/studio/files", { scroll: false });
    },
    [router, sp]
  );

  const query: FileQuery = useMemo(
    () => ({
      q: q || undefined,
      in: q ? inParam : undefined,
      tags: tagIds,
      from: from || undefined,
      to: to || undefined,
      kind: kind || undefined,
      folder: folder || undefined,
      sort,
      dir,
    }),
    [q, inParam, tagIds, from, to, kind, folder, sort, dir]
  );
  const queryKey = JSON.stringify(query);

  // --- Daten -------------------------------------------------------------
  const [files, setFiles] = useState<BrowseFile[] | null>(null);
  const [total, setTotal] = useState(0);
  const [allTags, setAllTags] = useState<TagSummary[]>([]);
  const [folders, setFolders] = useState<GalleryFolder[]>([]);
  const [reload, setReload] = useState(0);
  // Einzelansicht (#104): ID der groß gezeigten Datei.
  const [viewId, setViewId] = useState<string | null>(null);
  // Sammelgalerie aus der Auswahl (#104).
  const [collectionMode, setCollectionMode] = useState<"new" | "add" | null>(null);

  useEffect(() => {
    void api.listTags().then((r) => setAllTags(r.tags)).catch(() => {});
    void api.listFolders().then((r) => setFolders(r.folders)).catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    setFiles(null);
    api
      .listFiles({ ...query, offset: page * PAGE_SIZE, limit: PAGE_SIZE })
      .then((r) => {
        if (cancelled) return;
        setFiles(r.files);
        setTotal(r.total);
      })
      .catch((err) => {
        if (cancelled) return;
        setFiles([]);
        setTotal(0);
        notify(errText(err, t("common.error")));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey, page, reload]);

  // --- Auswahl -----------------------------------------------------------
  // Auswahl bleibt über Seiten hinweg erhalten, wird aber bei jeder
  // Filteränderung geleert – sonst wirkt eine Bulk-Aktion auf Dateien,
  // die man gar nicht mehr sieht.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => setSelected(new Set()), [queryKey]);

  const pageIds = files?.map((f) => f.id) ?? [];
  const pageAllSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function togglePage() {
    setSelected((prev) => {
      const next = new Set(prev);
      if (pageAllSelected) pageIds.forEach((id) => next.delete(id));
      else pageIds.forEach((id) => next.add(id));
      return next;
    });
  }
  // Reihenfolge für die Sammelgalerie: wie in der Liste. Aus „Alle Treffer
  // auswählen“ kommen die IDs schon in Listenreihenfolge (Set behält die
  // Einfügereihenfolge); einzeln angeklickte Zeilen der aktuellen Seite
  // werden nach ihrer Position einsortiert.
  function selectionInListOrder(): string[] {
    const pos = new Map((files ?? []).map((f, i) => [f.id, i]));
    const all = [...selected];
    if (all.every((id) => pos.has(id))) {
      return all.sort((a, b) => (pos.get(a) ?? 0) - (pos.get(b) ?? 0));
    }
    return all;
  }

  async function selectAllMatches() {
    setBusy(true);
    try {
      const r = await api.listFileIds(query);
      setSelected(new Set(r.ids));
      if (r.truncated) notify(t("allFiles.selectTruncated", { n: r.ids.length }), "info");
    } catch (err) {
      notify(errText(err, t("common.error")));
    } finally {
      setBusy(false);
    }
  }

  async function bulk(add: string[], remove: string[], tag?: Tag) {
    if (selected.size === 0) return;
    setBusy(true);
    try {
      const r = await api.bulkFileTags([...selected], add, remove);
      const name = tag?.name ?? allTags.find((x) => x.id === (add[0] ?? remove[0]))?.name ?? "";
      notify(
        add.length
          ? t("allFiles.bulkAdded", { tag: name, n: r.added })
          : t("allFiles.bulkRemoved", { tag: name, n: r.removed }),
        "info"
      );
      if (tag && !allTags.some((x) => x.id === tag.id)) {
        void api.listTags().then((res) => setAllTags(res.tags));
      }
      setReload((n) => n + 1);
    } catch (err) {
      notify(errText(err, t("common.error")));
    } finally {
      setBusy(false);
    }
  }

  // --- Ableitungen für die Anzeige ----------------------------------------
  const tagById = useMemo(() => new Map(allTags.map((x) => [x.id, x])), [allTags]);
  const filterTags: Tag[] = tagIds
    .map((id) => tagById.get(id))
    .filter((x): x is TagSummary => !!x);
  const folderPath = useMemo(() => {
    const byId = new Map(folders.map((f) => [f.id, f]));
    const out = new Map<string, string>();
    for (const f of folders) {
      const parts: string[] = [];
      let cur: GalleryFolder | undefined = f;
      let guard = 0;
      while (cur && guard++ < 20) {
        parts.unshift(cur.name);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      out.set(f.id, parts.join(" / "));
    }
    return out;
  }, [folders]);
  const folderOptions = useMemo(
    () => [...folderPath.entries()].sort((a, b) => fmt.compare(a[1], b[1])),
    [folderPath, fmt]
  );

  const filtersActive = !!(q || tagIds.length || from || to || kind || folder);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  function sortBy(key: SortKey) {
    if (sort === key) setParams({ sort: key, dir: dir === "asc" ? "desc" : "asc" });
    else setParams({ sort: key, dir: key === "uploaded" || key === "size" || key === "taken" ? "desc" : "asc" });
  }

  return (
    <>
      <PageHeader
        breadcrumb={[
          { label: t("nav.studio"), href: "/studio" },
          { label: t("allFiles.title") },
        ]}
        title={t("allFiles.title")}
        description={t("allFiles.description")}
      />

      <div className="px-6 sm:px-8 lg:px-12 py-6 space-y-4">
        {/* Filter */}
        <section className="rounded-md border border-line-subtle bg-surface-raised p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <SearchBox value={q} onCommit={(v) => setParams({ q: v || null })} />
            <fieldset className="flex items-center gap-3 text-ui-sm text-ink-secondary">
              <legend className="sr-only">{t("allFiles.searchIn")}</legend>
              <span className="text-ink-tertiary">{t("allFiles.searchIn")}</span>
              <Check
                label={t("allFiles.inFilename")}
                checked={inParam !== "tags"}
                onChange={(on) =>
                  setParams({ in: on ? (inParam === "tags" ? "both" : inParam) : "tags" })
                }
                disabled={inParam === "filename"}
              />
              <Check
                label={t("allFiles.inTags")}
                checked={inParam !== "filename"}
                onChange={(on) =>
                  setParams({ in: on ? (inParam === "filename" ? null : inParam) : "filename" })
                }
                disabled={inParam === "tags"}
              />
            </fieldset>
          </div>

          <div className="flex flex-wrap items-center gap-x-5 gap-y-3 text-ui-sm">
            <label className="flex items-center gap-2 text-ink-secondary">
              {t("allFiles.kind")}
              <select
                value={kind}
                onChange={(e) => setParams({ kind: e.target.value || null })}
                className={selectCls}
              >
                <option value="">{t("allFiles.kindAll")}</option>
                <option value="image">{t("allFiles.kindImage")}</option>
                <option value="raw">{t("allFiles.kindRaw")}</option>
                <option value="video">{t("allFiles.kindVideo")}</option>
                <option value="other">{t("allFiles.kindOther")}</option>
              </select>
            </label>
            <label className="flex items-center gap-2 text-ink-secondary">
              {t("allFiles.folder")}
              <select
                value={folder}
                onChange={(e) => setParams({ folder: e.target.value || null })}
                className={`${selectCls} max-w-[16rem]`}
              >
                <option value="">{t("allFiles.folderAll")}</option>
                <option value="none">{t("folders.noFolder")}</option>
                {folderOptions.map(([id, path]) => (
                  <option key={id} value={id}>
                    {path}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-ink-secondary">
              {t("allFiles.uploadedFrom")}
              <input
                type="date"
                value={from}
                max={to || undefined}
                onChange={(e) => setParams({ from: e.target.value || null })}
                className={selectCls}
              />
            </label>
            <label className="flex items-center gap-2 text-ink-secondary">
              {t("allFiles.uploadedTo")}
              <input
                type="date"
                value={to}
                min={from || undefined}
                onChange={(e) => setParams({ to: e.target.value || null })}
                className={selectCls}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-ui-sm">
            <span className="text-ink-secondary">{t("allFiles.tagsFilter")}</span>
            <TagPicker
              current={filterTags}
              label={t("allFiles.tagsFilterAdd")}
              onAssign={(id) => setParams({ tags: [...tagIds, id].join(",") })}
              onRemove={(id) => setParams({ tags: tagIds.filter((x) => x !== id).join(",") || null })}
            />
            {filterTags.length > 1 && (
              <span className="text-ui-xs text-ink-tertiary">{t("allFiles.tagsAllOf")}</span>
            )}
            <div className="flex-1" />
            {filtersActive && (
              <button
                type="button"
                onClick={() => router.replace("/studio/files", { scroll: false })}
                className="text-ui-xs text-ink-tertiary hover:text-ink-primary underline-offset-2 hover:underline"
              >
                {t("allFiles.reset")}
              </button>
            )}
          </div>
        </section>

        {/* Treffer + Auswahlleiste */}
        <div className="flex flex-wrap items-center gap-3 min-h-9">
          <span className="text-ui text-ink-secondary tabular-nums">
            {files === null ? t("common.loading") : t("allFiles.total", { n: fmt.number(total) })}
          </span>
          {selected.size > 0 ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-accent/40 bg-accent/5 px-3 py-1.5">
              <span className="text-ui-sm text-ink-primary tabular-nums">
                {t("allFiles.selected", { n: fmt.number(selected.size) })}
              </span>
              {selected.size < total && (
                <button
                  type="button"
                  onClick={() => void selectAllMatches()}
                  disabled={busy}
                  className="text-ui-xs text-accent hover:underline underline-offset-2"
                >
                  {t("allFiles.selectAll", { n: fmt.number(total) })}
                </button>
              )}
              <span className="w-px h-4 bg-line-subtle" aria-hidden />
              <TagPicker
                current={[]}
                hideChips
                allowCreate
                label={t("allFiles.bulkAdd")}
                onAssign={(id, tag) => bulk([id], [], tag)}
                onRemove={() => {}}
              />
              <TagPicker
                current={[]}
                hideChips
                label={t("allFiles.bulkRemove")}
                onAssign={(id, tag) => bulk([], [id], tag)}
                onRemove={() => {}}
              />
              <span className="w-px h-4 bg-line-subtle" aria-hidden />
              <button
                type="button"
                onClick={() => setCollectionMode("new")}
                disabled={busy}
                className="inline-flex items-center gap-1 h-6 px-2 rounded-xs text-ui-xs text-ink-secondary hover:text-ink-primary border border-line-subtle hover:border-line-strong transition-colors duration-motion"
                title={t("allFiles.collectionNewHelp")}
              >
                <CollectionIcon />
                {t("allFiles.collectionNewButton")}
              </button>
              <button
                type="button"
                onClick={() => setCollectionMode("add")}
                disabled={busy}
                className="h-6 px-2 rounded-xs text-ui-xs text-ink-tertiary hover:text-ink-primary transition-colors duration-motion"
              >
                {t("allFiles.collectionAddButton")}
              </button>
              <span className="w-px h-4 bg-line-subtle" aria-hidden />
              <button
                type="button"
                onClick={() => setSelected(new Set())}
                className="text-ui-xs text-ink-tertiary hover:text-ink-primary"
              >
                {t("allFiles.clearSelection")}
              </button>
            </div>
          ) : (
            total > 0 && (
              <button
                type="button"
                onClick={() => void selectAllMatches()}
                disabled={busy}
                className="text-ui-xs text-ink-tertiary hover:text-ink-primary hover:underline underline-offset-2"
              >
                {t("allFiles.selectAll", { n: fmt.number(total) })}
              </button>
            )
          )}
        </div>

        {/* Tabelle */}
        <div className="rounded-md border border-line-subtle bg-surface-raised overflow-x-auto">
          <table className="w-full text-ui-sm">
            <thead className="text-ui-xs text-ink-tertiary uppercase tracking-[0.08em]">
              <tr className="border-b border-line-subtle">
                <th className="w-10 px-3 py-2 text-left">
                  <input
                    type="checkbox"
                    checked={pageAllSelected}
                    onChange={togglePage}
                    aria-label={t("allFiles.selectPage")}
                    className="accent-[rgb(var(--brand-accent))]"
                  />
                </th>
                <th className="w-14 px-1 py-2" aria-label={t("allFiles.colPreview")} />
                <SortTh label={t("allFiles.colFilename")} k="filename" sort={sort} dir={dir} onSort={sortBy} />
                <SortTh label={t("allFiles.colGallery")} k="gallery" sort={sort} dir={dir} onSort={sortBy} />
                <th className="px-3 py-2 text-left font-normal">{t("allFiles.colTags")}</th>
                <SortTh label={t("allFiles.colTaken")} k="taken" sort={sort} dir={dir} onSort={sortBy} />
                <SortTh label={t("allFiles.colUploaded")} k="uploaded" sort={sort} dir={dir} onSort={sortBy} />
                <SortTh label={t("allFiles.colSize")} k="size" sort={sort} dir={dir} onSort={sortBy} align="right" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line-subtle">
              {files === null ? (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-ink-tertiary">
                    {t("common.loading")}
                  </td>
                </tr>
              ) : files.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-12 text-center">
                    <div className="text-ui text-ink-secondary">{t("allFiles.empty")}</div>
                    {filtersActive && (
                      <div className="text-ui-xs text-ink-tertiary mt-1">{t("allFiles.emptyHint")}</div>
                    )}
                  </td>
                </tr>
              ) : (
                files.map((f) => {
                  const on = selected.has(f.id);
                  return (
                    <tr
                      key={f.id}
                      className={`transition-colors duration-motion ${on ? "bg-accent/5" : "hover:bg-surface-sunken/60"}`}
                    >
                      <td className="px-3 py-1.5">
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={() => toggle(f.id)}
                          aria-label={f.filename}
                          className="accent-[rgb(var(--brand-accent))]"
                        />
                      </td>
                      <td className="px-1 py-1.5">
                        <button
                          type="button"
                          onClick={() => setViewId(f.id)}
                          aria-label={t("allFiles.openFile", { name: f.filename })}
                          className="block rounded-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <Thumb file={f} />
                        </button>
                      </td>
                      <td className="px-3 py-1.5 max-w-[22rem]">
                        <button
                          type="button"
                          onClick={() => setViewId(f.id)}
                          className="block max-w-full truncate text-left text-ink-primary hover:text-accent"
                          title={f.filename}
                        >
                          {f.filename}
                        </button>
                        <div className="text-ui-xs text-ink-tertiary">
                          {t(`allFiles.kind${f.kind === "image" ? "Image" : f.kind === "raw" ? "Raw" : f.kind === "video" ? "Video" : "Other"}`)}
                          {f.width && f.height ? ` · ${f.width}×${f.height}` : ""}
                          {f.hidden ? ` · ${t("allFiles.hidden")}` : ""}
                        </div>
                      </td>
                      <td className="px-3 py-1.5 max-w-[16rem]">
                        <Link
                          href={`/studio/${f.gallery.id}`}
                          className="block truncate text-ink-secondary hover:text-accent"
                          title={f.gallery.title}
                        >
                          {f.gallery.title}
                        </Link>
                        {f.gallery.folderId && folderPath.get(f.gallery.folderId) && (
                          <div className="truncate text-ui-xs text-ink-tertiary">
                            {folderPath.get(f.gallery.folderId)}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-1.5">
                        <div className="flex flex-wrap gap-1 max-w-[18rem]">
                          {f.tags.map((tag) => (
                            <button
                              key={tag.id}
                              type="button"
                              onClick={() =>
                                !tagIds.includes(tag.id) &&
                                setParams({ tags: [...tagIds, tag.id].join(",") })
                              }
                              title={t("allFiles.filterByTag")}
                            >
                              <TagChip tag={tag} />
                            </button>
                          ))}
                        </div>
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap text-ink-secondary tabular-nums">
                        {f.takenAt ? fmt.date(f.takenAt) : "–"}
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap text-ink-secondary tabular-nums">
                        {fmt.date(f.uploadedAt)}
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap text-right text-ink-secondary tabular-nums">
                        {fmt.bytes(f.sizeBytes)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {collectionMode && (
          <CollectionDialog
            mode={collectionMode}
            fileIds={selectionInListOrder()}
            folders={folders}
            folderPath={folderPath}
            onClose={() => setCollectionMode(null)}
            onDone={(g, added) => {
              setCollectionMode(null);
              notify(t("allFiles.collectionDone", { n: fmt.number(added), title: g.title }), "info");
              router.push(`/studio/${g.id}`);
            }}
          />
        )}

        {viewId && files && (
          <FileViewer
            files={files}
            currentId={viewId}
            selected={selected}
            onToggleSelect={toggle}
            onTagsChange={(fileId, tags) =>
              setFiles((prev) => prev?.map((x) => (x.id === fileId ? { ...x, tags } : x)) ?? prev)
            }
            onClose={() => setViewId(null)}
          />
        )}

        {pages > 1 && (
          <nav className="flex items-center justify-end gap-2 text-ui-sm" aria-label={t("allFiles.paging")}>
            <span className="text-ink-tertiary tabular-nums mr-2">
              {t("allFiles.pageOf", { page: page + 1, pages })}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={page === 0}
              onClick={() => setParams({ page: page - 1 ? String(page - 1) : null }, true)}
            >
              ← {t("allFiles.prev")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={page + 1 >= pages}
              onClick={() => setParams({ page: String(page + 1) }, true)}
            >
              {t("allFiles.next")} →
            </Button>
          </nav>
        )}
      </div>
    </>
  );
}

// -----------------------------------------------------------------------------
const selectCls =
  "h-8 px-2 rounded-sm border border-line-default bg-surface-raised text-ui-sm text-ink-primary focus:outline-none focus:border-accent";

/** Suchfeld, das erst bei Enter/Blur bzw. nach kurzer Pause filtert. */
function SearchBox({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const t = useT();
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    if (draft === value) return;
    const id = setTimeout(() => onCommit(draft.trim()), 400);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);
  return (
    <div className="relative flex-1 min-w-[16rem] max-w-xl">
      <svg
        viewBox="0 0 24 24"
        className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-ink-tertiary"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        aria-hidden
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <input
        type="search"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && onCommit(draft.trim())}
        placeholder={t("allFiles.searchPlaceholder")}
        aria-label={t("allFiles.searchPlaceholder")}
        className="w-full h-9 pl-8 pr-3 rounded-sm border border-line-default bg-surface-raised text-ui text-ink-primary placeholder:text-ink-tertiary focus:outline-none focus:border-accent"
      />
    </div>
  );
}

function Check({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className={`inline-flex items-center gap-1.5 ${disabled ? "opacity-60" : "cursor-pointer"}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="accent-[rgb(var(--brand-accent))]"
      />
      {label}
    </label>
  );
}

function SortTh({
  label,
  k,
  sort,
  dir,
  onSort,
  align = "left",
}: {
  label: string;
  k: SortKey;
  sort: SortKey;
  dir: "asc" | "desc";
  onSort: (k: SortKey) => void;
  align?: "left" | "right";
}) {
  const active = sort === k;
  return (
    <th
      className={`px-3 py-2 font-normal ${align === "right" ? "text-right" : "text-left"}`}
      aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        onClick={() => onSort(k)}
        className={`inline-flex items-center gap-1 uppercase tracking-[0.08em] hover:text-ink-primary ${active ? "text-ink-primary" : ""}`}
      >
        {label}
        <svg
          viewBox="0 0 12 12"
          className={`w-2.5 h-2.5 transition-transform ${active ? "opacity-100" : "opacity-0"} ${active && dir === "asc" ? "rotate-180" : ""}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M3 4.5 6 7.5 9 4.5" />
        </svg>
      </button>
    </th>
  );
}

function Thumb({ file }: { file: BrowseFile }) {
  const [broken, setBroken] = useState(false);
  if (file.thumbUrl && !broken) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={file.thumbUrl}
        alt=""
        loading="lazy"
        onError={() => setBroken(true)}
        className="w-11 h-11 rounded-xs object-cover bg-surface-sunken"
      />
    );
  }
  return (
    <div className="w-11 h-11 rounded-xs bg-surface-sunken flex items-center justify-center text-ink-tertiary">
      <svg
        viewBox="0 0 24 24"
        className="w-5 h-5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        {file.kind === "video" ? (
          <>
            <rect x="3" y="6" width="13" height="12" rx="2" />
            <path d="m16 10 5-3v10l-5-3" />
          </>
        ) : (
          <>
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <circle cx="9" cy="10" r="2" />
            <path d="m21 16-5-5-9 9" />
          </>
        )}
      </svg>
    </div>
  );
}

function CollectionIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      className="w-3 h-3"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="2" y="4.5" width="9.5" height="9.5" rx="1.5" />
      <path d="M4.5 2h8a1.5 1.5 0 0 1 1.5 1.5v8" />
    </svg>
  );
}
