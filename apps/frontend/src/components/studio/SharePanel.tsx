"use client";

import { useEffect, useState } from "react";
import { api, type CustomerGrant, type CustomerPick, type GalleryAccess } from "@/lib/api";
import { AccessCustomers } from "@/components/studio/AccessCustomers";
import { EmailChipsInput } from "@/components/studio/EmailChipsInput";
import { useT, useFormat} from "@/lib/i18n";
import { useErrorText } from "@/lib/error-i18n";
import { useNotify } from "@/components/ui/dialogs";

export function SharePanel({
  galleryId,
  gallerySlug,
  initialPublicAccess = true,
  initialHasPassword = false,
}: {
  galleryId: string;
  gallerySlug: string;
  initialPublicAccess?: boolean;
  initialHasPassword?: boolean;
}) {
  const errText = useErrorText();
  const notify = useNotify();
  const fmt = useFormat();
  const t = useT();
  const [publicAccess, setPublicAccess] = useState(initialPublicAccess);
  const [savingAccessMode, setSavingAccessMode] = useState(false);

  // Passwortschutz
  const [hasPassword, setHasPassword] = useState(initialHasPassword);
  const [pwInput, setPwInput] = useState("");
  const [savingPw, setSavingPw] = useState(false);

  async function savePassword() {
    const pw = pwInput.trim();
    if (!pw) return;
    setSavingPw(true);
    try {
      await api.updateGallery(galleryId, { password: pw });
      setHasPassword(true);
      setPwInput("");
    } finally {
      setSavingPw(false);
    }
  }

  async function removePassword() {
    setSavingPw(true);
    try {
      await api.updateGallery(galleryId, { password: null });
      setHasPassword(false);
      setPwInput("");
    } finally {
      setSavingPw(false);
    }
  }

  async function toggleAccessMode(next: boolean) {
    setSavingAccessMode(true);
    const prev = publicAccess;
    setPublicAccess(next);
    try {
      await api.updateGallery(galleryId, { publicAccess: next });
    } catch {
      setPublicAccess(prev);
    } finally {
      setSavingAccessMode(false);
    }
  }

  const [accesses, setAccesses] = useState<GalleryAccess[]>([]);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  /** Welcher Access-Eintrag schickt gerade eine Einladung? Bremst Doppelklicks. */
  const [invitingId, setInvitingId] = useState<string | null>(null);
  /** Welche Access-Einladung wurde gerade erfolgreich verschickt? Reset nach 2s. */
  const [invitedId, setInvitedId] = useState<string | null>(null);
  /** Welcher Access soll gerade eine Einladung verschicken? Dann zeigt das
   *  InviteModal. Wir uebergeben die Access-Daten damit das Modal Label/Email
   *  anzeigen kann. */
  const [inviteFor, setInviteFor] = useState<GalleryAccess | null>(null);
  /** Welcher Access ist im Zwei-Klick-Confirm-Modus für Widerrufen? */
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(
    null
  );
  // Inline-Bearbeitung des Ablaufdatums eines bestehenden Links.
  const [editingExpiryId, setEditingExpiryId] = useState<string | null>(null);
  const [expiryDraft, setExpiryDraft] = useState("");
  const [savingExpiry, setSavingExpiry] = useState(false);
  // Inline-Bearbeitung des Link-Passworts.
  const [editingPwId, setEditingPwId] = useState<string | null>(null);
  const [pwDraft, setPwDraft] = useState("");
  const [savingLinkPw, setSavingLinkPw] = useState(false);

  function startEditPw(a: GalleryAccess) {
    setEditingPwId(a.id);
    setPwDraft("");
  }

  async function saveLinkPassword(accessId: string, password: string | null) {
    setSavingLinkPw(true);
    try {
      await api.updateAccess(galleryId, accessId, { password });
      setEditingPwId(null);
      setPwDraft("");
      await load();
    } finally {
      setSavingLinkPw(false);
    }
  }

  /** ISO-UTC-String → datetime-local-Wert ("YYYY-MM-DDTHH:mm") in lokaler
   *  Zeit, damit der native Picker den richtigen Moment anzeigt. */
  function isoToLocalInput(iso: string): string {
    const d = new Date(iso);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(
      d.getHours()
    )}:${p(d.getMinutes())}`;
  }

  function startEditExpiry(a: GalleryAccess) {
    setEditingExpiryId(a.id);
    setExpiryDraft(a.expiresAt ? isoToLocalInput(a.expiresAt) : "");
  }

  async function saveExpiry(accessId: string) {
    setSavingExpiry(true);
    try {
      await api.updateAccess(galleryId, accessId, {
        expiresAt: expiryDraft ? new Date(expiryDraft).toISOString() : null,
      });
      setEditingExpiryId(null);
      await load();
    } finally {
      setSavingExpiry(false);
    }
  }

  // Kundenkonten (#100): wer einem Zugang zugeordnet werden kann und
  // welche Zuordnungen es gibt. Nur wenn das Studio Kundenkonten nutzt.
  const [customerPick, setCustomerPick] = useState<CustomerPick | null>(null);
  const [customerGrants, setCustomerGrants] = useState<CustomerGrant[]>([]);

  async function load() {
    try {
      const res = await api.listAccesses(galleryId);
      setAccesses(res.accesses);
    } finally {
      setLoading(false);
    }
    try {
      const pick = await api.pickCustomers();
      setCustomerPick(pick.enabled ? pick : null);
      if (pick.enabled) {
        setCustomerGrants((await api.listGalleryCustomerGrants(galleryId)).grants);
      }
    } catch {
      setCustomerPick(null);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [galleryId]);

  function buildShareUrl(token?: string): string {
    if (typeof window === "undefined") return `/g/${gallerySlug}`;
    const base = window.location.origin;
    return token
      ? `${base}/g/${gallerySlug}?t=${token}`
      : `${base}/g/${gallerySlug}`;
  }

  async function copyLink(label: string, url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(label);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      // ignore
    }
  }

  /** Direkt-Versand. Optional Override-Empfänger und Save-as-Default. */
  async function performSendInvitation(
    accessId: string,
    payload: {
      personalMessage?: string;
      recipients?: string[];
      updateDefaults?: boolean;
    }
  ) {
    setInvitingId(accessId);
    try {
      const res = await api.sendAccessInvitation(galleryId, accessId, payload);
      if (res.sent) {
        setInvitedId(accessId);
        setTimeout(() => setInvitedId(null), 2000);
        // Wenn defaults geupdatet wurden, neu laden damit die Card
        // die neuen Adressen zeigt
        if (payload.updateDefaults) void load();
      } else {
        notify(t("share.inviteSendFailed"));
      }
    } catch (err) {
      notify(errText(err, t("share.inviteFailed")));
    } finally {
      setInvitingId(null);
    }
  }

  /** Widerrufen mit Zwei-Klick-Confirm (kein Browser-Dialog,
   *  weil viele Browser den unterdruecken). Erster Klick markiert
   *  den Eintrag, zweiter Klick fuehrt durch. Auto-Reset nach 4s. */
  async function onDeleteClick(id: string) {
    if (confirmingDeleteId !== id) {
      setConfirmingDeleteId(id);
      setTimeout(() => {
        setConfirmingDeleteId((curr) => (curr === id ? null : curr));
      }, 4000);
      return;
    }
    setConfirmingDeleteId(null);
    try {
      await api.deleteAccess(galleryId, id);
      void load();
    } catch (err) {
      notify(errText(err, t("share.revokeFailed")));
    }
  }

  return (
    <div className="space-y-4">
      <section className="rounded-lg border border-line-subtle bg-surface-raised p-4 space-y-3">
        <div>
          <h2 className="text-sm font-medium">{t("share.accessTitle")}</h2>
          <p className="text-xs text-ink-tertiary mt-0.5">{t("share.accessSubtitle")}</p>
        </div>
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <input
            type="radio"
            name="accessMode"
            checked={publicAccess}
            disabled={savingAccessMode}
            onChange={() => void toggleAccessMode(true)}
            className="mt-1"
          />
          <span>
            <span className="font-medium">{t("share.public")}</span>
            <span className="block text-xs text-ink-tertiary">
              {t("share.publicHint")}
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <input
            type="radio"
            name="accessMode"
            checked={!publicAccess}
            disabled={savingAccessMode}
            onChange={() => void toggleAccessMode(false)}
            className="mt-1"
          />
          <span>
            <span className="font-medium">{t("share.linksOnly")}</span>
            <span className="block text-xs text-ink-tertiary">
              {t("share.linksOnlyHint")}
            </span>
          </span>
        </label>

        <div className="border-t border-line-subtle pt-3 space-y-2">
          <div>
            <div className="text-sm font-medium">
              {t("share.passwordProtection")}{" "}
              <span className="text-ink-tertiary font-normal">{t("share.optional")}</span>
            </div>
            <p className="text-xs text-ink-tertiary mt-0.5">
              {hasPassword
                ? t("share.passwordActive")
                : t("share.passwordInactive")}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={pwInput}
              onChange={(e) => setPwInput(e.target.value)}
              placeholder={hasPassword ? t("share.newPassword") : t("share.setPasswordPlaceholder")}
              className="flex-1 rounded-md border border-line-subtle px-3 py-2 text-sm"
            />
            <button
              onClick={() => void savePassword()}
              disabled={savingPw || !pwInput.trim()}
              className="text-xs px-3 py-2 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50 whitespace-nowrap"
            >
              {hasPassword ? t("share.change") : t("share.set")}
            </button>
            {hasPassword && (
              <button
                onClick={() => void removePassword()}
                disabled={savingPw}
                className="text-xs px-2 py-2 text-red-600 hover:underline disabled:opacity-50 whitespace-nowrap"
              >{t("share.remove")}</button>
            )}
          </div>
        </div>
      </section>

      <section className="rounded-lg border border-line-subtle bg-surface-raised">
      <header className="px-4 py-3 border-b border-line-subtle flex items-center justify-between">
        <h2 className="text-sm font-medium">{t("share.linksTitle")}</h2>
        <button
          onClick={() => setShowCreate(true)}
          className="text-xs px-2.5 py-1 rounded bg-accent text-accent-contrast hover:bg-accent-hover"
        >{t("share.newLink")}</button>
      </header>

      <div className="px-4 py-3">
        {/* Public link (ohne Token) */}
        <div className="border border-line-subtle rounded p-3 mb-3 bg-surface-sunken">
          <div className="text-xs font-medium text-ink-secondary">{t("share.publicLink")}</div>
          <div className="text-xs text-ink-tertiary mb-2">{t("share.publicLinkHint")}</div>
          <div className="flex items-center gap-2">
            <code className="flex-1 text-xs bg-surface-raised border border-line-subtle rounded px-2 py-1 truncate">
              {buildShareUrl()}
            </code>
            <button
              onClick={() => copyLink("public", buildShareUrl())}
              className="text-xs px-2 py-1 rounded border border-line-subtle hover:bg-surface-sunken"
            >
              {copied === "public" ? t("share.copied") : t("share.copy")}
            </button>
            <a
              href={buildShareUrl()}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs px-2 py-1 rounded border border-line-subtle hover:bg-surface-sunken inline-flex items-center gap-1"
              title={t("share.openNewTab")}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M15 3h6v6" />
                <path d="M10 14 21 3" />
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
              </svg>{t("share.open")}</a>
          </div>
        </div>

        {/* Access-Token-Links */}
        {loading ? (
          <div className="text-xs text-ink-tertiary">{t("common.loading")}</div>
        ) : accesses.length === 0 ? (
          <div className="text-xs text-ink-tertiary">
            {t("share.noLinks")}
          </div>
        ) : (
          <ul className="space-y-2">
            {accesses.map((a) => {
              const url = buildShareUrl(a.token);
              return (
                <li
                  key={a.id}
                  className="border border-line-subtle rounded p-3 space-y-2"
                >
                  <div className="flex items-center justify-between">
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{a.label}</div>
                      {a.emails.length > 0 && (
                        <div className="text-xs text-ink-tertiary truncate">
                          {a.emails.length === 1
                            ? a.emails[0]
                            : t("share.moreEmails", { first: a.emails[0], count: a.emails.length - 1 })}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {a.emails.length > 0 && (
                        <button
                          onClick={() => setInviteFor(a)}
                          disabled={invitingId === a.id}
                          className="text-xs text-accent hover:underline disabled:opacity-50"
                          title={t("share.sendInviteTitle")}
                        >
                          {invitingId === a.id
                            ? t("share.sending")
                            : invitedId === a.id
                              ? t("share.sent")
                              : t("share.sendInvite")}
                        </button>
                      )}
                      <button
                        onClick={() => onDeleteClick(a.id)}
                        className={
                          confirmingDeleteId === a.id
                            ? "text-xs text-red-600 font-medium hover:underline"
                            : "text-xs text-red-600 hover:underline"
                        }
                      >
                        {confirmingDeleteId === a.id
                          ? t("share.confirmDelete")
                          : t("share.revoke")}
                      </button>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 text-xs bg-surface-sunken border border-line-subtle rounded px-2 py-1 truncate">
                      {url}
                    </code>
                    <button
                      onClick={() => copyLink(a.id, url)}
                      className="text-xs px-2 py-1 rounded border border-line-subtle hover:bg-surface-sunken"
                    >
                      {copied === a.id ? t("share.copied") : t("share.copy")}
                    </button>
                    <a
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs px-2 py-1 rounded border border-line-subtle hover:bg-surface-sunken inline-flex items-center gap-1"
                      title={t("share.openNewTab")}
                    >
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M15 3h6v6" />
                        <path d="M10 14 21 3" />
                        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                      </svg>{t("share.open")}</a>
                  </div>
                  {/* Abgegebene Auswahl: Status + Freigabe für Änderungen. */}
                  {a.finalizedAt && (
                    <div className="flex items-center justify-between gap-2 rounded bg-semantic-success/10 border border-semantic-success/30 px-2 py-1.5 text-xs">
                      <span className="text-ink-primary">
                        {t("share.selectionSubmitted", {
                          date: new Date(a.finalizedAt).toLocaleDateString(),
                        })}
                      </span>
                      <button
                        onClick={async () => {
                          try {
                            await api.reopenAccessSelection(galleryId, a.id);
                            await load();
                          } catch (err) {
                            console.error(err);
                          }
                        }}
                        className="text-accent hover:underline shrink-0"
                        title={t("share.selectionReopenTitle")}
                      >
                        {t("share.selectionReopen")}
                      </button>
                    </div>
                  )}
                  <div className="text-[10px] text-ink-tertiary flex gap-2">
                    {a.canDownload && <span>{t("share.permDownload")}</span>}
                    {a.canSelect && <span>{t("share.permSelect")}</span>}
                    {a.canComment && <span>{t("share.permComment")}</span>}
                    {a.canSeeOthers && <span>{t("share.permSeeOthers")}</span>}
                    <span className="ml-auto">
                      {t("share.views", { count: a.accessCount })}
                    </span>
                  </div>
                  {customerPick && (
                    <AccessCustomers
                      access={a}
                      pick={customerPick}
                      grants={customerGrants.filter((g) => g.galleryAccess?.id === a.id)}
                      onAdded={(g) => setCustomerGrants((prev) => [...prev, g])}
                      onRemoved={(id) =>
                        setCustomerGrants((prev) => prev.filter((g) => g.id !== id))
                      }
                    />
                  )}
                  <div className="text-[11px] flex items-center gap-2 flex-wrap pt-0.5">
                    {editingExpiryId === a.id ? (
                      <>
                        <input
                          type="datetime-local"
                          value={expiryDraft}
                          onChange={(e) => setExpiryDraft(e.target.value)}
                          className="rounded border border-line-subtle px-2 py-1 text-xs"
                        />
                        <button
                          onClick={() => void saveExpiry(a.id)}
                          disabled={savingExpiry}
                          className="text-accent hover:underline disabled:opacity-50"
                        >
                          {savingExpiry ? t("share.savingShort") : t("common.save")}
                        </button>
                        {expiryDraft && (
                          <button
                            onClick={() => setExpiryDraft("")}
                            className="text-ink-tertiary hover:text-ink-secondary"
                          >{t("share.noExpiry")}</button>
                        )}
                        <button
                          onClick={() => setEditingExpiryId(null)}
                          className="text-ink-tertiary hover:text-ink-secondary"
                        >{t("common.cancel")}</button>
                      </>
                    ) : (
                      <>
                        {a.expiresAt ? (
                          new Date(a.expiresAt) < new Date() ? (
                            <span className="text-red-600">
                              {t("share.expiredOn", {
                                date: new Date(a.expiresAt).toLocaleString(fmt.bcp47, {
                                  dateStyle: "medium",
                                  timeStyle: "short",
                                }),
                              })}
                            </span>
                          ) : (
                            <span className="text-ink-tertiary">
                              {t("share.expiresOn", {
                                date: new Date(a.expiresAt).toLocaleString(fmt.bcp47, {
                                  dateStyle: "medium",
                                  timeStyle: "short",
                                }),
                              })}
                            </span>
                          )
                        ) : (
                          <span className="text-ink-tertiary">{t("share.noExpiry")}</span>
                        )}
                        <button
                          onClick={() => startEditExpiry(a)}
                          className="text-accent hover:underline"
                        >
                          {a.expiresAt ? t("share.change") : t("share.setExpiry")}
                        </button>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-2 text-xs mt-1">
                    {editingPwId === a.id ? (
                      <>
                        <input
                          type="text"
                          autoFocus
                          value={pwDraft}
                          onChange={(e) => setPwDraft(e.target.value)}
                          placeholder={
                            a.hasPassword ? t("share.newPassword") : t("share.passwordPlaceholder")
                          }
                          className="flex-1 rounded border border-line-subtle px-2 py-1 text-xs"
                        />
                        <button
                          disabled={savingLinkPw || !pwDraft.trim()}
                          onClick={() =>
                            void saveLinkPassword(a.id, pwDraft.trim())
                          }
                          className="text-accent hover:underline disabled:opacity-40"
                        >{t("common.save")}</button>
                        {a.hasPassword && (
                          <button
                            disabled={savingLinkPw}
                            onClick={() => void saveLinkPassword(a.id, null)}
                            className="text-red-600 hover:underline disabled:opacity-40"
                          >{t("share.remove")}</button>
                        )}
                        <button
                          onClick={() => setEditingPwId(null)}
                          className="text-ink-tertiary hover:text-ink-secondary"
                        >{t("common.cancel")}</button>
                      </>
                    ) : (
                      <>
                        {a.hasPassword ? (
                          <span className="text-ink-secondary">{t("share.passwordProtected")}</span>
                        ) : (
                          <span className="text-ink-tertiary">{t("share.noPassword")}</span>
                        )}
                        <button
                          onClick={() => startEditPw(a)}
                          className="text-accent hover:underline"
                        >
                          {a.hasPassword ? t("share.change") : t("share.setPassword")}
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {showCreate && (
        <CreateAccessDialog
          galleryId={galleryId}
          onClose={() => setShowCreate(false)}
          onCreated={() => {
            setShowCreate(false);
            void load();
          }}
        />
      )}

      {inviteFor && (
        <InviteDialog
          access={inviteFor}
          onClose={() => setInviteFor(null)}
          onSend={(payload) => {
            const id = inviteFor.id;
            setInviteFor(null);
            void performSendInvitation(id, payload);
          }}
        />
      )}
    </section>
    </div>
  );
}

/**
 * Versand-Modal. Standardmaessig sind die hinterlegten Empfaenger
 * vorausgefuellt; der Studio-User kann anpassen (mehr/weniger
 * Adressen) und optional als neuen Default speichern.
 */
function InviteDialog({
  access,
  onClose,
  onSend,
}: {
  access: GalleryAccess;
  onClose: () => void;
  onSend: (payload: {
    personalMessage?: string;
    recipients?: string[];
    updateDefaults?: boolean;
  }) => void;
}) {
  const t = useT();
  const [recipients, setRecipients] = useState<string[]>(access.emails);
  const [message, setMessage] = useState("");
  /** Hat der User die hinterlegten Adressen veraendert? Nur dann
   *  macht der Save-as-Default-Switch Sinn. */
  const changed =
    recipients.length !== access.emails.length ||
    recipients.some((e, i) => e !== access.emails[i]);
  const [saveAsDefault, setSaveAsDefault] = useState(false);

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (recipients.length === 0) return;
    onSend({
      personalMessage: message || undefined,
      // recipients nur mitschicken wenn geaendert — sonst nutzt Backend
      // die hinterlegten Defaults
      recipients: changed ? recipients : undefined,
      updateDefaults: changed && saveAsDefault,
    });
  }

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[100]"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
        className="w-full max-w-md bg-surface-raised border border-line-subtle shadow-2xl rounded-lg p-6 space-y-4"
      >
        <div>
          <h2 className="text-lg font-semibold">{t("share.sendInvite")}</h2>
          <p className="text-sm text-ink-secondary mt-1">
            {t("share.recipientLabel")} <strong>{access.label}</strong>
          </p>
        </div>

        <div className="space-y-1">
          <label htmlFor="invite-emails" className="text-sm font-medium">{t("share.emails")}</label>
          <EmailChipsInput
            id="invite-emails"
            value={recipients}
            onChange={setRecipients}
            placeholder={t("share.emailPlaceholder")}
          />
          <p className="text-xs text-ink-tertiary">{t("share.emailHint")}</p>
        </div>

        {changed && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={saveAsDefault}
              onChange={(e) => setSaveAsDefault(e.target.checked)}
              className="mt-0.5"
            />
            <span>{t("share.saveAsDefault")}<span className="block text-xs text-ink-tertiary">
                {t("share.saveAsDefaultHint")}
              </span>
            </span>
          </label>
        )}

        <div className="space-y-1">
          <label htmlFor="invite-msg" className="text-sm font-medium">
            {t("share.personalMessage")}{" "}
            <span className="text-ink-tertiary">{t("share.optional")}</span>
          </label>
          <textarea
            id="invite-msg"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            rows={3}
            maxLength={1000}
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
            placeholder={t("share.messagePlaceholder")}
          />
        </div>

        <div className="flex justify-end gap-2 pt-2 border-t border-line-subtle">
          <button
            type="button"
            onClick={onClose}
            className="text-sm px-3 py-2 rounded-md border border-line-subtle hover:bg-surface-sunken"
          >{t("common.cancel")}</button>
          <button
            type="submit"
            disabled={recipients.length === 0}
            className="text-sm px-3 py-2 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50"
          >
            {recipients.length === 1
              ? t("share.sendInviteSingle")
              : t("share.sendInviteMulti", { count: recipients.length })}
          </button>
        </div>
      </form>
    </div>
  );
}

function CreateAccessDialog({
  galleryId,
  onClose,
  onCreated,
}: {
  galleryId: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const errText = useErrorText();
  const t = useT();
  const [label, setLabel] = useState("");
  const [emails, setEmails] = useState<string[]>([]);
  const [canDownload, setCanDownload] = useState(true);
  const [canComment, setCanComment] = useState(true);
  const [canSelect, setCanSelect] = useState(true);
  const [canSeeOthers, setCanSeeOthers] = useState(false);
  /** Ablauf des Links als datetime-local-Wert ("2026-07-15T14:30"),
   *  leer = kein Ablauf. */
  const [expiresAt, setExpiresAt] = useState("");
  /** Optionales Passwort nur für diesen Link, leer = keins. */
  const [linkPassword, setLinkPassword] = useState("");
  /** Wenn keine Adressen drin: Option unwirksam, wird nicht angezeigt. */
  const [sendInvitation, setSendInvitation] = useState(true);
  const [personalMessage, setPersonalMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const wantsInvitation = emails.length > 0 && sendInvitation;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setPending(true);
    try {
      await api.createAccess(galleryId, {
        label,
        emails: emails.length > 0 ? emails : undefined,
        canDownload,
        canComment,
        canSelect,
        canSeeOthers,
        expiresAt: expiresAt
          ? new Date(expiresAt).toISOString()
          : undefined,
        password: linkPassword.trim() ? linkPassword.trim() : undefined,
        sendInvitation: wantsInvitation,
        personalMessage:
          wantsInvitation && personalMessage ? personalMessage : undefined,
      });
      onCreated();
    } catch (err) {
      setError(errText(err, t("common.error")));
    } finally {
      setPending(false);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[100]"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
        className="w-full max-w-md bg-surface-raised border border-line-subtle shadow-2xl rounded-lg p-6 space-y-4"
      >
        <h2 className="text-lg font-semibold">{t("share.newLinkTitle")}</h2>

        <div className="space-y-1">
          <label htmlFor="label" className="text-sm font-medium">{t("share.label")}</label>
          <input
            id="label"
            required
            autoFocus
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
            placeholder={t("share.labelPlaceholder")}
          />
        </div>

        <div className="space-y-1">
          <label htmlFor="emails" className="text-sm font-medium">
            {t("share.emails")}{" "}
            <span className="text-ink-tertiary">{t("share.optional")}</span>
          </label>
          <EmailChipsInput
            id="emails"
            value={emails}
            onChange={setEmails}
            placeholder={t("share.emailsPlaceholderMulti")}
          />
        </div>

        <div className="space-y-1.5">
          <div className="text-sm font-medium">{t("share.permissions")}</div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={canDownload}
              onChange={(e) => setCanDownload(e.target.checked)}
            />{t("share.permDownloadFull")}</label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={canSelect}
              onChange={(e) => setCanSelect(e.target.checked)}
            />{t("share.permSelectFull")}</label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={canComment}
              onChange={(e) => setCanComment(e.target.checked)}
            />{t("share.permCommentFull")}</label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={canSeeOthers}
              onChange={(e) => setCanSeeOthers(e.target.checked)}
            />{t("share.permSeeOthersFull")}</label>
        </div>

        <div className="space-y-1">
          <label htmlFor="expiresAt" className="text-sm font-medium">
            {t("share.expires")} <span className="text-ink-tertiary">{t("share.optional")}</span>
          </label>
          <div className="flex items-center gap-2">
            <input
              id="expiresAt"
              type="datetime-local"
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
              className="flex-1 rounded-md border border-line-subtle px-3 py-2 text-sm"
            />
            {expiresAt && (
              <button
                type="button"
                onClick={() => setExpiresAt("")}
                className="text-xs text-ink-tertiary hover:text-ink-secondary px-2"
              >{t("share.reset")}</button>
            )}
          </div>
          <p className="text-xs text-ink-tertiary">
            {t("share.expiresHint")}
          </p>
        </div>

        <div className="space-y-1">
          <label htmlFor="linkPw" className="text-sm font-medium">
            {t("share.linkPassword")}{" "}
            <span className="text-ink-tertiary">{t("share.optional")}</span>
          </label>
          <input
            id="linkPw"
            type="text"
            value={linkPassword}
            onChange={(e) => setLinkPassword(e.target.value)}
            className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
            placeholder={t("share.linkPasswordPlaceholder")}
          />
          <p className="text-xs text-ink-tertiary">
            {t("share.linkPasswordHint")}
          </p>
        </div>

        {/* Einladungs-Optionen — nur sichtbar wenn mindestens eine Adresse
            angegeben ist. */}
        {emails.length > 0 && (
          <div className="space-y-1.5 border-t border-line-subtle pt-4">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                checked={sendInvitation}
                onChange={(e) => setSendInvitation(e.target.checked)}
              />{t("share.sendInviteNow")}</label>
            {sendInvitation && (
              <div className="space-y-1 pl-6">
                <label
                  htmlFor="personalMessage"
                  className="text-xs text-ink-tertiary"
                >{t("share.personalMessageOptional")}</label>
                <textarea
                  id="personalMessage"
                  value={personalMessage}
                  onChange={(e) => setPersonalMessage(e.target.value)}
                  rows={3}
                  maxLength={1000}
                  className="w-full rounded-md border border-line-subtle px-3 py-2 text-sm"
                  placeholder={t("share.messagePlaceholder2")}
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="text-sm text-semantic-danger bg-semantic-danger/10 border border-semantic-danger/30 rounded-md px-3 py-2">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="text-sm px-3 py-2 rounded-md border border-line-subtle hover:bg-surface-sunken"
          >{t("common.cancel")}</button>
          <button
            type="submit"
            disabled={pending}
            className="text-sm px-3 py-2 rounded-md bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-50"
          >
            {pending
              ? t("common.creating")
              : wantsInvitation
                ? t("share.createAndInvite")
                : t("common.create")}
          </button>
        </div>
      </form>
    </div>
  );
}
