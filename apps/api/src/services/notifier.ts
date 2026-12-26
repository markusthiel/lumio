/**
 * Lumio API — Notification Service
 *
 * Wird von Routen aufgerufen, wenn ein Event passiert, das per Mail
 * notifiziert werden sollte. Hält die Mail-Logik aus den Routen raus
 * und stellt sicher, dass Failures niemals den Request killen.
 */
import type { BackupStatus } from "./system-health.js";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import {
  sendMail,
  tmplCommentDigest,
  tmplNewComment,
  tmplSelectionFinished,
  tmplZipReady,
  tmplGalleryInvite,
  tmplWelcome,
  tmplSuperNewTenant,
  tmplSuperDigest,
  tmplSuperBackupProblem,
  tmplTeamMemberJoined,
  tmplUploadReceived,
} from "./mail.js";
import { getPlan, effectiveStorageBytes } from "./plans.js";
import type { MailBranding } from "./mail-layout.js";
import {
  instanceMailLocale,
  normalizeLocale,
  tenantMailLocale,
  userMailLocale, localeTag} from "./mail-i18n.js";
import { studioNotifyEnabled } from "./notifications.js";
import { renderCommentSnapshot } from "./comment-snapshot.js";
import { claimDueMails, mayMailNow } from "./mail-cooldown.js";
import { tenantPublicOrigin } from "./tenant.js";
import { servableTenantAsset } from "../lib/tenant-asset-key.js";

function studioUrl(galleryId: string): string {
  return `${config.PUBLIC_URL}/studio/${galleryId}`;
}

async function publicUrl(
  tenant: { slug: string; customDomain: string | null },
  slug: string
): Promise<string> {
  return `${await tenantPublicOrigin(tenant)}/g/${slug}`;
}

/**
 * Baut das tenant-weite Mail-Branding (E-Mail-Logo, Akzent, Name,
 * Logo-Position) für die HTML-Mails. Das Logo wird über den stabilen
 * Public-Redirect ausgeliefert (verfällt nicht wie eine signierte URL).
 * Die Logo-Position ist grob an die Login-Layout-Variante gekoppelt.
 */
/**
 * Baut das MailBranding eines Tenants. Exportiert, weil auch der
 * Print-Shop es braucht — dessen Mails liefen frueher ohne Branding.
 */
export async function tenantMailBranding(
  tenantId: string | null | undefined
): Promise<MailBranding | undefined> {
  if (!tenantId) return undefined;
  try {
    const t = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        displayName: true,
        name: true,
        emailLogoKey: true,
        studioAccentColor: true,
        loginAccentColor: true,
        loginLayout: true,
        mailLogoPosition: true,
        mailHeaderStyle: true,
      },
    });
    if (!t) return undefined;
    return {
      // The public route only serves a key under the tenant's own prefix;
      // for anything else the link would be a broken image.
      logoUrl: servableTenantAsset(t.id, t.emailLogoKey)
        ? `${config.PUBLIC_URL}/api/v1/public/email-logo/${tenantId}`
        : null,
      accentColor: t.studioAccentColor ?? t.loginAccentColor ?? null,
      brandName: t.displayName ?? t.name ?? null,
      logoPosition:
        (t.mailLogoPosition as
          | "left"
          | "right"
          | "center"
          | "footer"
          | null) ?? "left",
      headerStyle: (t.mailHeaderStyle as "line" | "banner" | null) ?? "line",
    };
  } catch {
    return undefined;
  }
}

/**
 * Studio über einen neuen Kunden-Kommentar informieren.
 * Stille Failures — wir wollen die User-Aktion nie blockieren.
 */
/** Liest aus dem annotation-JSON, ob/welche Markierung vorliegt.
 *  version 1 = Bild, version 2 = Video (mit Sekunde `t`). */
function commentMarkInfo(
  annotation: unknown
): { kind: "image" } | { kind: "video"; t: number } | null {
  if (!annotation || typeof annotation !== "object") return null;
  const a = annotation as { version?: unknown; t?: unknown; strokes?: unknown };
  if (!Array.isArray(a.strokes)) return null;
  if (a.version === 2 && typeof a.t === "number")
    return { kind: "video", t: a.t };
  if (a.strokes.length > 0) return { kind: "image" };
  return null;
}

/** Tells the studio about a visitor's comment: at once, or bundled with the
 *  next ones when this link has just caused a mail. */
export async function notifyNewComment(
  opts: Parameters<typeof mailNewComment>[0] & {
    accessId: string;
    commentId: string;
  }
): Promise<void> {
  if (await mayMailNow("comment", opts.accessId, opts.commentId)) {
    await mailNewComment(opts);
  }
}

async function mailNewComment(opts: {
  galleryId: string;
  authorLabel: string;
  body: string;
  /** Kommentierte Datei — für den Dateinamen in der Mail. */
  fileId?: string;
  /** Rohes annotation-JSON des Kommentars (falls vorhanden). */
  annotation?: unknown;
  /** ID des Kommentars — nötig für das Vorschaubild der Markierung. */
  commentId?: string;
}): Promise<void> {
  try {
    const file = opts.fileId
      ? await prisma.file.findUnique({
          where: { id: opts.fileId },
          select: { originalFilename: true },
        })
      : null;
    const gallery = await prisma.gallery.findUnique({
      where: { id: opts.galleryId },
      include: {
        owner: { select: { id: true, email: true, name: true, locale: true } },
      },
    });
    if (!gallery?.owner?.email) return;
    if (!(await studioNotifyEnabled(gallery.tenantId, "gallery_comment")))
      return;
    const mark = commentMarkInfo(opts.annotation);
    // Markierung → Vorschaubild vom Worker holen (wartet max. ~30 s;
    // ohne Ergebnis geht die Mail ohne Bild raus).
    const snapshot =
      mark && opts.commentId
        ? await renderCommentSnapshot(opts.commentId)
        : null;
    const snapshotCid = snapshot ? `mark-${opts.commentId}@lumio` : null;
    const tpl = tmplNewComment({
      galleryTitle: gallery.title,
      galleryUrl: studioUrl(gallery.id),
      authorLabel: opts.authorLabel,
      body: opts.body.slice(0, 500),
      fileName: file?.originalFilename ?? null,
      mark,
      snapshotCid,
      branding: await tenantMailBranding(gallery.tenantId),
      // Empfaenger ist das Studio selbst -> persoenliche Sprache.
      locale: normalizeLocale(gallery.owner.locale),
    });
    await sendMail({
      to: gallery.owner.email,
      ...tpl,
      attachments:
        snapshot && snapshotCid
          ? [
              {
                filename: "markierung.jpg",
                content: snapshot,
                contentType: "image/jpeg",
                cid: snapshotCid,
              },
            ]
          : undefined,
    });
  } catch (err) {
    logger.warn({ err }, "notifyNewComment failed");
  }
}

/** Comments listed in one mail; the subject has the full number. */
const DIGEST_COMMENTS = 50;

/** One mail for the comments that waited for the cooldown. */
async function mailWaitingComments(ids: string[]): Promise<void> {
  const where = { id: { in: ids } };
  const comments = await prisma.comment.findMany({
    where,
    orderBy: { createdAt: "asc" },
    take: DIGEST_COMMENTS,
    include: { file: { select: { originalFilename: true } } },
  });
  // Deleted in the meantime.
  if (comments.length === 0) return;
  const [first] = comments;
  if (!first.galleryId) return;
  if (comments.length === 1) {
    await mailNewComment({
      galleryId: first.galleryId,
      authorLabel: first.authorLabel,
      body: first.body,
      fileId: first.fileId,
      annotation: first.annotation,
      commentId: first.id,
    });
    return;
  }

  const gallery = await prisma.gallery.findUnique({
    where: { id: first.galleryId },
    include: { owner: { select: { email: true, locale: true } } },
  });
  if (!gallery?.owner?.email) return;
  if (!(await studioNotifyEnabled(gallery.tenantId, "gallery_comment"))) return;
  const tpl = tmplCommentDigest({
    galleryTitle: gallery.title,
    galleryUrl: studioUrl(gallery.id),
    authorLabel: first.authorLabel,
    total: await prisma.comment.count({ where }),
    comments: comments.map((c) => ({
      body: c.body.slice(0, 500),
      fileName: c.file.originalFilename,
      mark: commentMarkInfo(c.annotation),
    })),
    branding: await tenantMailBranding(gallery.tenantId),
    locale: normalizeLocale(gallery.owner.locale),
  });
  await sendMail({ to: gallery.owner.email, ...tpl });
}

/** Sends the mails whose cooldown is over (services/studio-mail-sweeper.ts). */
export async function sendDueStudioMails(): Promise<void> {
  for await (const { kind, accessId, ids } of claimDueMails()) {
    try {
      if (kind === "comment") {
        await mailWaitingComments(ids);
        continue;
      }
      if (kind === "order") {
        // Loaded here: the order code imports this module itself.
        const { mailWaitingOrders } = await import("./print/order-digest.js");
        await mailWaitingOrders(ids);
        continue;
      }
      const access = await prisma.galleryAccess.findUnique({
        where: { id: accessId },
        select: { galleryId: true, finalizedAt: true },
      });
      // Reopened in the meantime: the next submission is reported.
      if (access?.finalizedAt) {
        await mailSelectionFinished({ galleryId: access.galleryId, accessId });
      }
    } catch (err) {
      logger.warn({ err, kind, accessId }, "sendDueStudioMails failed");
    }
  }
}

/**
 * Studio informieren, dass ein Access-Token-Inhaber seine Auswahl
 * abgeschlossen hat. Submitting, reopening and submitting again within the
 * cooldown is reported once more when it ends, with the latest number.
 */
export async function notifySelectionFinished(opts: {
  galleryId: string;
  accessId: string;
}): Promise<void> {
  if (await mayMailNow("selection", opts.accessId, opts.accessId)) {
    await mailSelectionFinished(opts);
  }
}

async function mailSelectionFinished(opts: {
  galleryId: string;
  accessId: string;
}): Promise<void> {
  try {
    const access = await prisma.galleryAccess.findUnique({
      where: { id: opts.accessId },
      select: { label: true },
    });
    const gallery = await prisma.gallery.findUnique({
      where: { id: opts.galleryId },
      include: {
        owner: { select: { email: true, locale: true } },
      },
    });
    if (!gallery?.owner?.email || !access) return;
    if (!(await studioNotifyEnabled(gallery.tenantId, "selection_finished")))
      return;

    // Aktuelle Auswahl zählen
    const count = await prisma.selection.count({
      where: {
        accessId: opts.accessId,
        OR: [{ liked: true }, { status: "pick" }],
      },
    });
    if (count === 0) return;

    const tpl = tmplSelectionFinished({
      galleryTitle: gallery.title,
      galleryUrl: studioUrl(gallery.id),
      accessLabel: access.label,
      count,
      branding: await tenantMailBranding(gallery.tenantId),
      locale: normalizeLocale(gallery.owner.locale),
    });
    await sendMail({ to: gallery.owner.email, ...tpl });
  } catch (err) {
    logger.warn({ err }, "notifySelectionFinished failed");
  }
}

/**
 * Kunde informieren, dass sein ZIP-Download fertig ist.
 *
 * Idempotent über zip_downloads.notifiedAt: setzt das Flag transaktional,
 * sodass mehrere parallele Status-Polls nur EINE Mail auslösen.
 * Gibt true zurück, wenn diese Anfrage tatsächlich die Mail ausgelöst hat.
 */
export async function notifyZipReadyOnce(opts: {
  zipDownloadId: string;
}): Promise<boolean> {
  try {
    // Conditional update: setzt notifiedAt nur, wenn es noch NULL ist.
    // updateMany gibt count zurück — wenn 0, hat schon jemand anderes notifiziert.
    const updated = await prisma.zipDownload.updateMany({
      where: {
        id: opts.zipDownloadId,
        status: "ready",
        notifiedAt: null,
      },
      data: { notifiedAt: new Date() },
    });
    if (updated.count === 0) return false;

    // Jetzt die zugehörigen Daten holen
    const zip = await prisma.zipDownload.findUnique({
      where: { id: opts.zipDownloadId },
      select: {
        id: true,
        fileCount: true,
        accessId: true,
        gallery: {
          select: {
            slug: true,
            title: true,
            tenantId: true,
            tenant: { select: { slug: true, customDomain: true } },
          },
        },
      },
    });
    if (!zip || !zip.accessId) return true; // ohne Access = keine Email-Adresse

    const access = await prisma.galleryAccess.findUnique({
      where: { id: zip.accessId },
      select: { emails: true },
    });
    if (!access || access.emails.length === 0) return true;

    const downloadUrl = `${await publicUrl(zip.gallery.tenant, zip.gallery.slug)}` +
      `?zip=${zip.id}`;
    const tpl = tmplZipReady({
      galleryTitle: zip.gallery.title,
      downloadUrl,
      fileCount: zip.fileCount,
      branding: await tenantMailBranding(zip.gallery.tenantId),
      // Empfaenger sind die Kunden des Studios -> Sprache des Studios.
      locale: await tenantMailLocale(zip.gallery.tenantId),
    });
    // ZIP-Ready geht an alle hinterlegten Adressen — wer den Download
    // angestoßen hat, ist im aktuellen Datenmodell nicht trennbar von
    // den anderen Empfaengern des gleichen Access. Pragmatisch: alle
    // benachrichtigen, ist nicht intrusiv.
    for (const to of access.emails) {
      await sendMail({ to, ...tpl });
    }
    return true;
  } catch (err) {
    logger.warn({ err }, "notifyZipReadyOnce failed");
    return false;
  }
}

/**
 * Kunde informieren, dass sein ZIP-Download fertig ist (alte Signatur).
 * @deprecated nutze notifyZipReadyOnce stattdessen
 */
export async function notifyZipReady(opts: {
  email: string;
  galleryTitle: string;
  downloadUrl: string;
  fileCount: number;
}): Promise<void> {
  try {
    const tpl = tmplZipReady({
      galleryTitle: opts.galleryTitle,
      downloadUrl: opts.downloadUrl,
      fileCount: opts.fileCount,
    });
    await sendMail({ to: opts.email, ...tpl });
  } catch (err) {
    logger.warn({ err }, "notifyZipReady failed");
  }
}

// publicUrl wird von Webhook-Aufrufen benötigt
export { publicUrl };

/**
 * Galerie-Einladung an einen Endkunden verschicken. Wird beim Anlegen
 * eines GalleryAccess mit sendInvitation=true aufgerufen, oder beim
 * expliziten "Einladung erneut senden"-Endpoint.
 *
 * Returns true bei Versand-Versuch (auch im no-op-mode), false wenn
 * keine E-Mail-Adresse hinterlegt ist.
 */
export async function sendGalleryInvitation(opts: {
  accessId: string;
  personalMessage?: string;
  /** Wenn gesetzt: nutze diese Adressen statt der hinterlegten emails
   *  am Access. Fuer ad-hoc Versand aus dem InviteDialog. */
  recipientsOverride?: string[];
}): Promise<boolean> {
  try {
    const access = await prisma.galleryAccess.findUnique({
      where: { id: opts.accessId },
      include: {
        gallery: {
          select: {
            slug: true,
            title: true,
            tenantId: true,
            tenant: {
              select: {
                name: true,
                displayName: true,
                slug: true,
                customDomain: true,
              },
            },
          },
        },
      },
    });

    if (!access) {
      logger.info(
        { accessId: opts.accessId },
        "gallery invitation skipped: access not found"
      );
      return false;
    }

    const recipients = opts.recipientsOverride ?? access.emails;
    if (recipients.length === 0) {
      logger.info(
        { accessId: opts.accessId },
        "gallery invitation skipped: no recipients"
      );
      return false;
    }

    const shareUrl = `${await publicUrl(access.gallery.tenant, access.gallery.slug)}?t=${access.token}`;
    const tenant = access.gallery.tenant;
    const studioDisplayName = tenant.displayName ?? tenant.name;

    const tpl = tmplGalleryInvite({
      galleryTitle: access.gallery.title,
      shareUrl,
      studioName: studioDisplayName,
      recipientLabel: access.label,
      personalMessage: opts.personalMessage,
      canSelect: access.canSelect,
      canDownload: access.canDownload,
      expiresAt: access.expiresAt,
      branding: (await tenantMailBranding(access.gallery.tenantId)) ?? {
        brandName: studioDisplayName,
      },
      // Empfaenger sind die Kunden des Studios -> Sprache des Studios.
      locale: await tenantMailLocale(access.gallery.tenantId),
    });

    // Pro Empfaenger eine eigene Mail (keine BCC-Sammelmail). Vorteile:
    //   - Bounces/Spam-Reports lassen sich klar zuordnen
    //   - Empfaenger sieht "an: ich" (statt "an: 4 leute")
    //   - Bei einem fehlgeschlagenen Send haengen die anderen nicht
    // Sequential, weil Postmark bei Rate-Limits sonst rumzickt.
    for (const to of recipients) {
      await sendMail({ to, ...tpl });
    }
    return true;
  } catch (err) {
    logger.warn(
      { err, accessId: opts.accessId },
      "sendGalleryInvitation failed before SMTP"
    );
    return false;
  }
}

/**
 * Welcome-Mail nach erfolgreichem Self-Service-Signup.
 * Wird in routes/signup.ts aufgerufen nachdem Tenant+User+Subscription
 * angelegt UND der Stripe-Checkout-Session erfolgreich erstellt wurde.
 *
 * Stille Failures wie ueberall im Notifier — wir wollen den Signup-
 * Response nicht killen, falls Mail temporaer scheitert.
 */
export async function sendWelcomeMail(opts: {
  userId: string;
  tenantId: string;
}): Promise<void> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: opts.userId },
      select: {
        email: true,
        name: true,
        locale: true,
        tenant: {
          select: {
            name: true,
            subscription: {
              select: {
                trialEndsAt: true,
                plan: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    if (!user) return;
    if (!user.tenant.subscription) return;
    if (!user.tenant.subscription.trialEndsAt) return;

    const tpl = tmplWelcome({
      locale: normalizeLocale(user.locale),
      displayName: user.name,
      studioName: user.tenant.name,
      studioUrl: config.PUBLIC_URL,
      trialEndsAt: user.tenant.subscription.trialEndsAt,
      planName: user.tenant.subscription.plan.name,
    });
    await sendMail({ to: user.email, ...tpl });
  } catch (err) {
    logger.warn({ err, userId: opts.userId }, "sendWelcomeMail failed before SMTP");
  }
}

// =============================================================================
// Super-Admin / Plattform-Benachrichtigungen
// =============================================================================

const GIB_BYTES = 1024n * 1024n * 1024n;

/** E-Mail-Adressen aller Super-Admins. */
async function superAdminEmails(): Promise<string[]> {
  const admins = await prisma.superAdmin.findMany({ select: { email: true } });
  return admins.map((a) => a.email).filter((e): e is string => !!e);
}

/**
 * Alle Super-Admins über einen neuen Tenant informieren (Self-Service-Signup).
 * Stille Failures.
 */
export async function notifySuperAdminsNewTenant(opts: {
  tenantId: string;
  tenantName: string;
  slug: string;
  plan: string;
  ownerEmail: string;
}): Promise<void> {
  try {
    const recipients = await superAdminEmails();
    if (recipients.length === 0) return;
    const tpl = tmplSuperNewTenant({
      locale: instanceMailLocale(),
      tenantName: opts.tenantName,
      slug: opts.slug,
      plan: opts.plan,
      ownerEmail: opts.ownerEmail,
      superUrl: `${config.PUBLIC_URL}/super/tenants/${opts.tenantId}`,
    });
    for (const to of recipients) {
      await sendMail({ to, ...tpl });
    }
  } catch (err) {
    logger.warn({ err }, "notifySuperAdminsNewTenant failed");
  }
}

/**
 * Tells all super admins about overdue or failed backups, see
 * backup-alert.ts. Returns whether at least one mail went out.
 */
export async function notifySuperAdminsBackupProblem(
  backups: BackupStatus[]
): Promise<boolean> {
  const tpl = tmplSuperBackupProblem({
    locale: instanceMailLocale(),
    backups,
    superUrl: `${config.PUBLIC_URL}/super/backup`,
  });
  let sent = false;
  for (const to of await superAdminEmails()) {
    if (await sendMail({ to, ...tpl })) sent = true;
  }
  return sent;
}

/**
 * Täglicher Super-Admin-Digest: neue Tenants (24h), Plattform-Kennzahlen,
 * Top-Speicher und Tenants nahe am Limit. Wird vom Sweeper (1×/Tag) aufgerufen.
 * Stille Failures.
 */
export async function sendSuperAdminDigest(): Promise<void> {
  try {
    const recipients = await superAdminEmails();
    if (recipients.length === 0) return;

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const [newTenantsRaw, activeTenants, totalUsers, subs] = await Promise.all([
      prisma.tenant.findMany({
        where: { createdAt: { gte: since } },
        select: {
          name: true,
          displayName: true,
          subscription: { select: { plan: { select: { slug: true } } } },
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
      prisma.tenant.count({ where: { status: "active" } }),
      prisma.user.count(),
      prisma.billingSubscription.findMany({
        where: { tenant: { status: { not: "archived" } } },
        select: {
          storageBytesUsed: true,
          storageAddonGib: true,
          plan: { select: { slug: true } },
          tenant: { select: { name: true, displayName: true } },
        },
      }),
    ]);

    const newTenants = newTenantsRaw.map((t) => ({
      name: t.displayName ?? t.name,
      plan: t.subscription?.plan?.slug ?? "—",
    }));

    let totalBytes = 0n;
    const withUsage = subs.map((s) => {
      const limit = effectiveStorageBytes(getPlan(s.plan?.slug), s.storageAddonGib);
      totalBytes += s.storageBytesUsed;
      const percent =
        limit > 0n ? Number((s.storageBytesUsed * 100n) / limit) : 0;
      return {
        name: s.tenant.displayName ?? s.tenant.name,
        usedBytes: s.storageBytesUsed,
        usedGib: Number(s.storageBytesUsed / GIB_BYTES),
        percent,
      };
    });

    const topStorage = [...withUsage]
      .sort((a, b) => (b.usedBytes > a.usedBytes ? 1 : -1))
      .slice(0, 5)
      .map((t) => ({ name: t.name, usedGib: t.usedGib, percent: t.percent }));

    const nearLimit = withUsage
      .filter((t) => t.percent >= 90)
      .sort((a, b) => b.percent - a.percent)
      .map((t) => ({ name: t.name, percent: t.percent }));

    const digestLocale = instanceMailLocale();
    const dateLabel = new Date().toLocaleDateString(
      localeTag(digestLocale),
      {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }
    );

    const tpl = tmplSuperDigest({
      locale: digestLocale,
      dateLabel,
      newTenants,
      activeTenants,
      totalUsers,
      totalStorageGib: Number(totalBytes / GIB_BYTES),
      topStorage,
      nearLimit,
      superUrl: `${config.PUBLIC_URL}/super`,
    });

    for (const to of recipients) {
      await sendMail({ to, ...tpl });
    }
  } catch (err) {
    logger.warn({ err }, "sendSuperAdminDigest failed");
  }
}

/**
 * Studio (Owner + Admins, außer dem Beigetretenen) informieren, dass ein
 * eingeladenes Team-Mitglied sein Konto eingerichtet hat. Stille Failures.
 */
export async function notifyTeamMemberJoined(opts: {
  tenantId: string;
  joinedUserId: string;
  memberName: string | null;
  memberEmail: string;
  role: string;
}): Promise<void> {
  try {
    if (!(await studioNotifyEnabled(opts.tenantId, "team_member_joined"))) return;
    const recipients = await prisma.user.findMany({
      where: {
        tenantId: opts.tenantId,
        status: "active",
        role: { in: ["owner", "admin"] },
        id: { not: opts.joinedUserId },
      },
      select: { email: true, locale: true },
    });
    if (recipients.length === 0) return;
    const branding = await tenantMailBranding(opts.tenantId);
    // Pro Empfaenger neu rendern: Owner und Admins koennen verschiedene
    // Sprachen eingestellt haben, ein gemeinsames Template wuerde die
    // Einstellung der meisten ignorieren.
    for (const r of recipients) {
      if (!r.email) continue;
      const tpl = tmplTeamMemberJoined({
        memberName: opts.memberName ?? "",
        memberEmail: opts.memberEmail,
        role: opts.role,
        teamUrl: `${config.PUBLIC_URL}/studio/team`,
        branding,
        locale: normalizeLocale(r.locale),
      });
      await sendMail({ to: r.email, ...tpl });
    }
  } catch (err) {
    logger.warn({ err }, "notifyTeamMemberJoined failed");
  }
}

/**
 * Studio informieren, dass über einen Upload-Link neue Dateien eingegangen
 * sind. Gebündelt über einen atomaren Claim auf uploadLink.lastUploadNotifyAt
 * (Fenster ~15 min), damit ein Batch vieler Dateien nur EINE Mail auslöst.
 * Stille Failures.
 */
const UPLOAD_NOTIFY_WINDOW_MS = 15 * 60 * 1000;

export async function notifyUploadReceived(opts: {
  uploadLinkId: string;
}): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - UPLOAD_NOTIFY_WINDOW_MS);
    // Atomarer Claim: nur EIN paralleler File-Complete gewinnt das Fenster.
    const claim = await prisma.uploadLink.updateMany({
      where: {
        id: opts.uploadLinkId,
        OR: [{ lastUploadNotifyAt: null }, { lastUploadNotifyAt: { lt: cutoff } }],
      },
      data: { lastUploadNotifyAt: new Date() },
    });
    if (claim.count === 0) return; // im Fenster schon benachrichtigt

    const link = await prisma.uploadLink.findUnique({
      where: { id: opts.uploadLinkId },
      select: {
        label: true,
        gallery: {
          select: {
            id: true,
            title: true,
            tenantId: true,
            owner: { select: { email: true, locale: true } },
          },
        },
      },
    });
    if (!link?.gallery?.owner?.email) return;
    if (!(await studioNotifyEnabled(link.gallery.tenantId, "upload_received")))
      return;

    const tpl = tmplUploadReceived({
      galleryTitle: link.gallery.title,
      linkLabel: link.label,
      galleryUrl: studioUrl(link.gallery.id),
      branding: await tenantMailBranding(link.gallery.tenantId),
      locale: normalizeLocale(link.gallery.owner.locale),
    });
    await sendMail({ to: link.gallery.owner.email, ...tpl });
  } catch (err) {
    logger.warn({ err }, "notifyUploadReceived failed");
  }
}
