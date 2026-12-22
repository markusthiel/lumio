/** A photo the API names when it refuses a delete or reject. */
export interface BlockedFile {
  id: string;
  filename: string;
}

/** The names for an error message, at most five of them. */
export function blockedFileNames(files: BlockedFile[]): string {
  const shown = files.slice(0, 5).map((f) => f.filename).join(", ");
  const more = files.length - 5;
  return more > 0 ? `${shown} … (+${more})` : shown;
}
