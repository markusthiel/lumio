/**
 * Where to send a user who opened a studio sub-tab their role may not see.
 *
 * The API enforces the roles; this only keeps a member who follows an old
 * link or types the address from landing on a page that can only show a
 * 403. Returns null when no redirect is needed or none is possible.
 */
export interface RedirectTab {
  href: string;
  rolesAllowed?: readonly string[];
  requiresFeature?: string;
  saasOnly?: boolean;
}

export function subTabRedirect(
  tabs: readonly RedirectTab[],
  pathname: string,
  role: string | null
): string | null {
  if (!role) return null;
  const current = tabs.find(
    (tab) => pathname === tab.href || pathname.startsWith(tab.href + "/")
  );
  if (!current?.rolesAllowed || current.rolesAllowed.includes(role)) {
    return null;
  }
  // Only fall back to tabs that are certain to exist for this user.
  const target = tabs.find(
    (tab) =>
      !tab.requiresFeature &&
      !tab.saasOnly &&
      (!tab.rolesAllowed || tab.rolesAllowed.includes(role))
  );
  return target?.href ?? null;
}
