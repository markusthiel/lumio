/** The bulk action takes at most 500 files per call. */
const CHUNK = 500;

/**
 * Deletes files in several calls, one after the other. Each call deletes all
 * of its files or none; when one fails, the calls before it have gone through.
 * `onPartial` then gets the ids that are already gone, so the view can drop
 * them, before the error is passed on.
 */
export async function deleteInChunks(
  ids: string[],
  deleteFiles: (ids: string[]) => Promise<unknown>,
  onPartial: (deleted: Set<string>) => void
): Promise<void> {
  for (let i = 0; i < ids.length; i += CHUNK) {
    try {
      await deleteFiles(ids.slice(i, i + CHUNK));
    } catch (err) {
      if (i > 0) onPartial(new Set(ids.slice(0, i)));
      throw err;
    }
  }
}

/** Duplicate groups without the deleted files; a single file left is no
 *  duplicate any more. */
export function withoutFiles<G extends { count: number; files: { id: string }[] }>(
  groups: G[],
  deleted: Set<string>
): G[] {
  return groups
    .map((g) => {
      const files = g.files.filter((f) => !deleted.has(f.id));
      return { ...g, files, count: files.length };
    })
    .filter((g) => g.count > 1);
}
