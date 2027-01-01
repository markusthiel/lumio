/**
 * Lumio API — Configuration
 *
 * Liest und validiert alle Environment-Variablen.
 * Fehlende oder ungültige Pflicht-Variablen führen zu einem Fail-Fast.
 */
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().default(3001),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  DEPLOYMENT_MODE: z.enum(["single", "multi"]).default("single"),
  PUBLIC_URL: z.string().url().default("http://localhost:3000"),

  /** Basis-Domain für Subdomain-Tenant-Resolution (<slug>.<base>).
   * Nur im Multi-Mode relevant. Wird auch für die Studio-URL-Anzeige
   * und Custom-Domain-DNS-Hinweise verwendet. */
  LUMIO_DOMAIN_BASE: z.string().optional(),
  /** Öffentliche IP(v4) des Servers — für Custom-Domain-DNS-Checks.
   * Wir zeigen dem User "setze einen A-Record auf <IP>" und können
   * prüfen ob die DNS-Auflösung der Custom-Domain darauf zeigt. Wenn
   * nicht gesetzt, wird der DNS-Vergleich übersprungen (nur Resolve-
   * Anzeige ohne Soll/Ist-Abgleich). */
  LUMIO_PUBLIC_IP: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().optional()
  ),

  /** Rechtliche Links des Betreibers (Impressum / Datenschutz). Werden
   *  als Footer-Links auf Login-, Galerie- und Studio-Seiten angezeigt.
   *  Self-Hoster setzen hier ihre eigenen URLs; bleibt es leer, wird
   *  kein Link angezeigt. Absolute URL empfohlen (z.B.
   *  https://example.de/impressum), relative Pfade sind erlaubt. */
  LUMIO_LEGAL_IMPRINT_URL: z.string().optional(),
  LUMIO_LEGAL_PRIVACY_URL: z.string().optional(),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default("redis://redis:6379"),

  STORAGE_PROVIDER: z
    .enum(["minio", "s3", "r2", "b2", "wasabi", "custom"])
    .default("minio"),
  S3_ENDPOINT: z.string().min(1),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  // Way out of the boot guard below: start although S3_ACCESS_KEY or
  // S3_SECRET_KEY are still placeholders. Meant only until they are changed.
  ALLOW_PLACEHOLDER_S3_KEYS: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  S3_FORCE_PATH_STYLE: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  S3_PUBLIC_URL: z.string().optional(),
  // Fallback-Port für browser-erreichbare presigned URLs, wenn
  // S3_PUBLIC_URL nicht gesetzt ist: http://<request-host>:<dieser Port>.
  // Muss dem Host-Port-Mapping des MinIO-Containers entsprechen —
  // deshalb bewusst derselbe Variablenname wie im docker-compose.yml.
  MINIO_API_PORT: z.string().default("9000"),
  // Kommaseparierte Feature-Flag-Keys, die GLOBAL aktiviert werden
  // (z.B. "print_shop,advanced_analytics"). Gedacht für Self-Hosting
  // ohne Super-Admin-UI. Ein expliziter Per-Tenant-Override aus dem
  // Super-Admin-UI (Multi-Mode) gewinnt weiterhin — auch zum
  // Deaktivieren. Unbekannte Keys werden beim Start mit Warnung
  // ignoriert. Verfügbare Keys: siehe services/feature-flags.ts.
  FEATURES_ENABLED: z.string().default(""),
  // Which proxies the API trusts for the visitor address (#86): "true"
  // (default, as always), "false", a hop count or IP addresses/ranges.
  // Parsed and checked in lib/trust-proxy.ts; an invalid value stops start.
  LUMIO_API_TRUST_PROXY: z.string().default("true"),
  // Kommaseparierte Print-Provider-Keys, die GLOBAL aktiviert werden
  // (z.B. "prodigi,gelato"). Self-Hosting-Pendant zum Super-Admin-UI
  // /super/print-providers. Ein expliziter DB-Eintrag (Super-Admin)
  // gewinnt weiterhin. Self-Print ist immer aktiv.
  PRINT_PROVIDERS_ENABLED: z.string().default(""),

  JWT_SECRET: z.string().min(16),
  SESSION_SECRET: z.string().min(16),

  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_FROM: z.string().optional(),
  // Optionale globale Antwortadresse (Reply-To-Header). Sinnvoll wenn
  // SMTP_FROM eine noreply-Adresse ist: Antworten der Empfaenger landen
  // dann hier statt im Nirvana. Format wie SMTP_FROM, z.B.
  // "Lumio Support <support@example.com>". Kein Default — ohne Wert
  // wird kein Reply-To gesetzt (Verhalten wie bisher).
  SMTP_REPLY_TO: z.string().optional(),

  // Support-Adresse, die in System-Mails als Kontakt genannt wird
  // (Willkommen, Loeschbestaetigung, Sicherheitshinweise). Bare Mail-
  // Adresse, z.B. "support@example.com". Ohne Wert faellt Lumio auf
  // die Adresse aus SMTP_REPLY_TO zurueck; ist auch die leer, wird
  // in den Mails gar keine Kontaktadresse genannt (statt einer
  // fremden — frueher stand hier fest support@lumio-cloud.de, was
  // fuer Self-Hoster ins Leere lief).
  SUPPORT_EMAIL: z.string().optional(),
  // Optionale separate Adresse fuer Produkt-Feedback. Ohne Wert wird
  // SUPPORT_EMAIL benutzt.
  FEEDBACK_EMAIL: z.string().optional(),

  // Sprache fuer ausgehende Mails, wenn weder am Tenant noch am User
  // eine gesetzt ist. Betrifft NUR Mails — die Oberflaeche haengt am
  // Cookie des jeweiligen Browsers und wird hiervon nicht beeinflusst.
  // Optional mit Default, also kein Breaking Change fuer Self-Hoster:
  // ohne Eintrag bleibt alles auf Deutsch wie bisher.
  // Literal-Liste statt Import aus mail-i18n.ts (das wuerde config.ts
  // <-> mail-i18n.ts zirkulaer machen, mail-i18n.ts importiert config
  // bereits) — MUSS mit MAIL_LOCALES dort synchron gehalten werden.
  DEFAULT_MAIL_LOCALE: z.enum(["de", "en", "it", "fi", "fr"]).default("de"),

  /**
   * Fusszeile der Mails: "Verschickt von Lumio".
   *
   * Leer gelassen greift der uebersetzte Standard, der der Sprache des
   * Empfaengers folgt und auf das Repository verlinkt. Wer hier etwas
   * eintraegt, ersetzt ihn woertlich — sinnvoll fuer eine gehostete Instanz,
   * die dort ihren eigenen Satz und ihre eigene Adresse stehen haben will.
   *
   * Achtung, bewusster Kompromiss: eigener Text wird NICHT uebersetzt. Er
   * erscheint so in jeder Mail, unabhaengig von der Sprache des Empfaengers.
   * Auf einer Instanz mit mehreren Sprachen ist der Standard daher meist die
   * bessere Wahl. {link} wird durch den verlinkten Produktnamen ersetzt.
   */
  //
  // Beide Felder behandeln den LEEREN String wie "nicht gesetzt". Das ist
  // nicht kosmetisch: docker-compose schreibt `VAR=${VAR:-}`, und eine nicht
  // gesetzte Variable kommt damit als "" in der Umgebung an, nicht als
  // undefined. Ohne dieses Preprocessing scheiterte z.string().url() an ""
  // und die API startete auf JEDER Instanz nicht mehr, die den Wert nicht
  // ausdruecklich setzt.
  MAIL_FOOTER_TEXT: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().optional()
  ),
  /** Ziel des Produktnamens in der Fusszeile. Default: das Repository. */
  MAIL_FOOTER_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().url().optional()
  ),

  SMTP_SECURE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),

  /** Default Pro-File-Upload-Limit in MiB. Tenants können das in
   * ihren Settings überschreiben (tenants.maxUploadMib), aber NIE
   * über MAX_UPLOAD_HARD_CAP_MIB. Self-Hoster setzen das auf was
   * sie eben für ihren Storage praktisch finden. */
  MAX_FILE_SIZE_MIB: z.coerce.number().int().default(10240),
  /** Default-Allowlist erlaubter Datei-Arten beim Upload (kommagetrennt).
   *  Werte: image,heic,raw,video,pdf,other. "other" aufnehmen = Filter aus.
   *  Pro Studio via tenants.uploadAllowedKinds uebersteuerbar. */
  UPLOAD_ALLOWED_KINDS: z.string().default("image,heic,raw,video,pdf"),
  /** Hard-Cap für ALLE pro-File-Limits in MiB. Letzte Schutzlinie
   * gegen versehentliche Misskonfiguration und gegen SaaS-Miss-
   * brauch. Tenant-Settings dürfen nicht über diesen Wert. */
  MAX_UPLOAD_HARD_CAP_MIB: z.coerce.number().int().default(10240),

  /** Default für die max. Größe eines Download-Pakets (Teil-ZIP) in MiB.
   * Tenants können das in ihren Settings überschreiben
   * (tenants.zipPartMaxMib), aber NIE über ZIP_PART_MAX_HARD_CAP_MIB.
   * Nicht gesetzt → 8192 (8 GiB). */
  ZIP_PART_MAX_MIB: z.coerce.number().int().positive().optional(),
  /** @deprecated Alt-ENV aus v0.45.0 in Bytes. Wird nur noch als Fallback
   * gelesen, wenn ZIP_PART_MAX_MIB nicht gesetzt ist. Bitte auf
   * ZIP_PART_MAX_MIB umstellen. */
  ZIP_PART_MAX_BYTES: z.coerce.number().int().positive().optional(),
  /** Hard-Cap für pro-Tenant-Paketgrößen in MiB. Letzte Schutzlinie
   * gegen Misskonfiguration/SaaS-Missbrauch. Default 50 GiB. */
  ZIP_PART_MAX_HARD_CAP_MIB: z.coerce.number().int().default(51200),

  /** Zwei-Faktor für Super-Admins verpflichtend (#85). true → ein Super-
   *  Admin ohne 2FA kann sich zwar anmelden, kommt aber nur noch an die
   *  2FA-Einrichtung, bis ein zweiter Faktor aktiv ist. Default false,
   *  damit bestehende Installationen nach einem Update nicht ausgesperrt
   *  sind. */
  SUPER_ADMIN_REQUIRE_2FA: z
    .string()
    .default("false")
    .transform((v) => v === "true"),

  BILLING_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  STRIPE_SECRET_KEY: z.string().optional(),
  /** Signing secret of the webhook endpoint for the platform's own events
   *  (subscriptions, invoices). */
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /** Signing secret of the second endpoint, for events on connected accounts
   *  (print shop payments). Same URL, but Stripe gives every endpoint its
   *  own secret. Without it no online print payment is offered. */
  STRIPE_CONNECT_WEBHOOK_SECRET: z.string().optional(),

  // Cloudflare Turnstile (CAPTCHA) für den Self-Service-Signup. Nur aktiv,
  // wenn ein Secret gesetzt ist — sonst wird der Signup nicht gegated
  // (Self-Hoster/Single-Mode brauchen das nicht). Der zugehörige Site-Key
  // lebt im Frontend/Marketing-Site-Env (PUBLIC_TURNSTILE_SITE_KEY).
  TURNSTILE_SECRET_KEY: z.string().optional(),
  /** Zusaetzlich gesperrte E-Mail-Domains beim Self-Service-Signup,
   * komma-separiert (z.B. "example-trash.com,other.io"). Ergaenzt die
   * eingebaute Wegwerf-Liste. Leer = nur eingebaute Liste. */
  SIGNUP_BLOCKED_EMAIL_DOMAINS: z.string().optional(),
  /** Publishable key — wird ans Frontend gegeben für Checkout-Forms.
   * Frontend braucht den, weil Stripe-Elements im Browser laufen.
   * Beginnt mit pk_test_ oder pk_live_. */
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  // Whether the prices of the plans include VAT (inclusive) or Stripe adds it
  // (exclusive). After a change run the stripe-bootstrap script with
  // --migrate: the tax behaviour of an existing Stripe price is fixed.
  /** The operator as the processor in the data processing agreement. Only
   *  used with BILLING_ENABLED; without both there is no agreement. */
  DPA_PROCESSOR_NAME: z.string().trim().optional(),
  DPA_PROCESSOR_ADDRESS: z.string().trim().optional(),

  STRIPE_TAX_BEHAVIOR: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.enum(["inclusive", "exclusive"]).default("exclusive")
  ),
  /** URL-Basis für Checkout/Portal-Returns. Default = SaaS-Domain.
   * Wird in der success_url / cancel_url verwendet. */
  STRIPE_RETURN_URL_BASE: z
    .string()
    .default("https://studio.lumio-cloud.de"),
  /** Test-Mode-Flag: Stripe-Calls gegen Test-Endpoints, Tenants
   * mit dem ?test=1-Query-Parameter dürfen Test-Sign-ups machen.
   * In Production auf false, dann ist Test-Mode-Sign-up gesperrt. */
  STRIPE_TEST_MODE: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  /** Billing-Archiv-Lifecycle (nur SaaS). Tage im Read-only, bevor ein
   * gekündigtes/unbezahltes Studio "kalt" archiviert wird (Galerien
   * offline, Renditions aus dem Bucket gelöscht). */
  BILLING_ARCHIVE_AFTER_DAYS: z.coerce.number().int().positive().default(30),
  /** Monate ab Abo-Ende (readOnlySince), bis ein archiviertes Studio
   * endgültig gelöscht wird. Only for studios billing has not suspended;
   * suspended ones follow services/suspension-purge.ts. */
  BILLING_PURGE_AFTER_MONTHS: z.coerce.number().int().positive().default(12),
});

let parsed: z.infer<typeof envSchema>;

try {
  parsed = envSchema.parse(process.env);
} catch (err) {
  if (err instanceof z.ZodError) {
    const issues = err.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    console.error(
      `[lumio:api] Invalid environment configuration:\n${issues}\n` +
        `Refer to .env.example for required variables.`
    );
  } else {
    console.error("[lumio:api] Failed to load configuration:", err);
  }
  process.exit(1);
}

export const config = parsed;
export type AppConfig = typeof config;

/**
 * Sicherheits-Guard: In Production darf NIE mit einem Platzhalter- oder
 * Default-Secret gestartet werden. JWT_SECRET/SESSION_SECRET signieren
 * Sessions und Visitor-Cookies — der Platzhalter aus .env.example steht
 * öffentlich im Repo, ein vergessener Wert würde fälschbare Tokens
 * bedeuten. Lieber hart abbrechen als unsicher laufen.
 *
 * S3_ACCESS_KEY/S3_SECRET_KEY are checked too: docker-compose uses them as
 * the root credentials of the bundled MinIO/RustFS, so the .env.example
 * placeholder would give anyone full access to the stored files.
 *
 * Greift nur in Production, damit lokale Dev-/Test-Setups mit simplen
 * Werten weiter funktionieren.
 */
const GUARDED_SECRETS = [
  "JWT_SECRET",
  "SESSION_SECRET",
  "S3_ACCESS_KEY",
  "S3_SECRET_KEY",
] as const;
type GuardedSecret = (typeof GUARDED_SECRETS)[number];

const looksDefault = (v: string) =>
  /changeme/i.test(v) || /^your[_-]/i.test(v) || /placeholder/i.test(v);

/** Returns the names of secrets that still look like a placeholder. */
export function findWeakSecrets(
  env: Partial<Record<GuardedSecret, string>>
): GuardedSecret[] {
  return GUARDED_SECRETS.filter((key) => {
    const val = env[key];
    return typeof val === "string" && val !== "" && looksDefault(val);
  });
}

const STORAGE_SECRETS: readonly GuardedSecret[] = [
  "S3_ACCESS_KEY",
  "S3_SECRET_KEY",
];

/**
 * Decides whether the API may start with the given secrets and what to log.
 * `allowPlaceholderS3Keys` (ALLOW_PLACEHOLDER_S3_KEYS) covers only the S3
 * keys, so an existing installation can run until they are changed; the
 * signing secrets always block the start. Messages name the variables, never
 * their values.
 */
export function checkBootSecrets(
  env: Partial<Record<GuardedSecret, string>>,
  allowPlaceholderS3Keys: boolean
): { ok: boolean; message?: string } {
  const weak = findWeakSecrets(env);
  const weakStorage = weak.filter((key) => STORAGE_SECRETS.includes(key));
  const blocking = allowPlaceholderS3Keys
    ? weak.filter((key) => !STORAGE_SECRETS.includes(key))
    : weak;

  if (blocking.length > 0) {
    let message =
      `[lumio:api] Refusing to start: insecure secret(s) detected: ${blocking.join(", ")}.\n` +
      `Set strong, unique values (e.g. \`openssl rand -hex 32\`). ` +
      `The placeholder values from .env.example are publicly known and ` +
      `would allow forging session/visitor tokens or accessing the ` +
      `object storage.`;
    if (blocking.some((key) => STORAGE_SECRETS.includes(key))) {
      message +=
        `\nChanging the S3 keys of the bundled storage: the stored files are kept. ` +
        `Set both values in .env, then recreate the storage together with the API:\n` +
        `  docker compose up -d --force-recreate minio minio_init api worker\n` +
        `(If you start Lumio with your own -f files, use the same ones here.) ` +
        `Details: docs/OPERATIONS.md, "Boot guard".\n` +
        `To start with the current keys until then, set ` +
        `ALLOW_PLACEHOLDER_S3_KEYS=true in .env and run ` +
        `\`docker compose up -d api\` (a restart does not re-read .env). Anyone who can reach the ` +
        `storage can read and delete all files in the meantime.`;
    }
    return { ok: false, message };
  }

  if (weakStorage.length > 0) {
    return {
      ok: true,
      message:
        `[lumio:api] WARNING: starting with publicly known placeholder value(s) ` +
        `for ${weakStorage.join(", ")} because ALLOW_PLACEHOLDER_S3_KEYS=true is set. ` +
        `Anyone who can reach the storage can read and delete all files. ` +
        `Change the keys (the stored files are kept) and remove the variable: ` +
        `docs/OPERATIONS.md, "Boot guard".`,
    };
  }
  return { ok: true };
}

if (config.NODE_ENV === "production") {
  const check = checkBootSecrets(config, config.ALLOW_PLACEHOLDER_S3_KEYS);
  if (check.message) console.error(check.message);
  if (!check.ok) process.exit(1);
}
