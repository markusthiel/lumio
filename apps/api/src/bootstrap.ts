/**
 * Lumio API — Bootstrap
 *
 * Wird beim Start ausgeführt. Stellt sicher, dass im single-Mode immer
 * genau ein Tenant existiert; synchronisiert die Default-Billing-Pläne
 * (Limits/Preise) bei jedem Start aus services/plans.ts in die DB.
 */
import { prisma } from "./db.js";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { dpaProcessor } from "./services/dpa.js";
import { PLANS, type PlanSlug } from "./services/plans.js";
import { isPlatformHost, subdomainLabel } from "./lib/reserved-host.js";

export async function bootstrap(): Promise<void> {
  await ensureTenant();
  await warnCollidingCustomDomains();
  if (config.BILLING_ENABLED) {
    await seedDefaultPlans();
    if (!dpaProcessor()) {
      logger.error(
        "bootstrap: DPA_PROCESSOR_NAME and DPA_PROCESSOR_ADDRESS are not set, studios cannot open or confirm the data processing agreement"
      );
    }
  }
}

async function ensureTenant(): Promise<void> {
  const count = await prisma.tenant.count();

  if (config.DEPLOYMENT_MODE === "single") {
    if (count === 0) {
      const tenant = await prisma.tenant.create({
        data: {
          slug: "default",
          name: "My Studio",
          status: "active",
        },
      });
      logger.info(
        { tenantId: tenant.id, slug: tenant.slug },
        "bootstrap: created default tenant"
      );
    } else if (count > 1) {
      logger.warn(
        { count },
        "bootstrap: deployment_mode=single but multiple tenants exist — using the first"
      );
    }
    return;
  }

  // multi-mode
  if (count === 0) {
    logger.info(
      "bootstrap: deployment_mode=multi, no tenants yet — use the admin tools to create one"
    );
  } else {
    logger.info({ count }, "bootstrap: multi-mode, tenants found");
  }
}

/**
 * Lists custom-domain rows that the tenant resolver never serves through
 * the custom domain (lib/custom-domain customDomainBlock): platform hosts
 * and another tenant's <slug>.<base>. Such rows predate the write checks;
 * the slug owner keeps its host, the holder's custom domain is inert. One
 * warning with tenant id and domain only, so the operator can clean up:
 * such a row becomes active again if the colliding tenant is deleted or
 * renamed.
 */
async function warnCollidingCustomDomains(): Promise<void> {
  // Single mode: every unresolved host falls back to the one tenant, so
  // such a row still reaches it (and there is no other tenant to collide
  // with).
  if (config.DEPLOYMENT_MODE === "single") return;
  // Only a hint for the operator: it must never abort startup.
  try {
    await logCollidingCustomDomains();
  } catch (err) {
    logger.warn({ err }, "bootstrap: could not check custom domains");
  }
}

async function logCollidingCustomDomains(): Promise<void> {
  const rows = await prisma.tenant.findMany({
    where: { customDomain: { not: null } },
    select: { id: true, slug: true, customDomain: true },
  });
  const hosts = { baseDomain: config.LUMIO_DOMAIN_BASE, publicUrl: config.PUBLIC_URL };
  const labelOf = (domain: string) => subdomainLabel(domain, config.LUMIO_DOMAIN_BASE);

  const labels = [
    ...new Set(rows.map((r) => labelOf(r.customDomain!)).filter((l): l is string => !!l)),
  ];
  const owned =
    labels.length > 0
      ? new Set(
          (
            await prisma.tenant.findMany({
              where: { slug: { in: labels } },
              select: { slug: true },
            })
          ).map((t) => t.slug),
        )
      : new Set<string>();

  const colliding = rows
    .filter((r) => {
      const domain = r.customDomain!;
      if (isPlatformHost(domain, hosts)) return true;
      const label = labelOf(domain);
      return !!label && label !== r.slug && owned.has(label);
    })
    .map((r) => ({ id: r.id, customDomain: r.customDomain }));

  if (colliding.length > 0) {
    logger.warn(
      { tenants: colliding },
      "bootstrap: custom domain is a platform host or another tenant's subdomain and is ignored; clear or change it in the super admin",
    );
  }
}

/**
 * Im single-Mode (oder generell für Self-Hosting ohne Billing-Logik) wird
 * der Default-Tenant zurückgegeben. Im multi-Mode liefert die Funktion
 * NULL, wenn keine Auflösung möglich ist — der Caller muss dann explizit
 * über Subdomain/Custom-Domain/Slug auflösen.
 */
export async function getDefaultTenantId(): Promise<string | null> {
  if (config.DEPLOYMENT_MODE !== "single") return null;
  const t = await prisma.tenant.findFirst({ orderBy: { createdAt: "asc" } });
  return t?.id ?? null;
}

async function seedDefaultPlans(): Promise<void> {
  // Die Plan-Limits + Preise sind in services/plans.ts die kanonische
  // Quelle (wird auch von Stripe-Bootstrap, Billing, Signup und Usage
  // genutzt). Wir synchronisieren sie bei JEDEM Start per Upsert in die
  // DB, damit die DB-Zeilen nie von PLANS abweichen — sonst zeigt z.B.
  // die Super-Admin-Area (liest billing_plans.storageGib) stale Limits,
  // während die Tenant-Sicht (rechnet über PLANS) korrekt ist.
  // Bewusst NICHT angefasst, weil pro Umgebung/Admin gepflegt:
  // stripePriceIdMonthly/Yearly (Stripe-Bootstrap-Script),
  // printApplicationFeeBps und isActive.
  const sortOrder: Record<PlanSlug, number> = {
    trial: 0,
    start: 5,
    solo: 10,
    studio: 20,
    pro: 30,
  };
  // plans.ts kennt kein analytics-Flag — wir leiten es ab: ab Studio
  // aufwärts (und im Vollzugriffs-Trial) verfügbar, in Start/Solo nicht.
  const analyticsAllowed: Record<PlanSlug, boolean> = {
    trial: true,
    start: false,
    solo: false,
    studio: true,
    pro: true,
  };

  const data = (Object.keys(PLANS) as PlanSlug[]).map((slug) => {
    const p = PLANS[slug];
    return {
      slug,
      name: p.name,
      description: p.description,
      storageGib: p.storageGib,
      // Infinity (unbegrenzte Galerien) → null im DB-Modell.
      galleriesMax: Number.isFinite(p.activeGalleries)
        ? p.activeGalleries
        : null,
      usersMax: p.teamMembers,
      customDomain: p.customDomains > 0,
      whiteLabel: p.brandings > 0,
      watermarking: p.watermarkAllowed,
      analytics: analyticsAllowed[slug],
      priceMonthlyCents: p.priceMonthlyCents,
      priceYearlyCents: p.priceYearlyCents,
      currency: "EUR",
      sortOrder: sortOrder[slug],
    };
  });

  // Upsert pro Slug: anlegen falls neu, sonst die PLANS-abgeleiteten
  // Felder aktualisieren. slug ist der unique Key. Stripe-Price-IDs /
  // printApplicationFeeBps / isActive sind NICHT Teil von `data` und
  // bleiben dadurch unverändert erhalten.
  for (const d of data) {
    const { slug, ...fields } = d;
    await prisma.billingPlan.upsert({
      where: { slug },
      create: d,
      update: fields,
    });
  }
  logger.info(`bootstrap: synced ${data.length} billing plans from PLANS`);
}
