/**
 * Lumio API — Storage Service
 *
 * Wrapper um den S3-Client und die Generierung der Storage-Keys.
 *
 * Key-Layout (deterministisch, damit man Tenants/Galerien gezielt löschen kann):
 *   t/<tenant-uuid>/g/<gallery-uuid>/orig/<file-uuid>/<original-filename>
 *   t/<tenant-uuid>/g/<gallery-uuid>/r/<file-uuid>/<kind>.<ext>
 *   t/<tenant-uuid>/downloads/<gallery-uuid>/<label>_<ts>_<zip-uuid>_<run>.zip
 *   incoming/<key of the original>   uploads before they are checked
 *
 * Originalnamen werden im Key beibehalten (URL-encoded), damit Download-Header
 * sauber funktioniert und der S3-Browser intuitiv ist.
 */
import {
  S3Client,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
  ListMultipartUploadsCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getRequestHostname } from "../lib/request-context.js";
import {
  PutObjectCommand,
  GetObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  CopyObjectCommand,
  type CompletedPart,
} from "@aws-sdk/client-s3";

import { config } from "../config.js";
import { logger } from "../logger.js";
import { storageResponseHeaders } from "./served-content-type.js";

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------
// Wir halten ZWEI S3-Clients:
//
//   - _client (intern): Endpoint ist die container-interne Adresse, z.B.
//     http://minio:9000. Wird für Server-zu-Server-Calls verwendet (delete,
//     head, multipart-complete usw.). Niemals Browser-sichtbar.
//
//   - _publicClient (presign): Endpoint ist der public Endpoint, den der
//     Browser erreicht — typischerweise gleich dem PUBLIC_URL mit einem
//     /s3-Prefix, das Caddy zu minio:9000 weiterreicht. Wird ausschließlich
//     zur Erzeugung von presigned URLs verwendet, die anschließend an den
//     Browser ausgeliefert werden.
//
// Wenn S3_PUBLIC_URL nicht gesetzt ist, fällt der Public-Client auf den
// internen Endpoint zurück. Das ist nur für reine Server-Side-Setups (kein
// Browser-Upload) oder echtes externes S3 ohne Reverse-Proxy korrekt.
let _client: S3Client | null = null;
let _publicClient: S3Client | null = null;
const _hostClients = new Map<string, S3Client>();

function makeClient(endpoint: string): S3Client {
  return new S3Client({
    endpoint,
    region: config.S3_REGION,
    forcePathStyle: config.S3_FORCE_PATH_STYLE,
    // AWS SDK v3 (>= 3.729) berechnet bei PutObject standardmäßig eine
    // CRC32-Checksum und nimmt die zugehörigen Header in die Signatur
    // einer presigned URL auf. Browser-Uploads (fetch PUT) senden diese
    // Header nicht mit → Signatur-Mismatch, im Browser als "Load failed"
    // / "Failed to fetch" sichtbar. Bei S3-kompatiblen Stores wie Hetzner
    // Object Storage daher nur dann berechnen, wenn es wirklich nötig ist.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: config.S3_ACCESS_KEY,
      secretAccessKey: config.S3_SECRET_KEY,
    },
  });
}

export function getS3Client(): S3Client {
  if (_client) return _client;
  _client = makeClient(config.S3_ENDPOINT);
  logger.info(
    {
      endpoint: config.S3_ENDPOINT,
      bucket: config.S3_BUCKET,
      pathStyle: config.S3_FORCE_PATH_STYLE,
    },
    "s3 client initialized (internal)"
  );
  return _client;
}

/** Ist der konfigurierte S3_ENDPOINT nur intern erreichbar (Docker-
 *  Servicename wie "minio", localhost, private IP)? Nur dann brauchen
 *  presigned URLs den Request-Host-Fallback. Öffentliche Endpoints
 *  (z.B. Hetzner Object Storage) sind vom Browser direkt erreichbar
 *  und werden unverändert verwendet — sonst würden wir funktionierende
 *  Produktions-Setups ohne S3_PUBLIC_URL auf <host>:9000 umbiegen. */
function isInternalEndpoint(endpoint: string): boolean {
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    return true; // im Zweifel wie bisher den Fallback nutzen
  }
  if (host === "localhost" || host === "::1") return true;
  // Docker-Servicenamen haben keinen Punkt (minio, lumio_minio, …)
  if (!host.includes(".")) return true;
  // Private IPv4-Ranges (RFC 1918) + Loopback
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return true;
    }
  }
  return false;
}

function getPublicS3Client(): S3Client {
  // 1. Explizit konfiguriert → fester Client (Produktions-Setups mit
  //    eigener S3-Domain, z.B. s3.lumio-cloud.de). Unverändertes Verhalten.
  if (config.S3_PUBLIC_URL) {
    if (!_publicClient) {
      _publicClient = makeClient(config.S3_PUBLIC_URL);
      logger.info(
        { endpoint: config.S3_PUBLIC_URL },
        "s3 client initialized (public/presign)"
      );
    }
    return _publicClient;
  }
  // 2. S3_ENDPOINT ist selbst öffentlich erreichbar (externes S3 wie
  //    Hetzner Object Storage): direkt darauf signieren — Verhalten
  //    wie vor v0.51.0. Der Request-Host-Fallback ist hier falsch.
  if (!isInternalEndpoint(config.S3_ENDPOINT)) {
    return getS3Client();
  }
  // 3. Interner Endpoint (MinIO im Compose) ohne S3_PUBLIC_URL: den Host
  //    nehmen, über den der Browser die API gerade erreicht (localhost,
  //    Server-IP oder Domain), plus den nach außen gemappten MinIO-Port.
  //    Damit funktionieren Uploads und Bild-Anzeige im Quick Start ohne
  //    jede Konfiguration. http hart, weil MinIO auf dem Direktport kein
  //    TLS spricht — Setups hinter HTTPS setzen S3_PUBLIC_URL
  //    (siehe docs/SELFHOSTING.md).
  const hostname = getRequestHostname();
  if (hostname) {
    const endpoint = `http://${hostname}:${config.MINIO_API_PORT}`;
    let client = _hostClients.get(endpoint);
    if (!client) {
      // Cache begrenzen — Host-Header sind Nutzereingaben; ein Angreifer
      // soll uns nicht beliebig viele Client-Instanzen anlegen können.
      if (_hostClients.size >= 50) _hostClients.clear();
      client = makeClient(endpoint);
      _hostClients.set(endpoint, client);
      logger.info({ endpoint }, "s3 client initialized (public/presign, per-host)");
    }
    return client;
  }
  // 3. Kein Request-Kontext (z.B. Aufruf aus einem Sweeper/Job): wie
  //    bisher auf den internen Endpoint zurückfallen.
  return getS3Client();
}

export function getBucket(): string {
  return config.S3_BUCKET;
}

// ---------------------------------------------------------------------------
// Key-Generation
// ---------------------------------------------------------------------------
// Sanitize: bewahrt Buchstaben/Ziffern/_-., ersetzt alles andere durch -.
// Leading/trailing dots go too, so a name like ".." or "/.." cannot become
// a "."/".." key segment (the worker's recovery ZIP uses the last key
// segment as entry name).
function sanitizeFilename(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[^\w.\-]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 200) // S3-Keys sind großzügig, aber wir bleiben moderat
    .replace(/^[-.]+|[-.]+$/g, "");
}

export function originalKey(opts: {
  tenantId: string;
  galleryId: string;
  fileId: string;
  filename: string;
}): string {
  const safe = sanitizeFilename(opts.filename) || "file";
  return `t/${opts.tenantId}/g/${opts.galleryId}/orig/${opts.fileId}/${safe}`;
}

// A presigned PUT works until it expires, also after the upload was completed
// and checked, so it never names the key an original is served from. The
// client writes to an incoming key, and completion copies the checked object
// to the final one (services/upload-finalize.ts).
// The prefix is at the top level so that leftovers of all studios can be
// found with one listing.
export const INCOMING_PREFIX = "incoming/";

/** The key a client uploads to for an original stored under `finalKey`. */
export function incomingKey(finalKey: string): string {
  return `${INCOMING_PREFIX}${finalKey}`;
}

/** Where a client uploads an original that is stored under `finalKey`. A
 *  multipart upload can go there directly: once it is completed, its upload
 *  id is gone and the store refuses further parts (NoSuchUpload). */
export function uploadKey(finalKey: string, sizeBytes: number): string {
  return sizeBytes <= MULTIPART_THRESHOLD ? incomingKey(finalKey) : finalKey;
}

export function isIncomingKey(key: string): boolean {
  return key.startsWith(INCOMING_PREFIX);
}

/** The key the original belonging to an incoming key is stored under. */
export function finalKeyOf(key: string): string {
  if (!isIncomingKey(key)) throw new Error("not an incoming key");
  return key.slice(INCOMING_PREFIX.length);
}

/** Every key the original of a row that had `storageKey` can be under. When
 *  a row goes that was read with an incoming key, the original may have been
 *  moved to its final key since (services/upload-finalize.ts). */
export function originalKeysOf(storageKey: string): string[] {
  return isIncomingKey(storageKey) ? [storageKey, finalKeyOf(storageKey)] : [storageKey];
}

export function renditionKey(opts: {
  tenantId: string;
  galleryId: string;
  fileId: string;
  kind: string; // thumb | preview | web | watermarked | poster | hls | sprite
  extension: string; // webp | jpg | mp4 | m3u8 | ...
  // Seiten-Index fuer mehrseitige Dokumente (PDF). 0/undefined = keine
  // Seite (unveraenderter Key, rueckwaertskompatibel zu Bestands-Renditions).
  page?: number;
}): string {
  const pageSuffix = opts.page && opts.page > 0 ? `_p${opts.page}` : "";
  return `t/${opts.tenantId}/g/${opts.galleryId}/r/${opts.fileId}/${opts.kind}${pageSuffix}.${opts.extension}`;
}

export function downloadKey(opts: {
  tenantId: string;
  galleryId: string;
  label: string;
}): string {
  const safe = sanitizeFilename(opts.label) || "download";
  return `t/${opts.tenantId}/downloads/${opts.galleryId}/${safe}_${Date.now()}.zip`;
}

// ---------------------------------------------------------------------------
// Presigned URLs
// ---------------------------------------------------------------------------
export const PRESIGN_PUT_TTL = 3600; // 1h für Uploads
const PRESIGN_GET_TTL = 3600; // 1h für Downloads

export async function presignPut(opts: {
  key: string;
  contentType: string;
  contentLength?: number;
  ttlSeconds?: number;
}): Promise<string> {
  const cmd = new PutObjectCommand({
    Bucket: getBucket(),
    Key: opts.key,
    ContentType: opts.contentType,
    ContentLength: opts.contentLength,
  });
  return getSignedUrl(getPublicS3Client(), cmd, {
    expiresIn: opts.ttlSeconds ?? PRESIGN_PUT_TTL,
  });
}

/**
 * Presigned GET. The stored Content-Type is never served: the uploader
 * chose it (a presigned PUT does not sign content-type). The URL always
 * pins a response type derived from the key's extension, and anything that
 * is not inert media is an attachment; see storageResponseHeaders() in
 * served-content-type.ts. A caller's attachment disposition is kept; an
 * inline one only for inert media.
 */
export async function presignGet(opts: {
  key: string;
  ttlSeconds?: number;
  responseContentDisposition?: string;
}): Promise<string> {
  const headers = storageResponseHeaders(opts.key, opts.responseContentDisposition);
  const cmd = new GetObjectCommand({
    Bucket: getBucket(),
    Key: opts.key,
    ResponseContentDisposition: headers.contentDisposition,
    ResponseContentType: headers.contentType,
  });
  return getSignedUrl(getPublicS3Client(), cmd, {
    expiresIn: opts.ttlSeconds ?? PRESIGN_GET_TTL,
  });
}

// ---------------------------------------------------------------------------
// Object-Stream (server-seitiger Read, KEIN presign)
// ---------------------------------------------------------------------------
// Liest ein Objekt über den INTERNEN Client und gibt den Node-Stream zurück,
// damit die API die Bytes selbst an den Browser durchreichen kann. Gebraucht
// für den Customer-"Blob"-Endpoint: der Web-Share-Flow auf iOS braucht die
// Datei-Bytes per fetch(), und cross-origin-fetch auf eine presigned
// Object-Storage-URL scheitert mangels CORS-Header am Bucket. Indem die API
// (die bereits CORS für die Frontend-Origin macht) die Bytes streamt, ist der
// fetch same-origin-konform.
//
// Bewusst NUR für Einzeldateien gedacht (Share eines Bilds), nicht für ZIPs —
// die laufen weiterhin über presigned Redirects, damit die API-Bandbreite
// nicht belastet wird.
export async function getObjectStream(key: string): Promise<{
  body: NodeJS.ReadableStream;
  contentLength?: number;
  contentType?: string;
}> {
  const res = await getS3Client().send(
    new GetObjectCommand({ Bucket: getBucket(), Key: key })
  );
  if (!res.Body) {
    throw new Error(`getObjectStream: empty body for key ${key}`);
  }
  return {
    body: res.Body as unknown as NodeJS.ReadableStream,
    contentLength: res.ContentLength,
    contentType: res.ContentType,
  };
}

// ---------------------------------------------------------------------------
// Multipart Upload (für große Files > 100 MB)
// ---------------------------------------------------------------------------
// Wir verwenden Multipart, sobald sizeBytes > 100 MB.
// Standard-Chunk-Größe: 8 MB (per .env konfigurierbar).
export const MULTIPART_THRESHOLD = 100 * 1024 * 1024;

export function chunkSizeBytes(): number {
  return Number(process.env.UPLOAD_CHUNK_SIZE_MIB ?? 8) * 1024 * 1024;
}

export function numberOfParts(sizeBytes: number): number {
  return Math.max(1, Math.ceil(sizeBytes / chunkSizeBytes()));
}

export async function createMultipartUpload(opts: {
  key: string;
  contentType: string;
}): Promise<{ uploadId: string }> {
  const res = await getS3Client().send(
    new CreateMultipartUploadCommand({
      Bucket: getBucket(),
      Key: opts.key,
      ContentType: opts.contentType,
    })
  );
  if (!res.UploadId) throw new Error("S3 did not return UploadId");
  return { uploadId: res.UploadId };
}

/** The length of the part is signed into its address, so the parts cannot
 *  add up to more than `sizeBytes`. */
export async function presignUploadPart(opts: {
  key: string;
  uploadId: string;
  partNumber: number; // 1-basiert
  /** Size of the whole file. */
  sizeBytes: number;
  ttlSeconds?: number;
}): Promise<string> {
  const cmd = new UploadPartCommand({
    Bucket: getBucket(),
    Key: opts.key,
    UploadId: opts.uploadId,
    PartNumber: opts.partNumber,
    ContentLength: Math.min(
      chunkSizeBytes(),
      opts.sizeBytes - (opts.partNumber - 1) * chunkSizeBytes()
    ),
  });
  return getSignedUrl(getPublicS3Client(), cmd, {
    expiresIn: opts.ttlSeconds ?? PRESIGN_PUT_TTL,
  });
}

export async function completeMultipartUpload(opts: {
  key: string;
  uploadId: string;
  parts: CompletedPart[];
}): Promise<void> {
  await getS3Client().send(
    new CompleteMultipartUploadCommand({
      Bucket: getBucket(),
      Key: opts.key,
      UploadId: opts.uploadId,
      MultipartUpload: {
        Parts: opts.parts.sort(
          (a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0)
        ),
      },
    })
  );
}

export async function abortMultipartUpload(opts: {
  key: string;
  uploadId: string;
}): Promise<void> {
  await getS3Client()
    .send(
      new AbortMultipartUploadCommand({
        Bucket: getBucket(),
        Key: opts.key,
        UploadId: opts.uploadId,
      })
    )
    .catch((err) => {
      logger.warn({ err, key: opts.key }, "failed to abort multipart upload");
    });
}

/** Upload ids of every unfinished multipart upload of exactly `key`.
 *  Read-only; listing errors are thrown (a store may not support or allow
 *  the listing, which the caller has to be able to tell apart). */
export async function listMultipartUploadIds(key: string): Promise<string[]> {
  const client = getS3Client();
  const bucket = getBucket();
  const ids: string[] = [];
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  // Safety limit against an endless listing; a single key has a handful
  // of open uploads at most.
  for (let page = 0; page < 100; page++) {
    const res = await client.send(
      new ListMultipartUploadsCommand({
        Bucket: bucket,
        Prefix: key,
        KeyMarker: keyMarker,
        UploadIdMarker: uploadIdMarker,
      })
    );
    for (const u of res.Uploads ?? []) {
      // The prefix also matches longer keys; only this one counts.
      if (u.Key === key && u.UploadId && !ids.includes(u.UploadId)) ids.push(u.UploadId);
    }
    if (!res.IsTruncated) break;
    // A store that says "truncated" without moving the markers on would
    // hand out the same page forever.
    if (
      (!res.NextKeyMarker && !res.NextUploadIdMarker) ||
      (res.NextKeyMarker === keyMarker && res.NextUploadIdMarker === uploadIdMarker)
    ) {
      break;
    }
    keyMarker = res.NextKeyMarker;
    uploadIdMarker = res.NextUploadIdMarker;
  }
  return ids;
}

/** Aborts every unfinished multipart upload of exactly `key`, so its parts
 *  stop taking up space. The upload id lives only in the client, so the
 *  open uploads are looked up by key. Unlike abortMultipartUpload, errors
 *  are thrown: a caller that cleans up needs to know whether it worked. An
 *  upload that is already gone (NoSuchUpload: completed or aborted in the
 *  meantime) counts as done. Returns the number of uploads aborted. */
export async function abortMultipartUploadsForKey(key: string): Promise<number> {
  const client = getS3Client();
  const bucket = getBucket();
  let aborted = 0;
  for (const uploadId of await listMultipartUploadIds(key)) {
    try {
      await client.send(
        new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId })
      );
    } catch (err) {
      if ((err as { name?: string }).name !== "NoSuchUpload") throw err;
    }
    aborted++;
  }
  return aborted;
}

// ---------------------------------------------------------------------------
// HEAD (what is actually stored under a key)
// ---------------------------------------------------------------------------
export interface StoredObjectInfo {
  sizeBytes: bigint;
  /** Set on versioned buckets; lets a delete remove exactly this version. */
  versionId?: string;
  /** Lets a copy insist on exactly this content, see copyObject(). */
  eTag?: string;
  lastModified?: Date;
}

/** Size and version of a stored object, or null if there is none. Other
 *  S3 errors are thrown. */
export async function headObject(key: string): Promise<StoredObjectInfo | null> {
  try {
    const res = await getS3Client().send(
      new HeadObjectCommand({ Bucket: getBucket(), Key: key })
    );
    return {
      sizeBytes: BigInt(res.ContentLength ?? 0),
      versionId: res.VersionId,
      eTag: res.ETag,
      lastModified: res.LastModified,
    };
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === "NotFound" || e.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Copy (incoming object -> final key)
// ---------------------------------------------------------------------------
/** Copies an object inside the bucket, server side. The request carries the
 *  expected ETag, so what arrives is the content that was checked, or the
 *  copy fails (412). Without an ETag there is nothing to compare, and the
 *  copy is refused. Returns the version of the copy on versioned buckets.
 *  One request, which S3 allows for up to 5 GiB; only single PUTs (up to
 *  MULTIPART_THRESHOLD) are ever copied. */
export async function copyObject(opts: {
  from: string;
  to: string;
  eTag: string | undefined;
}): Promise<{ versionId?: string }> {
  if (!opts.eTag) throw new Error("storage returned no ETag for the checked object");
  const Bucket = getBucket();
  const res = await getS3Client().send(
    new CopyObjectCommand({
      Bucket,
      Key: opts.to,
      CopySource: `${Bucket}/${opts.from.split("/").map(encodeURIComponent).join("/")}`,
      CopySourceIfMatch: opts.eTag,
    })
  );
  return { versionId: res.VersionId };
}

export interface StoredVersion {
  key: string;
  versionId?: string;
  lastModified?: Date;
  /** 0 for a delete marker. */
  sizeBytes: number;
  deleteMarker: boolean;
  /** An older version: something newer is stored under the same key. */
  superseded: boolean;
}

/** Everything stored under a prefix, page by page. Includes older
 *  versions and delete markers where the store lists them; a store that does
 *  not (or a key without the right) gets a plain listing. */
export async function* listStoredVersions(prefix: string): AsyncGenerator<StoredVersion[]> {
  const client = getS3Client();
  const base = { Bucket: getBucket(), Prefix: prefix };
  try {
    let KeyMarker: string | undefined;
    let VersionIdMarker: string | undefined;
    for (;;) {
      const res = await client.send(
        new ListObjectVersionsCommand({ ...base, KeyMarker, VersionIdMarker })
      );
      const versions = (res.Versions ?? []).map((v) => ({ ...v, deleteMarker: false }));
      const markers = (res.DeleteMarkers ?? []).map((m) => ({ ...m, Size: 0, deleteMarker: true }));
      yield [...versions, ...markers].map((v) => ({
        key: v.Key!,
        versionId: v.VersionId,
        lastModified: v.LastModified,
        sizeBytes: v.Size ?? 0,
        deleteMarker: v.deleteMarker,
        superseded: v.IsLatest === false,
      }));
      if (!res.IsTruncated || !res.NextKeyMarker) return;
      KeyMarker = res.NextKeyMarker;
      VersionIdMarker = res.NextVersionIdMarker;
    }
  } catch (err) {
    if (!isUnsupported(err)) throw err;
  }
  let ContinuationToken: string | undefined;
  do {
    const res = await client.send(new ListObjectsV2Command({ ...base, ContinuationToken }));
    yield (res.Contents ?? []).map((o) => ({
      key: o.Key!,
      versionId: undefined,
      lastModified: o.LastModified,
      sizeBytes: o.Size ?? 0,
      deleteMarker: false,
      superseded: false,
    }));
    ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (ContinuationToken);
}

/** Errors that say the store will never answer this kind of listing for us
 *  (not supported, or not allowed for this key), as opposed to a store
 *  that is down right now. */
export function isUnsupported(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    ["NotImplemented", "AccessDenied", "MethodNotAllowed"].includes(e.name ?? "") ||
    [403, 405, 501].includes(e.$metadata?.httpStatusCode ?? 0)
  );
}

// ---------------------------------------------------------------------------
// Delete (für Gallery-/File-Löschung)
// ---------------------------------------------------------------------------
/** With versionId, that exact version is removed for good; without it, a
 *  versioned bucket only hides the object behind a delete marker (which is
 *  what makes deleted galleries recoverable). */
export async function deleteObject(key: string, versionId?: string): Promise<void> {
  await getS3Client().send(
    new DeleteObjectCommand({ Bucket: getBucket(), Key: key, VersionId: versionId })
  );
}

// ---------------------------------------------------------------------------
// Recovery: gelöschte Originale aufspüren (versionierter Bucket)
// ---------------------------------------------------------------------------
/**
 * Findet die Galerie-IDs eines Tenants, unter denen aktuell GELÖSCHTE
 * Originale liegen, die sich aus den noncurrent S3-Versionen noch
 * wiederherstellen lassen. Grundlage: ein Original ist "gelöscht", wenn
 * seine aktuelle Objekt-Version ein Delete-Marker ist (IsLatest). Das
 * Key-Layout ist t/<tenant>/g/<gallery>/orig/<file>/<name>.
 *
 * Setzt Bucket-Versioning voraus. Auf nicht-versionierten Buckets liefert
 * list_object_versions keine DeleteMarkers → leeres Ergebnis.
 */
export async function listDeletedOriginalGalleries(
  tenantId: string
): Promise<string[]> {
  const client = getS3Client();
  const bucket = getBucket();
  const prefix = `t/${tenantId}/g/`;
  const galleries = new Set<string>();

  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  // Sicherheitslimit gegen Endlosschleifen bei riesigen Buckets.
  for (let page = 0; page < 1000; page++) {
    const res = await client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: prefix,
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      })
    );
    for (const dm of res.DeleteMarkers ?? []) {
      if (!dm.IsLatest || !dm.Key) continue;
      // Nur Originale (nicht Renditions/Downloads).
      const m = dm.Key.match(/^t\/[^/]+\/g\/([^/]+)\/orig\//);
      if (m) galleries.add(m[1]);
    }
    if (!res.IsTruncated) break;
    keyMarker = res.NextKeyMarker;
    versionIdMarker = res.NextVersionIdMarker;
  }

  return [...galleries];
}
