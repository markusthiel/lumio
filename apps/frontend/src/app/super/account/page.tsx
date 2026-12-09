"use client";

/**
 * /super/account — eigenes Konto des Super-Admins: Zwei-Faktor-Anmeldung
 * (#85). Ziel der Weiterleitung, wenn SUPER_ADMIN_REQUIRE_2FA aktiv ist
 * und noch kein zweiter Faktor eingerichtet wurde.
 */
import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import { SuperShell } from "@/components/super/SuperShell";
import {
  TwoFactorSection,
  type TwoFactorOps,
} from "@/components/studio/TwoFactorSection";
import { useT } from "@/lib/i18n";

export default function SuperAccountPage() {
  return (
    <SuperShell>
      <AccountView />
    </SuperShell>
  );
}

function AccountView() {
  const t = useT();
  const [required, setRequired] = useState(false);
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    api
      .superMe()
      .then((r) => setRequired(r.totpRequired))
      .catch(() => {});
  }, []);

  const ops = useMemo<TwoFactorOps>(
    () => ({
      load: async () => {
        const r = await api.superMe();
        return {
          enabled: r.admin.totpEnabled,
          remaining: r.admin.backupCodesRemaining,
        };
      },
      setup: () => api.superSetupTotp(),
      activate: (token) => api.superActivateTotp(token),
      disable: (token) => api.superDisableTotp(token),
    }),
    []
  );

  return (
    <div className="px-4 sm:px-8 py-6 max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{t("super.accountTitle")}</h1>
        <p className="text-ui-sm text-ink-tertiary mt-2">
          {t("super.accountSubtitle")}
        </p>
      </div>

      {enabled === false && (
        <div
          className={`text-ui-sm rounded-md border px-3 py-2 ${
            required
              ? "text-semantic-danger bg-semantic-danger/10 border-semantic-danger/30"
              : "text-ink-secondary bg-semantic-warning/10 border-semantic-warning/30"
          }`}
        >
          {required
            ? t("super.accountTotpRequired")
            : t("super.accountTotpRecommended")}
        </div>
      )}

      <TwoFactorSection
        ops={ops}
        onChange={setEnabled}
        disableLockedHint={required ? t("super.accountDisableLocked") : undefined}
      />
    </div>
  );
}
