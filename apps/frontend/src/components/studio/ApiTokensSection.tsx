"use client";

import { useEffect, useState } from "react";
import { api, type ApiTokenSummary } from "@/lib/api";
import { useT, useFormat} from "@/lib/i18n";
import type { Formatters } from "@/lib/i18n/format";
import { useConfirm } from "@/components/ui/dialogs";
import { useErrorText } from "@/lib/error-i18n";

/**
 * Studio-Settings-Sektion zum Verwalten von API-Tokens.
 *
 * Tokens werden für Plugins (Lightroom) und CLI-Tools verwendet. Sie
 * haben dieselben Rechte wie der User, sind aber einzeln widerrufbar.
 *
 * Wichtig: Der Plaintext-Token wird vom Server nur EINMAL beim
 * Erstellen geliefert. Wir zeigen ihn dem User direkt nach dem POST in
 * einer Kopierfläche; wenn er den dort verpasst, muss er einen neuen
 * Token erzeugen.
 */
export function ApiTokensSection() {
  const confirm = useConfirm();
  const fmt = useFormat();
  const t = useT();
  const errText = useErrorText();
  const [error, setError] = useState<string | null>(null);
  const [tokens, setTokens] = useState<ApiTokenSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [justCreated, setJustCreated] = useState<{
    token: string;
    name: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void load();
  }, []);

  async function load() {
    setLoading(true);
    try {
      const res = await api.listApiTokens();
      setTokens(res.tokens);
    } catch (err) {
      console.error("listApiTokens failed:", err);
    } finally {
      setLoading(false);
    }
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim()) return;
    setError(null);
    setCreating(true);
    try {
      const res = await api.createApiToken(newName.trim());
      setJustCreated({ token: res.token, name: res.name });
      setNewName("");
      await load();
    } catch (err) {
      console.error("createApiToken failed:", err);
      setError(errText(err, t("common.error")));
    } finally {
      setCreating(false);
    }
  }

  async function revoke(id: string, name: string) {
    if (!(await confirm({ message: t("apiTokens.revokeConfirm", { name }) }))) return;
    setError(null);
    try {
      await api.revokeApiToken(id);
      await load();
    } catch (err) {
      console.error("revokeApiToken failed:", err);
      setError(errText(err, t("common.error")));
    }
  }

  async function copyToken() {
    if (!justCreated) return;
    await navigator.clipboard.writeText(justCreated.token);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <section className="rounded-lg border border-line-subtle bg-surface-raised p-5 space-y-4">
      <div>
        <h2 className="text-sm font-medium">{t("apiTokens.title")}</h2>
        <p className="text-xs text-ink-tertiary mt-0.5">
          {t("apiTokens.desc")}
        </p>
      </div>

      {/* Frisch erstellter Token — wird einmal angezeigt */}
      {justCreated && (
        <div className="rounded-md border border-semantic-warning/30 bg-semantic-warning/10 p-3 space-y-2">
          <div className="text-xs font-medium text-semantic-warning">
            {t("apiTokens.created", { name: justCreated.name })}
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 font-mono text-xs bg-surface-raised border border-semantic-warning/30 rounded px-2 py-1.5 overflow-x-auto whitespace-nowrap">
              {justCreated.token}
            </code>
            <button
              type="button"
              onClick={copyToken}
              className="text-xs px-2 py-1.5 rounded border border-semantic-warning/40 bg-surface-raised hover:bg-semantic-warning/15 whitespace-nowrap"
            >
              {copied ? "✓" : t("apiTokens.copy")}
            </button>
            <button
              type="button"
              onClick={() => setJustCreated(null)}
              className="text-xs px-2 py-1.5 rounded border border-semantic-warning/40 bg-surface-raised hover:bg-semantic-warning/15"
              aria-label={t("common.close")}
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="text-xs text-semantic-danger bg-rose-50 border border-rose-200 rounded p-2"
        >
          {error}
        </div>
      )}

      {/* Neuer Token */}
      <form onSubmit={create} className="flex items-center gap-2">
        <input
          type="text"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder={t("apiTokens.placeholder")}
          maxLength={100}
          className="flex-1 rounded-md border border-line-subtle px-3 py-1.5 text-sm"
        />
        <button
          type="submit"
          disabled={creating || !newName.trim()}
          className="text-sm px-3 py-1.5 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50 whitespace-nowrap"
        >
          {creating ? "…" : t("apiTokens.createBtn")}
        </button>
      </form>

      {/* Liste */}
      {!loading && tokens.length === 0 && (
        <p className="text-xs text-ink-tertiary italic">{t("apiTokens.empty")}</p>
      )}
      {tokens.length > 0 && (
        <ul className="divide-y divide-line-subtle border border-line-subtle rounded-md">
          {tokens.map((tok) => (
            <li
              key={tok.id}
              className="p-3 flex items-center justify-between gap-3 text-sm"
            >
              <div className="flex-1 min-w-0">
                <div className="font-medium truncate">{tok.name}</div>
                <div className="text-xs text-ink-tertiary mt-0.5">
                  {t("apiTokens.createdAt", { date: formatDate(fmt, tok.createdAt) })}
                  {tok.lastUsedAt
                    ? t("apiTokens.lastUsed", { date: formatDate(fmt, tok.lastUsedAt) })
                    : t("apiTokens.neverUsed")}
                </div>
              </div>
              <button
                type="button"
                onClick={() => revoke(tok.id, tok.name)}
                className="text-xs text-semantic-danger hover:underline whitespace-nowrap"
              >
                {t("apiTokens.revoke")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function formatDate(fmt: Formatters, iso: string): string {
  return fmt.date(iso, { year: "numeric", month: "short", day: "numeric" });
}
