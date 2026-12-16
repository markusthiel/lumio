"use client";

/**
 * #104 – Sammelgalerie aus der Auswahl in „Alle Dateien“.
 *
 *   mode="new" → neue Sammelgalerie anlegen (Titel, Ordner) und verknüpfen
 *   mode="add" → zu einer bestehenden Sammelgalerie hinzufügen
 *
 * Es entstehen keine Kopien: die Sammelgalerie verweist auf die Dateien.
 */
import { useEffect, useMemo, useState } from "react";
import { api, type Gallery, type GalleryFolder } from "@/lib/api";
import { useFormat, useT } from "@/lib/i18n";
import { useErrorText } from "@/lib/error-i18n";
import { Modal, DialogActions } from "@/components/ui/Modal";
import { Button } from "@/components/ui";

export function CollectionDialog({
  mode,
  fileIds,
  folders,
  folderPath,
  onDone,
  onClose,
}: {
  mode: "new" | "add";
  fileIds: string[];
  folders: GalleryFolder[];
  folderPath: Map<string, string>;
  onDone: (gallery: { id: string; title: string }, added: number) => void;
  onClose: () => void;
}) {
  const t = useT();
  const fmt = useFormat();
  const errText = useErrorText();
  const [title, setTitle] = useState("");
  const [folderId, setFolderId] = useState("");
  const [collections, setCollections] = useState<Gallery[] | null>(null);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (mode !== "add") return;
    void api
      .listGalleries()
      .then((r) => {
        const list = r.galleries.filter((g) => g.kind === "collection");
        list.sort((a, b) => fmt.compare(a.title, b.title));
        setCollections(list);
        if (list[0]) setTarget(list[0].id);
      })
      .catch(() => setCollections([]));
  }, [mode, fmt]);

  const folderOptions = useMemo(
    () => folders.map((f) => [f.id, folderPath.get(f.id) ?? f.name] as const).sort((a, b) => fmt.compare(a[1], b[1])),
    [folders, folderPath, fmt]
  );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      let gallery: { id: string; title: string };
      if (mode === "new") {
        const res = await api.createGallery({
          title: title.trim(),
          kind: "collection",
          folderId: folderId || null,
        });
        gallery = res.gallery;
      } else {
        const g = collections?.find((x) => x.id === target);
        if (!g) return;
        gallery = g;
      }
      const r = await api.linkFilesToCollection(gallery.id, fileIds);
      onDone(gallery, r.added);
    } catch (err) {
      setError(errText(err, t("common.error")));
      setBusy(false);
    }
  }

  const n = fmt.number(fileIds.length);
  const canSubmit =
    !busy && (mode === "new" ? title.trim().length > 0 : !!target);

  return (
    <Modal onClose={onClose} labelledBy="collection-dialog-title">
      <form onSubmit={submit}>
        <h2 id="collection-dialog-title" className="text-ui-lg font-medium text-ink-primary">
          {mode === "new" ? t("allFiles.collectionNewTitle") : t("allFiles.collectionAddTitle")}
        </h2>
        <p className="mt-1.5 text-ui-sm text-ink-secondary">
          {t(mode === "new" ? "allFiles.collectionNewHint" : "allFiles.collectionAddHint", { n })}
        </p>

        <div className="mt-4 space-y-3">
          {mode === "new" ? (
            <>
              <label className="block">
                <span className="block text-ui-sm text-ink-secondary mb-1">
                  {t("allFiles.collectionName")}
                </span>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  maxLength={200}
                  required
                  placeholder={t("allFiles.collectionNamePlaceholder")}
                  className="w-full h-9 px-3 rounded-sm border border-line-default bg-surface-raised text-ui text-ink-primary placeholder:text-ink-tertiary focus:outline-none focus:border-accent"
                />
              </label>
              <label className="block">
                <span className="block text-ui-sm text-ink-secondary mb-1">{t("allFiles.folder")}</span>
                <select
                  value={folderId}
                  onChange={(e) => setFolderId(e.target.value)}
                  className="w-full h-9 px-2 rounded-sm border border-line-default bg-surface-raised text-ui text-ink-primary focus:outline-none focus:border-accent"
                >
                  <option value="">{t("folders.noFolder")}</option>
                  {folderOptions.map(([id, path]) => (
                    <option key={id} value={id}>
                      {path}
                    </option>
                  ))}
                </select>
              </label>
            </>
          ) : collections === null ? (
            <div className="text-ui-sm text-ink-tertiary">{t("common.loading")}</div>
          ) : collections.length === 0 ? (
            <div className="text-ui-sm text-ink-secondary">{t("allFiles.collectionNone")}</div>
          ) : (
            <label className="block">
              <span className="block text-ui-sm text-ink-secondary mb-1">
                {t("allFiles.collectionPick")}
              </span>
              <select
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                className="w-full h-9 px-2 rounded-sm border border-line-default bg-surface-raised text-ui text-ink-primary focus:outline-none focus:border-accent"
              >
                {collections.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.title}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {error && <p className="mt-3 text-ui-sm text-semantic-danger">{error}</p>}

        <DialogActions>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!canSubmit}>
            {mode === "new" ? t("allFiles.collectionCreate") : t("allFiles.collectionAdd")}
          </Button>
        </DialogActions>
      </form>
    </Modal>
  );
}
