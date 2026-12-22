"use client";

import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { BillingOnlyContext } from "@/components/studio/BillingOnlyContext";
import { LegalFooter } from "@/components/LegalFooter";
import { Button } from "@/components/ui";
import { Logo } from "@/components/ui/Logo";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";

/**
 * The studio frame for the owner of a studio that billing suspended: the
 * billing page and signing out, no navigation to pages the API refuses.
 */
export function SuspendedShell({
  logoUrl,
  children,
}: {
  logoUrl: string | null;
  children: ReactNode;
}) {
  const t = useT();
  const router = useRouter();

  async function logout() {
    try {
      await api.logout();
    } finally {
      router.replace("/login");
    }
  }

  return (
    <BillingOnlyContext.Provider value={true}>
      <div className="min-h-screen flex flex-col bg-surface-canvas text-ink-primary">
        <div className="h-14 flex items-center justify-between px-6 sm:px-8 lg:px-12 bg-surface-sunken border-b border-line-subtle">
          {logoUrl ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={logoUrl}
              alt={t("studio.studioLogo")}
              className="h-7 max-w-[150px] object-contain"
            />
          ) : (
            <Logo variant="full" className="h-6 w-auto text-ink-primary" />
          )}
          <Button variant="ghost" size="sm" onClick={logout}>
            {t("nav.logout")}
          </Button>
        </div>
        <main className="flex-1 min-w-0">{children}</main>
        <LegalFooter className="py-4" />
      </div>
    </BillingOnlyContext.Provider>
  );
}
