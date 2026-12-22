"use client";

/**
 * /super/login — Login-Seite für Plattform-Operatoren.
 *
 * Eigener Login getrennt vom Studio-Login: anderer Cookie, andere
 * Identität. Die Page nutzt absichtlich keine i18n-Strings — der
 * Super-Admin-Bereich ist intern, einsprachig (Deutsch), und braucht
 * keine Branding-Anpassung.
 */
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useErrorText } from "@/lib/error-i18n";

export default function SuperLoginPage() {
  const errText = useErrorText();
  const t = useT();
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Schritt 2 (#85): gesetzt, sobald das Passwort stimmt und 2FA aktiv ist.
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState("");

  // Wenn bereits eingeloggt — direkt weiterleiten. Spart einen
  // unnötigen Klick bei Browser-Reload.
  useEffect(() => {
    (async () => {
      try {
        await api.superMe();
        router.replace("/super");
      } catch {
        // nicht eingeloggt — Page rendern
      }
    })();
  }, [router]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.superLogin(email, password);
      if ("requiresTotp" in res) {
        setChallenge(res.challenge);
        setCode("");
        return;
      }
      router.replace(res.totpSetupRequired ? "/super/account" : "/super");
    } catch (err) {
      setError(
        errText(err, "Login fehlgeschlagen")
      );
    } finally {
      setBusy(false);
    }
  }

  async function submitTotp(e: React.FormEvent) {
    e.preventDefault();
    if (!challenge) return;
    setBusy(true);
    setError(null);
    try {
      await api.superLoginTotp(challenge, code.trim());
      router.replace("/super");
    } catch (err) {
      const code_ = (err as { code?: string }).code;
      if (code_ === "invalid_challenge") {
        // Challenge abgelaufen (1 Min) → zurück zum Passwort
        setChallenge(null);
        setPassword("");
        setError(t("login.verifyFailed"));
      } else {
        setError(errText(err, t("login.error.invalidTotp")));
      }
    } finally {
      setBusy(false);
    }
  }

  if (challenge) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-surface-canvas">
        <form
          onSubmit={submitTotp}
          className="w-full max-w-sm rounded-md border border-line-strong bg-surface-raised p-6 space-y-4"
        >
          <div>
            <h1 className="text-ui-lg font-semibold text-ink-primary">
              {t("login.totp.title")}
            </h1>
            <p className="text-ui-sm text-ink-tertiary mt-1">
              {t("login.totp.description")}
            </p>
          </div>

          <label className="block">
            <span className="text-ui-sm text-ink-secondary">{t("login.totp.code")}</span>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
              autoFocus
              autoComplete="one-time-code"
              inputMode="numeric"
              placeholder="123456"
              className="mt-1 w-full h-10 px-3 rounded bg-surface-sunken border border-line-subtle text-ui font-mono tracking-widest text-center text-ink-primary focus:border-accent focus:outline-none"
            />
          </label>
          <p className="text-ui-xs text-ink-tertiary">{t("login.totp.backupHint")}</p>

          {error && (
            <div className="text-ui-sm text-semantic-danger">{error}</div>
          )}

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                setChallenge(null);
                setPassword("");
                setError(null);
              }}
              className="h-10 px-4 rounded border border-line-subtle text-ui-sm text-ink-secondary hover:bg-surface-sunken"
            >
              {t("login.back")}
            </button>
            <button
              type="submit"
              disabled={busy || code.trim().length < 6}
              className="flex-1 h-10 rounded bg-accent text-accent-contrast font-medium hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed transition-colors duration-motion"
            >
              {busy ? t("common.verifying") : t("common.verify")}
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-surface-canvas">
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-md border border-line-strong bg-surface-raised p-6 space-y-4"
      >
        <div>
          <h1 className="text-ui-lg font-semibold text-ink-primary">
            {t("super.loginTitle")}
          </h1>
          <p className="text-ui-sm text-ink-tertiary mt-1">
            {t("super.loginSubtitle")}
          </p>
        </div>

        <label className="block">
          <span className="text-ui-sm text-ink-secondary">{t("super.loginEmail")}</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoFocus
            autoComplete="username"
            className="mt-1 w-full h-10 px-3 rounded bg-surface-sunken border border-line-subtle text-ui text-ink-primary focus:border-accent focus:outline-none"
          />
        </label>

        <label className="block">
          <span className="text-ui-sm text-ink-secondary">{t("super.loginPassword")}</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            autoComplete="current-password"
            className="mt-1 w-full h-10 px-3 rounded bg-surface-sunken border border-line-subtle text-ui text-ink-primary focus:border-accent focus:outline-none"
          />
        </label>

        {error && (
          <div className="text-ui-sm text-semantic-danger">{error}</div>
        )}

        <button
          type="submit"
          disabled={busy || !email || !password}
          className="w-full h-10 rounded bg-accent text-accent-contrast font-medium hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed transition-colors duration-motion"
        >
          {busy ? "Wird angemeldet…" : "Anmelden"}
        </button>
      </form>
    </div>
  );
}
