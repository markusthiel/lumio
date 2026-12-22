/** "wrong_current_password" -> "wrongCurrentPassword" */
export function camel(code: string): string {
  return code
    .split(/[_-]/)
    .filter(Boolean)
    .map((part, i) => (i === 0 ? part : part[0].toUpperCase() + part.slice(1)))
    .join("");
}

/**
 * Text for files.errorMessage and print_order_items.printFileError in the
 * studio. The worker writes a code (apps/worker/error_codes.py) where it
 * knows the reason and the plain error text otherwise; the latter is shown
 * as it is, because it tells the studio what went wrong.
 */
export function fileErrorText(t: (key: string) => string, message: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(message)) return message;
  const key = `apiError.${camel(message)}`;
  const translated = t(key);
  // t() returns the key itself when there is no text for it.
  return translated === key ? message : translated;
}
