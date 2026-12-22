/**
 * Lumio API — ZIP Download Service
 *
 * Verwaltet ZipDownload-Records: stabilen Cache-Hash über die Auswahl
 * erzeugen, Job an den Worker dispatchen, Status zurückgeben.
 */
import { createHash, createHmac } from "node:crypto";
import { isIPv6 } from "node:net";
import type { Prisma, ZipDownload } from "@prisma/client";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { enqueue, Queues } from "./queue.js";
import { effectiveZipPartBytes } from "./zip-part-limit.js";

/** A ZIP can be fetched this long. The worker relies on it to decide when an
 *  object is no longer needed (_ZIP_VALID in tasks/cleanup_storage.py). */
const EXPIRES_IN_DAYS = 7;

/**
 * Customer ZIPs of single files (picked, selection, by tags) that may wait
 * or be built at the same time. Every such selection is a ZIP of its own, so
 * one visitor could otherwise occupy the worker for all studios.
 *
 * Per requester (share link, or client address without one) in one studio.
 * A family shares a link and wedding guests share the Wi-Fi of the venue,
 * so it is not 1 or 2: eight people behind one address can each have a
 * selection prepared at the same moment, and a place is free again as soon
 * as a ZIP is finished.
 */
export const MAX_OPEN_CUSTOMER_ZIPS_PER_REQUESTER = 8;
/**
 * Backstops against many requesters at once. Far enough apart that one
 * requester (even with and without a link: 16) cannot use up a gallery, nor
 * one gallery a studio.
 */
export const MAX_OPEN_CUSTOMER_ZIPS_PER_GALLERY = 30;
export const MAX_OPEN_CUSTOMER_ZIPS_PER_TENANT = 100;

/** A ZIP still pending or building after this long has lost its job (task
 *  limit: 4 h by default). It can be requested again and no longer counts. */
const LOST_BUILD_MS = 24 * 3600 * 1000;

/** Error code of a refused customer ZIP request (apiError.tooManyZipRequests),
 *  for the cap above and for the rate limit in routes/zip.ts. */
export class TooManyZipRequestsError extends Error {
  readonly statusCode = 429;
  // The error handler in server.ts sends err.name as the error code.
  override readonly name = "too_many_zip_requests";
  constructor() {
    super("Too many downloads are being prepared right now. Please try again in a few minutes.");
  }
}

/**
 * Berechnet einen stabilen Hash über eine Datei-Auswahl. Wird als
 * Cache-Schlüssel verwendet — gleiche Auswahl = gleicher Hash, also
 * derselbe Eintrag in zip_downloads.
 *
 * Null als Input bedeutet "alle Files der Galerie" → fileIdsHash bleibt NULL,
 * so dass es genau einen "alle Files"-Eintrag pro (galleryId, accessId) gibt.
 */
export function hashFileIds(fileIds: string[] | null): string | null {
  if (!fileIds || fileIds.length === 0) return null;
  const sorted = [...fileIds].sort();
  return createHash("sha256")
    .update(sorted.join(","))
    .digest("hex")
    .slice(0, 32);
}

/** "print" = Druck-Export einer Bestellung (#55): eine Datei pro
 *  Bestellzeile, gerenderter Crop statt Original. Nur ueber die
 *  Studio-Route erreichbar — die Kundenroute mappt hart auf original|web. */
export type DownloadVariant = "original" | "web" | "print";

// "customer" = über einen /g/:slug-Endpoint, dort gelten
// downloadEnabled/downloadOriginalsEnabled. "studio" = über einen
// authentifizierten Studio-Endpoint — internes Artefakt, das die
// Kunden-Route (GET /g/:slug/download/zip/:zipId) nie zurückgeben darf.
// Kein Default: jeder Aufrufer muss das bewusst setzen (siehe #45).
export type ZipDownloadSource = "customer" | "studio";

export interface RequestZipOptions {
  tenantId: string;
  galleryId: string;
  accessId: string | null;
  source: ZipDownloadSource;
  fileIds: string[] | null;
  label: string; // "all" | "selection_<accessId>" | ...
  variant?: DownloadVariant; // default "original"
  /** Pflicht bei variant "print": die Bestellung, deren Zeilen gepackt
   *  werden. fileIds wird dann ignoriert — der Worker liest die Zeilen
   *  selbst, weil dieselbe Datei mehrfach mit verschiedenem Crop
   *  vorkommen kann. */
  printOrderId?: string;
  /** Address of the visitor (req.ip), needed for source "customer". Only a
   *  keyed hash of it is stored. */
  clientIp?: string;
}

/** The network a client address stands for: an IPv6 client usually has a
 *  whole /64 to itself, and an IPv4 address may arrive as ::ffff:a.b.c.d. */
function clientNetwork(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!isIPv6(ip)) return ip;
  const [head, tail] = ip.split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [
    ...left,
    ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"),
    ...right,
  ];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":");
}

/** Who a customer ZIP is counted for: a hash that means nothing without the
 *  server's key and differs between studios. */
function requesterHash(opts: RequestZipOptions): string {
  const who = opts.accessId
    ? `link:${opts.accessId}`
    : `ip:${clientNetwork(opts.clientIp ?? "")}`;
  return createHmac("sha256", config.SESSION_SECRET)
    .update(`zip-requester:${opts.tenantId}:${who}`)
    .digest("hex")
    .slice(0, 32);
}

const turns = new Map<string, Promise<unknown>>();

/** Runs `fn` after all earlier calls for the same studio in this process.
 *  The database lock below would do that too, but every request waiting for
 *  it holds a connection, and a burst would take them all. */
async function inTurn<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  const run = (turns.get(tenantId) ?? Promise.resolve()).catch(() => {}).then(fn);
  turns.set(tenantId, run);
  try {
    return await run;
  } finally {
    if (turns.get(tenantId) === run) turns.delete(tenantId);
  }
}

/** Finished, or still on its way: no new build needed. */
function isUsable(zip: ZipDownload): boolean {
  const now = Date.now();
  if (zip.expiresAt.getTime() <= now) return false;
  if (zip.status === "ready") return zip.storageKey !== null || zip.partCount >= 2;
  return (
    (zip.status === "pending" || zip.status === "building") &&
    zip.updatedAt.getTime() > now - LOST_BUILD_MS
  );
}

/**
 * Findet oder erzeugt einen ZipDownload-Eintrag.
 * - Wenn `ready` und nicht abgelaufen: bestehenden zurückgeben.
 * - Wenn `building` oder `pending`: bestehenden zurückgeben (Caller pollt).
 * - Wenn `failed` oder abgelaufen oder nicht existent: neu anstoßen.
 *
 * Runs under an advisory lock per studio: identical parallel requests get
 * the same row, and the caps for customer ZIPs hold. Throws
 * TooManyZipRequestsError when a cap is reached. A place is taken by the row
 * itself while it is pending or building, so it is free again in every end
 * state and there is no counter that could leak.
 *
 * Never refused: a ZIP that exists or is on its way, and the ZIP of the
 * whole gallery, of which there is only one per variant for all visitors.
 *
 * Variant ("original" vs "web") ist Teil des Cache-Schlüssels — eine ZIP
 * mit Originalen ist eine andere Antwort als eine mit Web-Renditions
 * derselben Auswahl. Default "original" für Rückwärtskompatibilität mit
 * Aufrufern, die das Feld nicht setzen.
 */
export async function requestZipDownload(opts: RequestZipOptions) {
  const variant: DownloadVariant = opts.variant ?? "original";
  // Cache-Schluessel: bei "print" bestimmt die BESTELLUNG den Inhalt, nicht
  // die Dateiliste — zwei Bestellungen derselben Fotos mit anderem Crop
  // sind verschiedene ZIPs. Also die orderId hashen statt der fileIds.
  const fileIdsHash =
    variant === "print" && opts.printOrderId
      ? createHash("sha256").update(`print:${opts.printOrderId}`).digest("hex").slice(0, 32)
      : hashFileIds(opts.fileIds);
  const fileCount = opts.fileIds?.length ?? 0; // 0 = "alle" (wird in Worker resolved)

  // Bestehenden Eintrag suchen — wir nutzen findFirst, weil
  // compound-unique mit NULL-Spalten in Prisma's findUnique nicht direkt
  // erlaubt ist. In Postgres ist (NULL, NULL) NICHT gleich (NULL, NULL),
  // also kann der DB-Constraint ohnehin mehrere "all"-Einträge zulassen —
  // wir suchen den neuesten.
  const findExisting = (client: Prisma.TransactionClient) =>
    client.zipDownload.findFirst({
      where: {
        galleryId: opts.galleryId,
        accessId: opts.accessId,
        source: opts.source,
        fileIdsHash,
        variant,
      },
      orderBy: { createdAt: "desc" },
    });

  // The usual case, many guests asking for the same ZIP, needs no lock.
  const known = await findExisting(prisma);
  if (known && isUsable(known)) return known;

  // Not for the whole gallery (fileIdsHash null), which takes no place either.
  const requester =
    opts.source === "customer" && fileIdsHash !== null ? requesterHash(opts) : null;
  const capReached = async (client: Prisma.TransactionClient) => {
    if (!requester) return false;
    // One query instead of three counts: the caps keep the number of these
    // rows small.
    const open = await client.zipDownload.findMany({
      where: {
        source: "customer",
        fileIdsHash: { not: null },
        status: { in: ["pending", "building"] },
        updatedAt: { gt: new Date(Date.now() - LOST_BUILD_MS) },
        gallery: { tenantId: opts.tenantId },
      },
      select: { galleryId: true, requesterHash: true },
    });
    return (
      open.length >= MAX_OPEN_CUSTOMER_ZIPS_PER_TENANT ||
      open.filter((z) => z.galleryId === opts.galleryId).length >=
        MAX_OPEN_CUSTOMER_ZIPS_PER_GALLERY ||
      open.filter((z) => z.requesterHash === requester).length >=
        MAX_OPEN_CUSTOMER_ZIPS_PER_REQUESTER
    );
  };

  // Effektive Teil-ZIP-Obergrenze aus dem Tenant-Setting (Fallback: ENV).
  // Read before the row is written: between that and the job nothing may
  // fail, or the row would wait for a job that does not exist.
  const tenant = await prisma.tenant.findUnique({
    where: { id: opts.tenantId },
    select: { zipPartMaxMib: true },
  });
  const partMaxBytes = effectiveZipPartBytes(tenant?.zipPartMaxMib ?? null);

  const { record, isNew } = await inTurn(opts.tenantId, async () => {
    // Over the cap: refused without a transaction. The count that is
    // binding, also for other API processes, follows under the lock.
    if (await capReached(prisma)) {
      // An identical request may have taken the last place just now.
      const joined = await findExisting(prisma);
      if (joined && isUsable(joined)) return { record: joined, isNew: false };
      throw new TooManyZipRequestsError();
    }

    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`zip:${opts.tenantId}`}))`;

      const existing = await findExisting(tx);
      if (existing && isUsable(existing)) return { record: existing, isNew: false };

      if (await capReached(tx)) throw new TooManyZipRequestsError();

      // Neu anstoßen — bestehenden Eintrag updaten oder neu anlegen
      const expiresAt = new Date(Date.now() + EXPIRES_IN_DAYS * 24 * 3600 * 1000);
      const record = existing
        ? await tx.zipDownload.update({
            where: { id: existing.id },
            data: {
              status: "pending",
              storageKey: null,
              sizeBytes: null,
              partCount: 0,
              errorMessage: null,
              fileCount,
              requesterHash: requester,
              expiresAt,
            },
          })
        : await tx.zipDownload.create({
            data: {
              galleryId: opts.galleryId,
              accessId: opts.accessId,
              source: opts.source,
              fileIdsHash,
              requesterHash: requester,
              fileCount,
              variant,
              status: "pending",
              expiresAt,
            },
          });
      return { record, isNew: true };
    }, { maxWait: 10_000, timeout: 15_000 }); // the defaults are short for a busy server
  });
  if (!isNew) return record;

  try {
    await enqueue(Queues.ZIP_BUILD, {
      type: "build_zip",
      tenantId: opts.tenantId,
      galleryId: opts.galleryId,
      fileIds: opts.fileIds,
      label: opts.label,
      accessId: opts.accessId ?? undefined,
      zipDownloadId: record.id,
      variant,
      partMaxBytes,
      printOrderId: variant === "print" ? opts.printOrderId : undefined,
    });
  } catch (err) {
    // Without a job nobody would ever build it, and the row would block the
    // next request and count towards the cap.
    await prisma.zipDownload.updateMany({
      where: { id: record.id, status: "pending" },
      data: { status: "failed" },
    });
    throw err;
  }

  return record;
}
