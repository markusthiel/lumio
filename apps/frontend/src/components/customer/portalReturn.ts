/**
 * Kundenportal (#100): wohin „Kundenbereich“ in einer Galerie zurückführt.
 * Übersicht und Ordneransicht schreiben ihre Adresse beim Anzeigen hinein.
 */
export const PORTAL_RETURN_KEY = "lumio:portal-return";

export function rememberPortalPage(path: string): void {
  try {
    sessionStorage.setItem(PORTAL_RETURN_KEY, path);
  } catch {
    /* Storage gesperrt: Galerie führt zur Übersicht */
  }
}
