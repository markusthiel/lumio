"""
Lumio Worker — build_zip

Erzeugt ein ZIP-Archiv der Originaldateien einer Galerie (oder eines
Subset).

WICHTIG zum Buffering: ein früher Versuch wollte echtes Streaming:
ZipFile auf einen BytesIO schreiben, parallel Buffer-Teile als S3-
Multipart-Parts hochladen, Buffer leeren. Das funktioniert NICHT —
ZipFile schreibt am Ende das Central Directory mit Offsets in die
zuvor geschriebenen Local File Headers; ein truncate() unter dem
Writer macht alle Offsets falsch. Resultat: lesbare Namensliste,
aber 'Bad magic number for file header' beim Entpacken.

Aktueller Ansatz: ZIP wird vollständig in einer Tempdatei auf der
Worker-Disk gebaut, dann via Multipart in 8-MiB-Chunks zu S3
gepusht. Speicherbedarf ist O(part_size). Disk-Bedarf ist O(zip_size)
— für Galerien bis ~hunderte GB völlig ok, der Worker-Container hat
genug Platz. Bei TB-Galerien müsste man auf stream-zip (oder eine
selbstgebaute store-only-Implementation, die Local File Headers
direkt schreibt und Central Directory am Ende komponiert) umsteigen.

Bei Bildern lohnt sich keine Kompression (JPEGs/RAWs sind bereits
kompakt), wir verwenden ZIP_STORED.

Aufgerufen über den Job-Stream lumio:jobs:zip_build:
  {
    "type": "build_zip",
    "tenantId": "...",
    "galleryId": "...",
    "fileIds": null | ["..."],
    "label": "all" | "selection_<accessId>",
    "zipDownloadId": "..."
  }
"""
from __future__ import annotations

import os
import re
import tempfile
import uuid
import zipfile
from datetime import UTC, datetime

import psycopg
import structlog
from botocore.exceptions import ClientError

import error_codes
from app import app
from db import get_conn
from storage import delete_object, get_bucket, get_s3_client
from ziputil import prepare_entry, safe_entry_name

log = structlog.get_logger(__name__)


# Chunk-Größe fürs Multipart-Upload zum S3. 8 MiB ist S3-Minimum für alle
# außer dem letzten Part.
UPLOAD_PART_BYTES = 8 * 1024 * 1024


# ENV-Fallback für die Teil-ZIP-Obergrenze, falls die API im Job keinen
# Cap mitgibt (Alt-Job / Mixed-Deploy). Regulär kommt der Wert aus dem
# Tenant-Setting bzw. dem globalen Default und wird von der API resolved.
# Bevorzugt ZIP_PART_MAX_MIB, dann das alte ZIP_PART_MAX_BYTES; Default 8 GiB.
def _part_max_bytes() -> int:
    mib = os.environ.get("ZIP_PART_MAX_MIB", "").strip()
    if mib:
        try:
            v = int(mib)
            if v > 0:
                return v * 1024 * 1024
        except ValueError:
            pass
    raw = os.environ.get("ZIP_PART_MAX_BYTES", "").strip()
    if raw:
        try:
            v = int(raw)
            if v > 0:
                return v
        except ValueError:
            pass
    return 8 * 1024 * 1024 * 1024


@app.task(
    name="tasks.build_zip.build",
    bind=True,
    max_retries=1,
    default_retry_delay=120,
)
def build_zip(
    self,
    zip_download_id: str,
    tenant_id: str,
    gallery_id: str,
    file_ids: list[str] | None,
    label: str,
    variant: str = "original",
    part_max_bytes: int | None = None,
    print_order_id: str | None = None,
) -> dict:
    log.info("build_zip.start",
             zip_id=zip_download_id, gallery=gallery_id,
             file_count=len(file_ids) if file_ids else "all",
             variant=variant)

    try:
        token = _claim(zip_download_id, self.request.id)
    except Exception as err:
        # Nobody else would ever build this row, so the job must not be lost.
        retries = self.request.retries
        log.warning("build_zip.claim_failed", zip_id=zip_download_id,
                    retries=retries, err=str(err))
        if (retries >= len(CLAIM_RETRY_DELAYS_S)
                and not isinstance(err, psycopg.OperationalError)
                and _give_up(zip_download_id)):
            raise
        raise self.retry(
            exc=err, max_retries=CLAIM_MAX_RETRIES,
            countdown=CLAIM_RETRY_DELAYS_S[min(retries, len(CLAIM_RETRY_DELAYS_S) - 1)],
        ) from err
    if token is None:
        # Invalidated, already built or being built by another job. A row
        # that still needs a build is 'pending' and has its own job.
        log.info("build_zip.not_needed", zip_id=zip_download_id)
        return {"zip_id": zip_download_id, "status": "skipped"}

    try:
        result = _build(
            zip_download_id=zip_download_id,
            token=token,
            tenant_id=tenant_id,
            gallery_id=gallery_id,
            file_ids=file_ids,
            label=label,
            variant=variant,
            part_max_bytes=part_max_bytes,
            print_order_id=print_order_id,
        )
        if result is None:
            log.info("build_zip.superseded", zip_id=zip_download_id)
            return {"zip_id": zip_download_id, "status": "superseded"}
        return {"zip_id": zip_download_id, "status": "ready", **result}
    except Exception as err:
        # Details ins Log, Code in die DB: errorMessage wird bis zum
        # Galerie-Besucher durchgereicht. Siehe error_codes.py.
        log.exception("build_zip.failed", zip_id=zip_download_id)
        try:
            owned = _set_failed(
                zip_download_id, token,
                error_codes.classify(err, error_codes.ZIP_BUILD_FAILED),
            )
        except Exception as db_err:
            # The row still says 'building'. The retry takes it again.
            log.warning("build_zip.set_failed_failed", zip_id=zip_download_id,
                        err=str(db_err))
            raise self.retry(exc=err, max_retries=len(CLAIM_RETRY_DELAYS_S)) from db_err
        if not owned:
            # The row no longer belongs to this build: nothing to retry.
            return {"zip_id": zip_download_id, "status": "superseded"}
        raise self.retry(exc=err)


# ---------------------------------------------------------------------------
# Kernlogik
# ---------------------------------------------------------------------------
def _build(*, zip_download_id: str, token: str, tenant_id: str, gallery_id: str,
           file_ids: list[str] | None, label: str,
           variant: str = "original",
           part_max_bytes: int | None = None,
           print_order_id: str | None = None) -> dict | None:
    """Builds and publishes the ZIP. Returns None when the row was
    invalidated or requested again in the meantime; the objects of such a
    build, and of one that fails halfway, are deleted."""
    s3 = get_s3_client()
    bucket = get_bucket()

    # Files aus der DB ziehen — original_filename + storage_key + size_bytes.
    files = _fetch_files(gallery_id, file_ids, variant, print_order_id)
    if not files:
        raise ValueError("no files to zip")

    key_base = _object_key_base(tenant_id, gallery_id, label, zip_download_id)
    # Cap kommt normalerweise aus dem Tenant-Setting (von der API im Job
    # mitgegeben). Fehlt er (Alt-Job / Mixed-Deploy), ENV-Fallback.
    cap = part_max_bytes if (part_max_bytes and part_max_bytes > 0) else _part_max_bytes()
    section_map = _fetch_section_map(gallery_id)
    plan = _plan_parts(files, section_map, cap)

    if len(plan) <= 1:
        # Einzel-ZIP — exakt das bisherige Verhalten (rückwärtskompatibel):
        # ein Objekt, in zip_downloads.storageKey, partCount bleibt 0.
        out_key = f"{key_base}.zip"
        _pack_and_upload(s3, bucket, files, out_key)
        if not _set_ready(zip_download_id, token, out_key):
            delete_object(out_key)
            return None
        log.info("build_zip.single_ready", zip_id=zip_download_id, key=out_key)
        return {"key": out_key, "parts": 1}

    # Mehrteilig: pro Teil ein ZIP + eine zip_download_parts-Zeile.
    log.info("build_zip.multipart_plan",
             zip_id=zip_download_id, parts=len(plan), cap=cap)
    parts_meta: list[dict] = []
    for i, part in enumerate(plan, start=1):
        slug = _slugify(part["label"]) if part.get("label") else f"teil-{i}"
        slug = slug.encode()[:96].decode(errors="ignore")
        out_key = f"{key_base}_p{i}_{slug}.zip"
        try:
            zip_size, packed = _pack_and_upload(s3, bucket, part["files"], out_key)
        except BaseException:
            for done in parts_meta:
                delete_object(done["storage_key"])
            raise
        parts_meta.append({
            "index": i,
            "label": part.get("label"),
            "storage_key": out_key,
            "size_bytes": zip_size,
            "file_count": packed,
        })
    if not _set_ready_multipart(zip_download_id, token, parts_meta):
        for done in parts_meta:
            delete_object(done["storage_key"])
        return None
    log.info("build_zip.multipart_ready",
             zip_id=zip_download_id, parts=len(parts_meta))
    return {"parts": len(parts_meta)}


def _object_key_base(tenant_id: str, gallery_id: str, label: str,
                     zip_download_id: str) -> str:
    """Object name of one build, without part suffix and extension.

    Labels are shared by many ZIPs of a gallery ("picked", "studio_all" for
    both variants), so the row id makes the name unique per ZIP. The random
    part makes it unique per run: a run that lost its row deletes its own
    objects and must never hit those of the run that replaced it.

    Label (and part slug) are cut so that the last path segment stays below
    255 bytes; MinIO stores it as a file name.
    """
    ts = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    return (
        f"t/{tenant_id}/downloads/{gallery_id}/"
        f"{label[:64]}_{ts}_{zip_download_id}_{uuid.uuid4().hex[:8]}"
    )


def _plan_parts(files: list[dict], section_map: dict, cap: int) -> list[dict]:
    """Teilt die Dateiliste in Teile <= cap (Summe size_bytes) auf.

    Sortiert nach (Sektion-sortIndex, Sektionsname, Dateiname), packt dann
    greedy. Ein Teil, der genau EINER Sektion entspricht, bekommt deren Titel
    als Label; erstreckt sich eine Sektion über mehrere Teile, wird "Titel (k)"
    angehängt. Gemischte Teile / Dateien ohne Sektion → label = None
    (Frontend zeigt dann "Teil i/N"). Ergibt genau 1 Teil, wenn alles unter
    den Cap passt.
    """
    INF = float("inf")

    def sort_key(f):
        sm = section_map.get(str(f["id"]))
        return (sm[0] if sm else INF, sm[1] if sm else "",
                f.get("original_filename") or "")

    ordered = sorted(files, key=sort_key)

    parts: list[dict] = []
    cur: dict | None = None
    for f in ordered:
        sz = int(f.get("size_bytes") or 0)
        if cur is not None and cur["bytes"] > 0 and cur["bytes"] + sz > cap:
            parts.append(cur)
            cur = None
        if cur is None:
            cur = {"files": [], "bytes": 0, "sections": set()}
        cur["files"].append(f)
        cur["bytes"] += sz
        sm = section_map.get(str(f["id"]))
        cur["sections"].add(sm[1] if sm else None)
    if cur is not None:
        parts.append(cur)

    if len(parts) <= 1:
        return parts

    # Labels bestimmen
    from collections import Counter
    for p in parts:
        titles = {t for t in p["sections"] if t}
        p["_single"] = (
            next(iter(titles))
            if (len(titles) == 1 and None not in p["sections"])
            else None
        )
    counts = Counter(p["_single"] for p in parts if p["_single"])
    seen: dict[str, int] = {}
    for p in parts:
        t = p["_single"]
        if t and counts[t] == 1:
            p["label"] = t
        elif t:
            seen[t] = seen.get(t, 0) + 1
            p["label"] = f"{t} ({seen[t]})"
        else:
            p["label"] = None
    return parts


def _slugify(s: str) -> str:
    s = re.sub(r"[^\w.-]+", "-", s, flags=re.UNICODE).strip("-.")
    return s[:60] or "teil"


def _pack_and_upload(s3, bucket: str, files: list[dict],
                     out_key: str) -> tuple[int, int]:
    """Packt `files` in ein ZIP auf Disk und lädt es nach out_key.

    Rückgabe: (zip_size_bytes, packed_count). Fehlende S3-Objekte werden
    übersprungen (nicht fatal), packed_count zählt die tatsächlich
    eingepackten Dateien.
    """
    tmp = tempfile.NamedTemporaryFile(  # noqa: SIM115 - handle outlives this scope (delete=False, closed in finally)
        prefix="lumio-zip-", suffix=".zip", delete=False
    )
    tmp_path = tmp.name
    try:
        with zipfile.ZipFile(
            tmp, mode="w",
            compression=zipfile.ZIP_STORED,
            allowZip64=True,
        ) as zf:
            seen_names: set[str] = set()
            skipped: list[dict] = []
            for f in files:
                arcname = _dedupe_name(
                    safe_entry_name(f["original_filename"]), seen_names
                )
                zinfo = zipfile.ZipInfo(filename=arcname)
                zinfo.compress_type = zipfile.ZIP_STORED
                zinfo.date_time = datetime.now(UTC).timetuple()[:6]

                try:
                    obj = s3.get_object(Bucket=bucket, Key=f["storage_key"])
                except s3.exceptions.NoSuchKey:
                    skipped.append({
                        "file_id": f.get("id"),
                        "key": f["storage_key"],
                        "filename": f["original_filename"],
                        "error": "NoSuchKey",
                    })
                    log.warning(
                        "build_zip.skip_missing_key",
                        file_id=str(f.get("id")),
                        key=f["storage_key"],
                        filename=f["original_filename"],
                    )
                    continue
                except ClientError as e:
                    err = e.response.get("Error", {})
                    code = err.get("Code", "")
                    status = (
                        e.response.get("ResponseMetadata", {}).get(
                            "HTTPStatusCode"
                        )
                    )
                    is_not_found = (
                        status == 404
                        or code
                        in (
                            "NoSuchKey",
                            "NoSuchBucket",
                            "404",
                            "NotFound",
                        )
                    )
                    if is_not_found:
                        skipped.append({
                            "file_id": f.get("id"),
                            "key": f["storage_key"],
                            "filename": f["original_filename"],
                            "error": code or f"HTTP{status}",
                        })
                        log.warning(
                            "build_zip.skip_s3_not_found",
                            file_id=str(f.get("id")),
                            key=f["storage_key"],
                            filename=f["original_filename"],
                            code=code,
                            status=status,
                        )
                        continue
                    log.error(
                        "build_zip.s3_error_unrecoverable",
                        file_id=str(f.get("id")),
                        key=f["storage_key"],
                        code=code,
                        status=status,
                        message=err.get("Message", ""),
                    )
                    raise

                # Größe VOR dem Schreiben setzen: zipfile entscheidet daran,
                # ob der Eintrag ZIP64-Felder bekommt. Ohne das scheitert
                # jede Einzeldatei über 2 GiB — und zwar erst, nachdem sie
                # komplett durchgelaufen ist. Siehe ziputil.py.
                # ContentLength kommt direkt vom Objekt und ist damit
                # verlässlicher als die DB-Spalte; die bleibt Fallback.
                force64 = prepare_entry(
                    zinfo,
                    obj.get("ContentLength") or f.get("size_bytes"),
                )

                with zf.open(zinfo, "w", force_zip64=force64) as zentry:
                    body = obj["Body"]
                    while True:
                        chunk = body.read(1024 * 1024)
                        if not chunk:
                            break
                        zentry.write(chunk)

            if skipped:
                log.warning(
                    "build_zip.completed_with_skips",
                    count=len(skipped),
                    total=len(files),
                )

        tmp.close()
        zip_size = os.path.getsize(tmp_path)
        packed = len(files) - len(skipped)
        log.info("build_zip.local_complete",
                 path=tmp_path, size=zip_size, packed=packed)

        if zip_size < UPLOAD_PART_BYTES:
            with open(tmp_path, "rb") as fh:
                s3.put_object(
                    Bucket=bucket,
                    Key=out_key,
                    Body=fh,
                    ContentType="application/zip",
                    ContentLength=zip_size,
                )
            log.info("build_zip.uploaded_single", key=out_key, size=zip_size)
        else:
            _multipart_upload_file(s3, bucket, out_key, tmp_path)

        return zip_size, packed

    finally:
        try:
            os.unlink(tmp_path)
        except FileNotFoundError:
            pass


def _multipart_upload_file(s3, bucket: str, out_key: str, src_path: str) -> None:
    """Lädt eine lokale Datei in 8-MiB-Parts via S3-Multipart hoch."""
    create = s3.create_multipart_upload(
        Bucket=bucket, Key=out_key, ContentType="application/zip"
    )
    upload_id = create["UploadId"]
    parts: list[dict] = []
    part_number = 1

    try:
        with open(src_path, "rb") as f:
            while True:
                chunk = f.read(UPLOAD_PART_BYTES)
                if not chunk:
                    break
                resp = s3.upload_part(
                    Bucket=bucket,
                    Key=out_key,
                    UploadId=upload_id,
                    PartNumber=part_number,
                    Body=chunk,
                )
                parts.append({"ETag": resp["ETag"], "PartNumber": part_number})
                log.debug(
                    "build_zip.part_uploaded",
                    part=part_number, size=len(chunk),
                )
                part_number += 1

        if not parts:
            raise RuntimeError("no parts uploaded")

        s3.complete_multipart_upload(
            Bucket=bucket, Key=out_key, UploadId=upload_id,
            MultipartUpload={"Parts": parts},
        )
        log.info("build_zip.multipart_complete",
                 key=out_key, parts=len(parts))

    except Exception:
        try:
            s3.abort_multipart_upload(
                Bucket=bucket, Key=out_key, UploadId=upload_id,
            )
        except Exception:
            pass
        raise


def _dedupe_name(name: str, seen: set[str]) -> str:
    """Verhindert Kollisionen bei identischen Dateinamen."""
    if name not in seen:
        seen.add(name)
        return name
    stem, ext = os.path.splitext(name)
    for i in range(2, 10_000):
        candidate = f"{stem}_{i}{ext}"
        if candidate not in seen:
            seen.add(candidate)
            return candidate
    # Pathologischer Fall — UUID dranhängen
    candidate = f"{stem}_{uuid.uuid4().hex[:8]}{ext}"
    seen.add(candidate)
    return candidate


# ---------------------------------------------------------------------------
# DB-Helfer
# ---------------------------------------------------------------------------
def _fetch_files(gallery_id: str,
                 file_ids: list[str] | None,
                 variant: str = "original",
                 print_order_id: str | None = None) -> list[dict]:
    """Lädt Files aus der DB.

    Bei variant="web" bevorzugen wir je nach file.kind:
      - Videos:    'video_mp4' (standalone MP4, Download-fähig)
      - Bilder:    'web_jpeg' (Kunden-freundliches JPEG), Fallback 'web'
                   (webp) für Altbestand vor der web_jpeg-Pipeline

    Files ohne passende Web-Rendition werden weggefiltert — bei
    Videos kann das passieren wenn der Backfill für video_mp4 noch
    nicht durchgelaufen ist. Wir bauen lieber eine kleinere ZIP
    ohne diese Videos als eine kaputte mit Standbildern statt
    Videos.

    Filenames werden auf "<stem>_web.<ext>" umgebaut, mit ext je
    nach Rendition-Format (mp4, jpg, webp).
    """
    with get_conn() as conn:
        if variant == "print":
            # Druck-Export einer Bestellung (#55): eine Datei PRO
            # BESTELLZEILE, nicht pro File — dieselbe Datei kann in zwei
            # Zeilen mit verschiedenem Crop liegen. Die gerenderte Crop-
            # Datei (printFileKey), wenn vorhanden; sonst das Original,
            # damit eine fehlgeschlagene oder crop-lose Zeile nicht aus
            # dem ZIP faellt. Der Studio-Export darf hier auch versteckte
            # Files enthalten — die Kundin hat sie bestellt.
            if not print_order_id:
                return []
            rows = conn.execute(
                'SELECT i.id AS item_id, i."printFileKey" AS print_key, '
                '  i.quantity, '
                '  f.id, f."originalFilename" AS original_filename, '
                '  f."storageKey" AS orig_key, f."sizeBytes" AS orig_size, '
                '  v.name AS variant_name '
                'FROM print_order_items i '
                'JOIN files f ON f.id = i."fileId" '
                'JOIN print_product_variants v ON v.id = i."printProductVariantId" '
                'WHERE i."printOrderId" = %s '
                'ORDER BY f."sortIndex", f."originalFilename", i.id',
                (print_order_id,),
            ).fetchall()
            files: list[dict] = []
            seen: dict[str, int] = {}
            for r in rows:
                fn = r["original_filename"]
                dot = fn.rfind(".")
                stem = fn[:dot] if dot > 0 else fn
                # Variantenname in den Dateinamen, damit der Fotograf
                # "10x15" von "20x30" derselben Aufnahme unterscheiden
                # kann; Zaehler nur bei echter Namenskollision.
                safe_variant = "".join(ch if ch.isalnum() else "-" for ch in (r["variant_name"] or "")).strip("-")
                base = f"{stem}_print_{safe_variant}" if safe_variant else f"{stem}_print"
                n = seen.get(base, 0) + 1
                seen[base] = n
                suffix = f"-{n}" if n > 1 else ""
                if r["print_key"]:
                    files.append({
                        "id": r["item_id"],
                        "original_filename": f"{base}{suffix}.jpg",
                        "storage_key": r["print_key"],
                        # Groesse unbekannt (nicht in der DB); der Packer
                        # holt sie per HEAD, die Teilung ueberschaetzt
                        # dann nicht — Druck-ZIPs einer Bestellung sind
                        # ohnehin klein.
                        "size_bytes": 0,
                    })
                else:
                    # Nicht gerendert (kein Crop, oder Rendering fehlgeschlagen):
                    # Original mit Hinweis im Namen, dass der Crop fehlt.
                    files.append({
                        "id": r["item_id"],
                        "original_filename": f"{base}{suffix}_UNCROPPED{fn[dot:] if dot > 0 else ''}",
                        "storage_key": r["orig_key"],
                        "size_bytes": r["orig_size"],
                    })
            return files

        if variant == "web":
            # DISTINCT ON pro File-ID, mit ORDER-BY-Präferenz die beim
            # picken die "richtige" Rendition zieht: video_mp4 für
            # Videos, web_jpeg für Bilder (Fallback web/webp).
            if file_ids:
                rows = conn.execute(
                    'SELECT DISTINCT ON (f.id) '
                    '  f.id, f."originalFilename" AS original_filename, '
                    '  f.kind AS file_kind, '
                    '  r."storageKey" AS storage_key, '
                    '  r."sizeBytes" AS size_bytes, '
                    '  r.kind AS rkind, r.format AS rformat '
                    'FROM files f '
                    'JOIN renditions r ON r."fileId" = f.id '
                    'WHERE (f."galleryId" = %s OR EXISTS (SELECT 1 FROM gallery_file_links l WHERE l."fileId" = f.id AND l."galleryId" = %s)) AND f.id = ANY(%s) '
                    '  AND f.status = %s '
                    '  AND f."publicVisibility" = %s '
                    '  AND ( '
                    '    (f.kind = %s AND r.kind = %s) '
                    '    OR (f.kind <> %s AND r.kind IN (%s, %s)) '
                    '  ) '
                    'ORDER BY f.id, '
                    '  CASE r.kind '
                    '    WHEN %s THEN 0 '
                    '    WHEN %s THEN 0 '
                    '    ELSE 1 '
                    '  END, '
                    '  f."sortIndex"',
                    (gallery_id, gallery_id, file_ids, "ready", "visible",
                     "video", "video_mp4",
                     "video", "web_jpeg", "web",
                     "video_mp4", "web_jpeg"),
                ).fetchall()
            else:
                rows = conn.execute(
                    'SELECT DISTINCT ON (f.id) '
                    '  f.id, f."originalFilename" AS original_filename, '
                    '  f.kind AS file_kind, '
                    '  r."storageKey" AS storage_key, '
                    '  r."sizeBytes" AS size_bytes, '
                    '  r.kind AS rkind, r.format AS rformat '
                    'FROM files f '
                    'JOIN renditions r ON r."fileId" = f.id '
                    'WHERE (f."galleryId" = %s OR EXISTS (SELECT 1 FROM gallery_file_links l WHERE l."fileId" = f.id AND l."galleryId" = %s)) AND f.status = %s '
                    '  AND f."publicVisibility" = %s '
                    '  AND ( '
                    '    (f.kind = %s AND r.kind = %s) '
                    '    OR (f.kind <> %s AND r.kind IN (%s, %s)) '
                    '  ) '
                    'ORDER BY f.id, '
                    '  CASE r.kind '
                    '    WHEN %s THEN 0 '
                    '    WHEN %s THEN 0 '
                    '    ELSE 1 '
                    '  END, '
                    '  f."sortIndex"',
                    (gallery_id, gallery_id, "ready", "visible",
                     "video", "video_mp4",
                     "video", "web_jpeg", "web",
                     "video_mp4", "web_jpeg"),
                ).fetchall()

            files = list(rows)
            # Filenames in *_web.<ext> umbauen. Extension je nach
            # tatsächlichem Format: mp4 bei Videos, jpg bei web_jpeg,
            # webp bei legacy web-Renditions.
            for f in files:
                fn = f["original_filename"]
                dot = fn.rfind(".")
                stem = fn[:dot] if dot > 0 else fn
                if f["rkind"] == "video_mp4":
                    ext = "mp4"
                elif f["rformat"] == "jpg":
                    ext = "jpg"
                else:
                    ext = "webp"
                f["original_filename"] = f"{stem}_web.{ext}"
            return files

        # variant="original" — Standard
        if file_ids:
            rows = conn.execute(
                'SELECT id, "originalFilename" AS original_filename, '
                '"storageKey" AS storage_key, "sizeBytes" AS size_bytes '
                'FROM files '
                'WHERE ("galleryId" = %s OR EXISTS (SELECT 1 FROM gallery_file_links l WHERE l."fileId" = files.id AND l."galleryId" = %s)) AND id = ANY(%s) AND status = %s '
                '  AND "publicVisibility" = %s '
                'ORDER BY "sortIndex", "originalFilename"',
                (gallery_id, gallery_id, file_ids, "ready", "visible"),
            ).fetchall()
        else:
            rows = conn.execute(
                'SELECT id, "originalFilename" AS original_filename, '
                '"storageKey" AS storage_key, "sizeBytes" AS size_bytes '
                'FROM files '
                'WHERE ("galleryId" = %s OR EXISTS (SELECT 1 FROM gallery_file_links l WHERE l."fileId" = files.id AND l."galleryId" = %s)) AND status = %s '
                '  AND "publicVisibility" = %s '
                'ORDER BY "sortIndex", "originalFilename"',
                (gallery_id, gallery_id, "ready", "visible"),
            ).fetchall()
    return list(rows)


# Build token: a ZIP row is reused, so "WHERE id" is not enough to write a
# result. The API sets the row to 'expired' when a file is hidden or deleted
# and to 'pending' when it is requested again, possibly while a build is
# still running. Each run therefore claims the row with a token of its own
# ("<celery task id>:<random>") and may only write while the row is still
# 'building' with exactly that token. The token is created here and not sent
# by the API, so jobs queued by an older API version need no special case.
# When the row cannot be taken because of the database: retry for about ten
# minutes, then every five minutes for a day, after which the API treats the
# job as lost anyway. An outage (OperationalError) passes and the ZIP is built
# then. Any other error will not go away by waiting longer: after the first
# ten minutes the ZIP is marked as failed, so that it can be requested again.
CLAIM_RETRY_DELAYS_S = (10, 30, 60, 180, 300)
CLAIM_MAX_RETRIES = 24 * 3600 // CLAIM_RETRY_DELAYS_S[-1]


def _give_up(zip_id: str) -> bool:
    """Frees a row that could not be taken; False if that did not work.
    Without "buildToken": the column is missing if this worker is newer than
    the database."""
    try:
        with get_conn() as conn:
            cur = conn.execute(
                "UPDATE zip_downloads SET status = 'failed', "
                '"errorMessage" = %s, "updatedAt" = NOW() '
                "WHERE id = %s AND status = 'pending'",
                (error_codes.ZIP_BUILD_FAILED, zip_id),
            )
            return cur.rowcount == 1
    except Exception as err:
        log.warning("build_zip.give_up_failed", zip_id=zip_id, err=str(err))
        return False


def _claim(zip_id: str, task_id: str) -> str | None:
    """Takes the row for this run; returns its token, or None if there is
    nothing to build.

    Allowed: a 'pending' row, and a 'building' or 'failed' one of the same
    Celery task (its retry keeps the id, and so does a redelivery after the
    worker was lost) or without a token (started by an older worker
    version). The file list is read after the claim, so it is up to date no
    matter which job got here first.
    """
    token = f"{task_id}:{uuid.uuid4().hex}"
    with get_conn() as conn:
        cur = conn.execute(
            'UPDATE zip_downloads '
            "SET status = 'building', \"buildToken\" = %s, \"updatedAt\" = NOW() "
            "WHERE id = %s AND (status = 'pending' OR ("
            "  status IN ('building', 'failed') AND ("
            '    "buildToken" IS NULL OR starts_with("buildToken", %s))))',
            (token, zip_id, f"{task_id}:"),
        )
        return token if cur.rowcount == 1 else None


# Restricts an UPDATE to the run that still owns the row.
_OWNED = "WHERE id = %s AND \"buildToken\" = %s AND status = 'building'"


def _set_ready(zip_id: str, token: str, storage_key: str) -> bool:
    """False if the row no longer belongs to this run (nothing written)."""
    # Größe holen
    s3 = get_s3_client()
    head = s3.head_object(Bucket=get_bucket(), Key=storage_key)
    size = head.get("ContentLength", 0)
    with get_conn() as conn:
        cur = conn.execute(
            'UPDATE zip_downloads '
            'SET status = %s, "storageKey" = %s, "sizeBytes" = %s, '
            '    "partCount" = 0, "updatedAt" = NOW() '
            + _OWNED,
            ("ready", storage_key, size, zip_id, token),
        )
        if cur.rowcount == 0:
            return False
        # Etwaige Teile aus einem früheren (mehrteiligen) Build entfernen —
        # dieser Build ist einteilig.
        conn.execute(
            'DELETE FROM zip_download_parts WHERE "zipDownloadId" = %s',
            (zip_id,),
        )
    return True


def _fetch_section_map(gallery_id: str) -> dict:
    """file_id -> (section_sortIndex, section_title) für Files mit Sektion.

    Files ohne Sektion tauchen nicht auf (werden beim Split ans Ende
    gruppiert und generisch benannt).
    """
    with get_conn() as conn:
        rows = conn.execute(
            'SELECT f.id AS file_id, gs."sortIndex" AS sort_index, '
            '       gs.title AS title '
            'FROM files f '
            'JOIN gallery_sections gs ON gs.id = f."sectionId" '
            'WHERE f."galleryId" = %s AND f."sectionId" IS NOT NULL',
            (gallery_id,),
        ).fetchall()
    return {str(r["file_id"]): (r["sort_index"], r["title"]) for r in rows}


def _set_ready_multipart(zip_id: str, token: str, parts: list[dict]) -> bool:
    """Schreibt die Teil-Zeilen und markiert den Parent als ready (mehrteilig).

    Läuft als eine Transaktion (get_conn committet beim Verlassen).
    False if the row no longer belongs to this run (nothing written).
    """
    total = sum(int(p["size_bytes"]) for p in parts)
    count = sum(int(p["file_count"]) for p in parts)
    with get_conn() as conn:
        # Parent first: it checks the token and locks the row.
        cur = conn.execute(
            'UPDATE zip_downloads '
            'SET status = %s, "storageKey" = NULL, "sizeBytes" = %s, '
            '    "partCount" = %s, "fileCount" = %s, "updatedAt" = NOW() '
            + _OWNED,
            ("ready", total, len(parts), count, zip_id, token),
        )
        if cur.rowcount == 0:
            return False
        conn.execute(
            'DELETE FROM zip_download_parts WHERE "zipDownloadId" = %s',
            (zip_id,),
        )
        for p in parts:
            conn.execute(
                'INSERT INTO zip_download_parts '
                '(id, "zipDownloadId", "partIndex", label, "storageKey", '
                ' "sizeBytes", "fileCount", "createdAt") '
                'VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, %s, NOW())',
                (zip_id, p["index"], p["label"], p["storage_key"],
                 int(p["size_bytes"]), int(p["file_count"])),
            )
    return True


def _set_failed(zip_id: str, token: str, code: str) -> bool:
    """`code` ist ein stabiler Fehler-Code, KEIN Klartext — er wird im
    Frontend uebersetzt angezeigt. Siehe error_codes.py.

    False if the row no longer belongs to this run (nothing written)."""
    with get_conn() as conn:
        cur = conn.execute(
            'UPDATE zip_downloads '
            'SET status = %s, "errorMessage" = %s, "updatedAt" = NOW() '
            + _OWNED,
            ("failed", code[:100], zip_id, token),
        )
        return cur.rowcount == 1
