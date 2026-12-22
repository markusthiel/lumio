/**
 * Lumio API — warns about the published acme-dns password.
 *
 * Up to v0.120.0 every new installation got the Postgres role acme_dns with
 * the password from the public repository. An update does not change an
 * existing database, so the operator has to (docs/WILDCARD.md).
 */
import { PrismaClient } from "@prisma/client";

import { config } from "../config.js";
import { prisma } from "../db.js";
import { logger } from "../logger.js";

const PUBLISHED_PASSWORD = "acme_dns_local_pw";

/**
 * Logs a warning if the role exists and still accepts that password. Makes
 * one login attempt and never throws. With a changed password Postgres
 * writes the refused login to its own log, once per API start.
 */
export async function warnIfPublishedAcmeDnsPassword(): Promise<void> {
  try {
    const roles = await prisma.$queryRaw<unknown[]>`
      SELECT 1 AS found FROM pg_roles WHERE rolname = 'acme_dns' AND rolcanlogin`;
    if (roles.length === 0 || !(await acceptsPublishedPassword())) return;
    logger.warn(
      'the database role acme_dns still has the password from the public source code; see docs/WILDCARD.md, "Installations set up before this script existed"'
    );
  } catch {
    // Without the error: it could contain the connection string.
    logger.debug("could not check the acme_dns database role");
  }
}

async function acceptsPublishedPassword(): Promise<boolean> {
  const url = new URL(config.DATABASE_URL);
  url.username = "acme_dns";
  url.password = PUBLISHED_PASSWORD;
  url.pathname = "/acme_dns";
  url.searchParams.set("connect_timeout", "5");
  url.searchParams.set("connection_limit", "1");

  const client = new PrismaClient({ datasourceUrl: url.href, log: [] });
  try {
    await client.$connect();
    return true;
  } catch (err) {
    // P1003: logged in, but the database does not exist.
    return (err as { errorCode?: string }).errorCode === "P1003";
  } finally {
    await client.$disconnect();
  }
}
