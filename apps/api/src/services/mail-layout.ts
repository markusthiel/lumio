/**
 * Lumio API — Mail HTML Layout & Components
 *
 * Klartext-Mails sind schoen technisch sauber, aber fuer Endkunden-
 * Beruehrungspunkte (Galerie-Einladungen, Welcome) wirkt eine schicke
 * HTML-Mail viel professioneller.
 *
 * Design-Entscheidungen:
 *
 *  - **Tables statt Flexbox/Grid:** Mail-HTML ist nicht Web-HTML.
 *    Outlook (insb. Outlook Desktop) ignoriert moderne CSS-Layouts
 *    weitgehend. Tables sind der einzige garantiert kompatible Weg.
 *
 *  - **Inline-Styles:** <style>-Bloecke werden von einigen Clients
 *    ignoriert (Gmail web ja, Outlook teils nicht). Alle Styles inline.
 *
 *  - **Max-Width 600px:** Industry-Standard fuer Mail-Inhalte. Daniert
 *    sich auch in Lighting-Wide-Clients (Outlook im Vollscreen) auf
 *    600px und ist auf Mobile responsive.
 *
 *  - **Web-Safe Font-Stack:** Inter/Helvetica fallback. Custom Fonts
 *    in Mails sind oberflaechlich riskant — manche Clients laden sie
 *    nicht, andere verstuemmeln den Stack.
 *
 *  - **Zwei Branding-Modi:**
 *      - Lumio-Brand (default): fuer System-Mails an den Fotograf
 *        (Welcome, Password-Reset, etc.)
 *      - Studio-Brand (optional): fuer Galerie-Einladungen an
 *        Endkunden. Logo + Akzentfarbe vom Studio.
 *
 * Pragmatischer Verzicht:
 *  - Keine Dark-Mode-Logik. Mailclients mit Dark-Mode invertieren
 *    selbst — wenn wir mit Light-Theme rausgehen, sehen die Dark-
 *    Empfaenger eine softe automatische Invertierung.
 *  - Keine externen Bilder ausser dem Studio-Logo und der Lumio-
 *    Bildmarke (beide unter PUBLIC_URL). Tracking-Pixel
 *    sind unethisch, Backgrounds sind in Outlook unzuverlaessig.
 */

import { config } from "../config.js";
import {
  instanceSetting,
  KEY_MAIL_FOOTER_TEXT,
  KEY_MAIL_FOOTER_URL,
} from "./instance-settings.js";
import {
  interpolate,
  phrase,
  type MailLocale,
  type Phrase,
} from "./mail-i18n.js";

const LUMIO_BRAND_COLOR = "#FF4D2E"; // Vermillion, wie die Bildmarke

// Ziel des "Verschickt von Lumio"-Links im Footer. Frueher lumio-cloud.de,
// das gehostete Produkt — auf einer selbst betriebenen Instanz bewirbt das
// den Betreiber der eigenen Instanz nicht sinnvoll (Issue #12). Das
// Repository passt fuer Self-Hoster wie fuer die gehostete Variante gleich
// gut.
const LUMIO_REPO_URL = "https://github.com/markusthiel/lumio";

// Die Bildmarke als PNG. SVG faellt aus: Gmail und Outlook rendern es
// nicht. Die Dateien liegen im Frontend unter /public und sind damit
// unter PUBLIC_URL erreichbar — auch bei Self-Hostern auf ihrer Domain.
// Zwei Fassungen, weil die orange Kachel auf einem Akzent-Banner im
// Untergrund verschwinden wuerde und der Marke dann eine Ecke fehlt.
const LUMIO_LOGO_DARK = `${config.PUBLIC_URL}/logo-email.png`;
const LUMIO_LOGO_LIGHT = `${config.PUBLIC_URL}/logo-email-light.png`;
// 2x geliefert, auf halber Groesse angezeigt — sonst franst es auf
// Retina-Displays aus.
const LUMIO_LOGO_W = 157;
const LUMIO_LOGO_H = 34;
const LUMIO_TEXT_COLOR = "#1f2937"; // gray-800
const LUMIO_MUTED_COLOR = "#6b7280"; // gray-500
const LUMIO_BORDER_COLOR = "#e5e7eb"; // gray-200
const LUMIO_BG_COLOR = "#f6f7f9";

const FONT_STACK =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

export interface MailBranding {
  /** Wenn null, nutzen wir das Lumio-Branding (Wortmarke) als Header. */
  logoUrl?: string | null;
  /** Akzentfarbe fuer CTAs und Akzente. Wenn null, Lumio-Amber. */
  accentColor?: string | null;
  /** Display-Name oder Studio-Name fuer den Header. Default: "Lumio". */
  brandName?: string | null;
  /** Footer-Hinweis am Ende, z.B. "Diese Mail kam von Lumio im Auftrag
   *  von {studioName}". Optional. */
  footerNote?: string | null;
  /** Logo-Ausrichtung im Header — grob an die Login-Layout-Variante
   *  gekoppelt (zentriert vs. links). Default: links.
   *  @deprecated zugunsten von `logoPosition`/`headerStyle`. */
  logoAlign?: "center" | "left" | null;
  /** Wo das Logo erscheint:
   *   - left/right/center: im Kopf, an der jeweiligen Position
   *   - footer:            unter dem Text, im Footer-Bereich
   *  Default: left. Greift nur für Studio-gebrandete Mails. */
  logoPosition?: "left" | "right" | "center" | "footer" | null;
  /** Optik des Kopfbereichs:
   *   - line:   weißer Kopf mit Akzentlinie als Trenner
   *   - banner: farbiger Balken in der Akzentfarbe
   *  Default: line. */
  headerStyle?: "line" | "banner" | null;
}

/**
 * The one line of layout chrome not supplied by the caller. It follows the
 * recipient's language like the rest of the mail, so it is a Phrase and the
 * type demands a translation per locale. {link} wraps the product name.
 */
const layoutPhrases = {
  sentVia: {
    de: "Verschickt von {link}",
    en: "Sent via {link}",
    it: "Inviato tramite {link}",
    fi: "Lähetetty palvelulla {link}",
  fr: "Envoyé via {link}" },
} satisfies Record<string, Phrase>;

export interface RenderMailOpts {
  /** Inhalt des Mail-Body als HTML-Fragmente (z.B. aus mailParagraph()) */
  bodyHtml: string;
  /** Optional: Branding fuer Galerie-Einladungen. Default = Lumio-Branding. */
  branding?: MailBranding;
  /** Optional: Praeheader-Text — wird in Inbox-Preview unter dem Subject
   *  angezeigt. Wirkt subtil aber sehr stark auf Open-Rates. */
  preheader?: string;
  /** Sprache dieser Mail — steuert den Footer-Text und das lang-Attribut.
   *  Bewusst Pflichtfeld statt Default: ein vergessenes Feld soll ein
   *  Typfehler sein, kein still falsches Deutsch (Issue #12). */
  locale: MailLocale;
}

/**
 * Generiert das komplette HTML-Dokument fuer eine Mail. Empfangt
 * inneres HTML-Fragment + Branding und wraps es in den Standard-
 * Layout.
 */
export function renderMailLayout(opts: RenderMailOpts): string {
  const accent = opts.branding?.accentColor || LUMIO_BRAND_COLOR;
  const brandName = opts.branding?.brandName || "Lumio";
  const logoUrl = opts.branding?.logoUrl;
  const footerNote = opts.branding?.footerNote;
  const preheader = opts.preheader ?? "";
  const locale = opts.locale;
  // Eigener Text der Instanz schlaegt den uebersetzten Standard. Er wird
  // escaped: die Quelle ist zwar der Betreiber selbst, aber ein < im Text
  // soll die Mail nicht zerlegen.
  // Reihenfolge: was im Super-Admin eingetragen wurde, schlaegt die
  // Umgebung, und die schlaegt den uebersetzten Standard. So kann eine
  // Instanz ohne .env-Zugriff gebrandet werden, ohne dass bestehende
  // Deployments mit gesetzter Umgebungsvariable ihre Einstellung verlieren.
  const footerText =
    instanceSetting(KEY_MAIL_FOOTER_TEXT) ?? config.MAIL_FOOTER_TEXT;
  const footerUrl =
    instanceSetting(KEY_MAIL_FOOTER_URL) ??
    config.MAIL_FOOTER_URL ??
    "https://github.com/markusthiel/lumio";
  const lumioLink =
    `<a href="${escapeHtml(footerUrl)}" ` +
    `style="color:${LUMIO_MUTED_COLOR};text-decoration:underline;">Lumio</a>`;
  const sentViaHtml = footerText
    ? interpolate(escapeHtml(footerText), { link: lumioLink })
    : phrase(layoutPhrases.sentVia, locale, { link: lumioLink });

  // Zwei Achsen mit Fallback-Kette auf den (deprecated) logoAlign.
  const logoPosition: "left" | "right" | "center" | "footer" =
    opts.branding?.logoPosition ||
    (opts.branding?.logoAlign === "center" ? "center" : "left");
  const headerStyle: "line" | "banner" = opts.branding?.headerStyle || "line";
  const isBanner = headerStyle === "banner";
  const logoInFooter = logoPosition === "footer";
  // Header-Ausrichtung nur relevant, wenn das Logo im Kopf sitzt.
  const headerAlign =
    logoPosition === "center"
      ? "center"
      : logoPosition === "right"
        ? "right"
        : "left";

  // Logo-Tag (für Kopf ODER Footer wiederverwendet). Im Banner liegt es
  // auf der Akzentfläche; sonst auf Weiß. Ohne Logo: Wortmarke.
  const wordmarkColor = isBanner ? "#ffffff" : accent;
  // Ohne eigenes Studio-Logo greift die Lumio-Bildmarke — aber nur, wenn
  // es auch Lumios eigene Mail ist. Ein Studio, das einen Namen gesetzt
  // hat aber kein Logo, bekommt weiterhin seinen Namen als Wortmarke;
  // die Lumio-Marke waere dort schlicht falsch.
  const isLumioBrand = !opts.branding?.brandName || brandName === "Lumio";
  const lumioLogoSrc = isBanner ? LUMIO_LOGO_LIGHT : LUMIO_LOGO_DARK;
  const logoImg = logoUrl
    ? `<img src="${escapeAttr(logoUrl)}" alt="${escapeAttr(brandName)}" style="max-height:48px;max-width:200px;display:inline-block;border:0;" />`
    : isLumioBrand
      ? `<img src="${escapeAttr(lumioLogoSrc)}" alt="Lumio" width="${LUMIO_LOGO_W}" height="${LUMIO_LOGO_H}" style="width:${LUMIO_LOGO_W}px;height:${LUMIO_LOGO_H}px;display:inline-block;border:0;" />`
      : `<div style="font-size:22px;font-weight:600;color:${wordmarkColor};letter-spacing:-0.02em;">${escapeHtml(brandName)}</div>`;

  // Kopfzeile. Sitzt das Logo im Footer, zeigt der Kopf kein Logo —
  // bei 'line' nur einen schmalen Akzentstreifen, bei 'banner' den
  // farbigen Balken (als Markenakzent ohne Inhalt).
  let headerRow = "";
  if (!logoInFooter) {
    const headerCellStyle = isBanner
      ? `padding:28px 32px;background-color:${accent};`
      : `padding:24px 32px;border-bottom:2px solid ${accent};`;
    headerRow = `<tr><td align="${headerAlign}" style="${headerCellStyle}">${logoImg}</td></tr>`;
  } else {
    headerRow = isBanner
      ? `<tr><td style="padding:14px 32px;background-color:${accent};font-size:1px;line-height:1px;">&nbsp;</td></tr>`
      : `<tr><td style="padding:0;border-top:3px solid ${accent};font-size:1px;line-height:1px;">&nbsp;</td></tr>`;
  }

  // Footer-Logo: nur wenn Logo-Position = footer. Zentriert über dem
  // Standard-Footer-Text.
  const footerLogoHtml = logoInFooter
    ? `<div style="text-align:center;padding:0 0 12px;">${logoImg}</div>`
    : "";

  const footerHtml = footerNote
    ? `<p style="margin:0 0 8px;color:${LUMIO_MUTED_COLOR};font-size:12px;line-height:1.5;">${escapeHtml(footerNote)}</p>`
    : "";

  return `<!doctype html>
<html lang="${opts.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(brandName)}</title>
</head>
<body style="margin:0;padding:0;background-color:${LUMIO_BG_COLOR};font-family:${FONT_STACK};color:${LUMIO_TEXT_COLOR};">
<!-- Praeheader (versteckt im Body, sichtbar in der Inbox-Preview) -->
<div style="display:none;font-size:1px;color:${LUMIO_BG_COLOR};line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">
${escapeHtml(preheader)}
</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:${LUMIO_BG_COLOR};">
  <tr>
    <td align="center" style="padding:32px 16px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid ${LUMIO_BORDER_COLOR};border-radius:12px;overflow:hidden;">
        <!-- Header -->
        ${headerRow}
        <!-- Body -->
        <tr>
          <td style="padding:32px;font-size:15px;line-height:1.6;color:${LUMIO_TEXT_COLOR};">
            ${opts.bodyHtml}
          </td>
        </tr>
        <!-- Footer -->
        <tr>
          <td style="padding:20px 32px;background-color:#fafafa;border-top:1px solid ${LUMIO_BORDER_COLOR};">
            ${footerLogoHtml}
            ${footerHtml}
            <p style="margin:0;color:${LUMIO_MUTED_COLOR};font-size:12px;line-height:1.5;">
              ${sentViaHtml}
            </p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// HTML-Bausteine fuer Template-Bodies
// ---------------------------------------------------------------------------

/** Standard-Absatz. */
export function mailParagraph(text: string): string {
  return `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${LUMIO_TEXT_COLOR};">${escapeHtml(text)}</p>`;
}

/** Absatz mit Inline-Variablen — Platzhalter ${name} in text durch
 *  values ersetzen. Werte werden HTML-escaped, der umgebende Text
 *  auch. */
export function mailParagraphInterpolated(
  template: string,
  values: Record<string, string>
): string {
  let html = escapeHtml(template);
  for (const [key, val] of Object.entries(values)) {
    html = html.replaceAll(`\${${key}}`, `<strong>${escapeHtml(val)}</strong>`);
  }
  return `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${LUMIO_TEXT_COLOR};">${html}</p>`;
}

/** Sub-Heading innerhalb des Bodys. */
export function mailHeading(text: string): string {
  return `<h2 style="margin:0 0 12px;font-size:18px;font-weight:600;color:${LUMIO_TEXT_COLOR};letter-spacing:-0.01em;">${escapeHtml(text)}</h2>`;
}

/** CTA-Button. Akzentfarbe optional — default Lumio-Amber. */
export function mailButton(
  href: string,
  label: string,
  accentColor?: string | null
): string {
  const color = accentColor || LUMIO_BRAND_COLOR;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0;">
  <tr>
    <td align="center" style="background-color:${color};border-radius:8px;">
      <a href="${escapeAttr(href)}" style="display:inline-block;padding:12px 24px;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;font-family:${FONT_STACK};">${escapeHtml(label)}</a>
    </td>
  </tr>
</table>`;
}

/** Aufzaehlung. */
export function mailBullets(items: string[]): string {
  const lis = items
    .map(
      (i) =>
        `<li style="margin:0 0 8px;color:${LUMIO_TEXT_COLOR};">${escapeHtml(i)}</li>`
    )
    .join("");
  return `<ul style="margin:0 0 16px;padding-left:20px;font-size:15px;line-height:1.6;">${lis}</ul>`;
}

/** Bild über die volle Inhaltsbreite (z. B. Inline-Anhang per cid:). */
export function mailImage(src: string, alt: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:8px 0 16px;">
  <tr>
    <td>
      <img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" width="520" style="display:block;width:100%;max-width:520px;height:auto;border:1px solid ${LUMIO_BORDER_COLOR};border-radius:8px;" />
    </td>
  </tr>
</table>`;
}

/** Trennlinie. */
export function mailDivider(): string {
  return `<hr style="border:none;border-top:1px solid ${LUMIO_BORDER_COLOR};margin:24px 0;" />`;
}

/** Klein-Box mit grauem Hintergrund — fuer "Du musst nichts weiter
 *  tun"-Hinweise oder Sicherheits-Footer. */
export function mailNoticeBox(text: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:16px 0;">
  <tr>
    <td style="padding:16px;background-color:#fafafa;border:1px solid ${LUMIO_BORDER_COLOR};border-radius:8px;font-size:14px;line-height:1.6;color:${LUMIO_MUTED_COLOR};">
      ${escapeHtml(text)}
    </td>
  </tr>
</table>`;
}

/** Persoenliche Nachricht (z.B. vom Studio an den Endkunden) hervorheben.
 *  Akzent-Border links, italic. */
export function mailQuoteBlock(text: string, accentColor?: string | null): string {
  const color = accentColor || LUMIO_BRAND_COLOR;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:16px 0;">
  <tr>
    <td style="padding:0 0 0 16px;border-left:3px solid ${color};font-size:15px;line-height:1.6;color:${LUMIO_TEXT_COLOR};font-style:italic;">
      ${escapeHtml(text).replace(/\n/g, "<br>")}
    </td>
  </tr>
</table>`;
}

// ---------------------------------------------------------------------------
// HTML/Attribut-Escaping. Minimale, klare Implementation.
// ---------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(s: string): string {
  // gleiche Sanitation wie HTML-content — Attribute-Werte sind in
  // Quotes, also Quotes escapen reicht plus die Standard-Suspekten.
  return escapeHtml(s);
}
