"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useT } from "@/lib/i18n";
import { api } from "@/lib/api";
import { subTabRedirect } from "@/lib/subtab-redirect";

type Role = "owner" | "admin" | "member";

interface SubTab {
  href: string;
  label: string;
  /** Nur sichtbar für diese Rollen (Default: alle). */
  rolesAllowed?: Role[];
  /** Nur sichtbar wenn dieser Feature-Flag aktiv ist. */
  requiresFeature?: string;
  /** Nur in der SaaS sichtbar (BILLING_ENABLED). Self-hosted ausgeblendet. */
  saasOnly?: boolean;
}

interface SubGroup {
  /** Pfade, bei denen diese Tab-Leiste erscheint. */
  match: string[];
  tabs: SubTab[];
}

/**
 * Untermenüs der zusammengefassten Studio-Bereiche. Erscheinen als
 * horizontale Tab-Leiste oben auf der Seite (über dem Content), analog
 * zur Galerie-Detailansicht. Auf schmalen Screens horizontal scrollbar.
 *
 * Die Seiten selbst bleiben unter ihren bisherigen URLs — hier wird nur
 * navigiert, nichts verschoben. Alte Links bleiben gültig.
 */
const SUB_GROUPS: SubGroup[] = [
  {
    // Gestaltung
    match: ["/studio/brandings", "/studio/templates", "/studio/tags", "/studio/appearance"],
    tabs: [
      { href: "/studio/brandings", label: "nav.branding" },
      { href: "/studio/appearance", label: "subtabs.studioLogin", rolesAllowed: ["owner", "admin"] },
      { href: "/studio/templates", label: "nav.templates" },
      { href: "/studio/tags", label: "nav.tags" },
    ],
  },
  {
    // Einstellungen (Verwaltung)
    match: [
      "/studio/settings",
      "/studio/team",
      "/studio/webhooks",
      "/studio/exports",
      "/studio/audit",
      "/studio/avv",
    ],
    tabs: [
      { href: "/studio/settings", label: "subtabs.general" },
      { href: "/studio/team", label: "subtabs.team", rolesAllowed: ["owner", "admin"] },
      { href: "/studio/webhooks", label: "subtabs.integrations", rolesAllowed: ["owner", "admin"] },
      { href: "/studio/exports", label: "subtabs.dataExport" },
      { href: "/studio/audit", label: "nav.audit", rolesAllowed: ["owner", "admin"] },
      { href: "/studio/avv", label: "subtabs.dpa", rolesAllowed: ["owner", "admin"], saasOnly: true },
    ],
  },
  {
    // Konto
    match: ["/studio/account", "/studio/billing"],
    tabs: [
      { href: "/studio/account", label: "subtabs.myAccount" },
      { href: "/studio/billing", label: "nav.billing", rolesAllowed: ["owner", "admin"] },
    ],
  },
];

function isOn(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(href + "/");
}

export function StudioSubTabs() {
  const t = useT();
  const pathname = usePathname();
  const router = useRouter();
  const [userRole, setUserRole] = useState<Role | null>(null);
  // Set only when /me answered. userRole falls back to "member" on a failed
  // request, and that guess must not redirect an owner away from a page.
  const [confirmedRole, setConfirmedRole] = useState<Role | null>(null);
  const [features, setFeatures] = useState<string[]>([]);
  // null = noch unbekannt → saasOnly-Tabs erst zeigen, wenn bestätigt SaaS
  // (gleiches Erscheinen-nach-Laden-Muster wie bei rolesAllowed).
  const [billingEnabled, setBillingEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [r, info] = await Promise.all([
          api.me(),
          api.getInstanceInfo().catch(() => null),
        ]);
        if (cancelled) return;
        setUserRole(r.user.role);
        setConfirmedRole(r.user.role);
        setFeatures(r.features ?? []);
        setBillingEnabled(info ? info.billingEnabled : null);
      } catch {
        if (!cancelled) setUserRole("member");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const group = SUB_GROUPS.find((g) =>
    g.match.some((p) => isOn(pathname, p))
  );

  // A tab the role may not see is hidden below, but its address still works.
  // Send the user to the first tab of the group they are allowed to open.
  const redirectTo = group
    ? subTabRedirect(group.tabs, pathname, confirmedRole)
    : null;
  useEffect(() => {
    if (redirectTo) router.replace(redirectTo);
  }, [redirectTo, router]);

  if (!group) return null;

  const tabs = group.tabs.filter((tab) => {
    if (tab.rolesAllowed) {
      if (!userRole) return false;
      if (!tab.rolesAllowed.includes(userRole)) return false;
    }
    if (tab.requiresFeature && !features.includes(tab.requiresFeature)) {
      return false;
    }
    if (tab.saasOnly && billingEnabled !== true) {
      return false;
    }
    return true;
  });

  // Bei nur einem sichtbaren Tab lohnt die Leiste nicht.
  if (tabs.length <= 1) return null;

  return (
    <div className="border-b border-line-subtle overflow-x-auto">
      <nav
        className="flex items-center gap-0.5 px-6 sm:px-8 lg:px-12 min-w-max"
        aria-label={t("subtabs.aria")}
      >
        {tabs.map((tab) => {
          const active = isOn(pathname, tab.href);
          return (
            <Link
              key={tab.href}
              href={tab.href}
              aria-current={active ? "page" : undefined}
              className={`whitespace-nowrap px-3 py-2.5 text-ui-sm border-b-2 -mb-px transition-colors duration-motion ease-out ${
                active
                  ? "border-accent text-ink-primary font-medium"
                  : "border-transparent text-ink-secondary hover:text-ink-primary"
              }`}
            >
              {t(tab.label)}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
