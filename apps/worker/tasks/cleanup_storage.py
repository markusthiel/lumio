"""
Lumio Worker — Storage Cleanup

Removes S3 objects after a gallery or a tenant was deleted from the DB.
The DB cascade removes File/Rendition rows, but their S3 objects would
otherwise stay behind as garbage.

Triggered by the API via the stream lumio:jobs:cleanup:
  - gallery delete → cleanup_gallery (tenantId, galleryId)
  - tenant delete  → cleanup_tenant  (tenantId)
  - every 6 h      → cleanup_expired_exports, cleanup_expired_zips

The API queues the job before it deletes the row (so files are removed
even if the API dies right after the delete) and once more after it.
Therefore a task never deletes anything while the tenant / gallery row
still exists: the delete may not have happened yet, may have failed (e.g.
a foreign key restriction) or the deletion was cancelled. The task then
retries with growing delays (RETRY_DELAYS_S, about 64 minutes in total)
and, if the row is still there after the last retry, logs
<task>.row_still_exists and deletes nothing.

Key layout (see apps/api/src/services/storage.ts):
  t/<tenantId>/g/<galleryId>/orig/<fileId>/...       Originals
  t/<tenantId>/g/<galleryId>/r/<fileId>/<kind>.<ext> Renditions
  t/<tenantId>/g/<galleryId>/r/<fileId>/hls/...      HLS segments
  t/<tenantId>/downloads/<galleryId>/...             ZIP cache
  t/<tenantId>/galleries/<galleryId>/assets/...      Gallery assets
  t/<tenantId>/exports/...                           Data exports
  t/<tenantId>/brand/..., appearance/..., pages/...  Studio assets
  t/<tenantId>/watermark.<ext>                       Watermark source

Ids must be UUIDs. They come from the API's job payload; an empty or
malformed id would widen the prefix (t// or worse), so the tasks refuse
it without retrying.

Idempotent: a second run deletes nothing more, because the first run
already emptied the prefix; ListObjects then simply returns 0 keys.

Failure modes:
  - S3 partial fail: the task raises and Celery retries it. Reporting
    success while objects remain would leave a deleted studio's files
    in the bucket. After the last retry the failure is in the worker
    logs.
  - Network timeout: boto3 is configured with retries=adaptive, and
    Celery retries the whole task on uncaught exceptions.
  - Database unreachable for the existence check: retried like an S3
    failure; never treated as "row gone".
"""
from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta

import structlog

from app import TASK_TIME_LIMIT_S, app
from db import get_conn
from storage import bucket_versioning_state, delete_prefix, purge_prefix_versions

log = structlog.get_logger(__name__)

_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE
)


def _require_uuid(value: object, what: str) -> str:
    """Prefixes are built only from validated ids, never from free text."""
    if not isinstance(value, str) or not _UUID_RE.fullmatch(value):
        raise ValueError(f"refusing cleanup: invalid {what} id {value!r}")
    return value


class CleanupIncomplete(RuntimeError):
    """Some objects could not be deleted; raised so Celery retries."""


# Delay before each retry, in seconds. The API queues the job before it
# deletes the row (and once more after), so the first run usually finds
# the row still there; it is normally gone milliseconds later, a large
# tenant cascade may take minutes. In total the task waits
# 10+30+60+120+300+600+900+1800 s = 3820 s (about 64 minutes) for the row
# to disappear. S3 failures use the same retries.
RETRY_DELAYS_S = (10, 30, 60, 120, 300, 600, 900, 1800)

_EXISTS_SQL = {
    "tenants": "SELECT 1 FROM tenants WHERE id = %s",
    "galleries": "SELECT 1 FROM galleries WHERE id = %s",
}


class RowStillExists(RuntimeError):
    """The tenant/gallery row is still in the database; nothing deleted."""


def _row_exists(table: str, row_id: str) -> bool:
    sql = _EXISTS_SQL.get(table)
    if sql is None:
        raise ValueError(f"unknown table {table!r}")
    with get_conn() as conn:
        return conn.execute(sql, (row_id,)).fetchone() is not None


def _retry_delay(task) -> int:
    return RETRY_DELAYS_S[min(task.request.retries, len(RETRY_DELAYS_S) - 1)]


def _row_gone_or_wait(task, event: str, table: str, row_id: str, **ids) -> bool:
    """True once the row is gone from the database.

    While it exists (the API has not deleted it yet, its delete failed, or
    the deletion was cancelled) nothing may be deleted: the task retries
    later. After the last retry it returns False and the caller skips.
    A failed check never counts as "gone".
    """
    try:
        exists = _row_exists(table, row_id)
    except Exception as err:
        log.exception(f"{event}.db_check_failed", err=str(err), **ids)
        raise task.retry(exc=err, countdown=_retry_delay(task)) from err
    if not exists:
        return True
    if task.request.retries >= task.max_retries:
        log.error(f"{event}.row_still_exists", **ids,
                  hint="the row was not deleted (delete failed or was "
                       "cancelled); no object was deleted")
        return False
    log.info(f"{event}.waiting_for_row_delete", retry_in_s=_retry_delay(task), **ids)
    raise task.retry(
        exc=RowStillExists(f"{table} row {row_id} still exists"),
        countdown=_retry_delay(task),
    )


def _purge_versions(event: str, prefixes: list[str], **ids) -> dict:
    """Purge old versions under every prefix; log when that is not possible."""
    state = bucket_versioning_state()
    results = [purge_prefix_versions(p, state) for p in prefixes]
    skipped = {r["skipped"] for r in results} - {None}
    if "access_denied" in skipped:
        log.warning(f"{event}.versions_not_purged", versioning=state, **ids,
                    hint="the key lacks s3:ListBucketVersions; old versions "
                         "remain until the bucket's lifecycle rule expires "
                         "them")
    elif "no_versioning_api" in skipped:
        log.info(f"{event}.versions_not_supported", **ids,
                 hint="the store has no versioning API, so there are no old "
                      "versions to purge")
    return {
        "deleted": sum(r["deleted"] for r in results),
        "errors": sum(r["errors"] for r in results),
    }


@app.task(
    name="tasks.cleanup_storage.cleanup_gallery",
    bind=True,
    max_retries=len(RETRY_DELAYS_S),
)
def cleanup_gallery(self, tenant_id: str, gallery_id: str) -> dict:
    """Removes all S3 objects of a deleted gallery.

    Three prefixes:
      - t/<tenantId>/g/<galleryId>/         (originals, renditions, HLS)
      - t/<tenantId>/downloads/<galleryId>/ (ZIP cache)
      - t/<tenantId>/galleries/<galleryId>/ (Gallery assets)

    Old object versions are deliberately kept: on a versioned bucket the
    current objects get delete markers, and the noncurrent versions under
    orig/ are what the super-admin recovery of deleted galleries
    (tasks/recover_deleted.py) restores until the bucket's lifecycle rule
    expires them. Nothing is deleted while the gallery row exists.

    Idempotent. Queued by DELETE /galleries/:id before and after the DB
    delete.
    """
    tenant_id = _require_uuid(tenant_id, "tenant")
    gallery_id = _require_uuid(gallery_id, "gallery")
    ids = {"tenant_id": tenant_id, "gallery_id": gallery_id}
    log.info("cleanup_gallery.start", **ids)

    if not _row_gone_or_wait(self, "cleanup_gallery", "galleries", gallery_id, **ids):
        return {**ids, "skipped": "row_still_exists", "deleted": 0, "errors": 0}

    prefixes = [
        f"t/{tenant_id}/g/{gallery_id}/",          # originals, renditions, HLS
        f"t/{tenant_id}/downloads/{gallery_id}/",  # ZIP cache
        f"t/{tenant_id}/galleries/{gallery_id}/",  # gallery assets
    ]

    try:
        results = [delete_prefix(p) for p in prefixes]
    except Exception as err:
        log.exception("cleanup_gallery.failed", err=str(err), **ids)
        raise self.retry(exc=err, countdown=_retry_delay(self)) from err

    total_deleted = sum(r["deleted"] for r in results)
    total_errors = sum(r["errors"] for r in results)
    if total_errors:
        log.error("cleanup_gallery.incomplete",
                  deleted=total_deleted, errors=total_errors, **ids)
        raise self.retry(
            exc=CleanupIncomplete(
                f"{total_errors} objects of gallery {gallery_id} not deleted"),
            countdown=_retry_delay(self))
    log.info("cleanup_gallery.complete", deleted=total_deleted,
             errors=total_errors, **ids)
    return {
        **ids,
        "deleted": total_deleted,
        "errors": total_errors,
    }


@app.task(
    name="tasks.cleanup_storage.cleanup_tenant",
    bind=True,
    max_retries=len(RETRY_DELAYS_S),
)
def cleanup_tenant(self, tenant_id: str) -> dict:
    """Removes all S3 objects of a deleted tenant.

    The single prefix t/<tenantId>/ covers everything: galleries,
    downloads, exports, HLS, gallery/brand/appearance/page assets and the
    watermark source. On a versioned bucket the old versions and
    delete markers under the prefix are purged as well: unlike a deleted
    gallery, a deleted tenant cannot be recovered from versions (the
    recovery export needs the tenant row), so nothing of it may remain.
    Nothing is deleted while the tenant row exists.

    Queued by every tenant deletion, before and after the DB cascade:
    super-admin delete/purge, self-service deletion and the billing-archive
    purge. For large tenants (e.g. 50k files) the task runs longer:
    1000 keys per page, so about 50 round trips for 50k files; on MinIO
    in the same Compose network typically < 30 s.
    """
    tenant_id = _require_uuid(tenant_id, "tenant")
    log.info("cleanup_tenant.start", tenant_id=tenant_id)

    if not _row_gone_or_wait(self, "cleanup_tenant", "tenants", tenant_id,
                             tenant_id=tenant_id):
        return {"tenant_id": tenant_id, "skipped": "row_still_exists",
                "deleted": 0, "versions_deleted": 0, "errors": 0}

    prefix = f"t/{tenant_id}/"
    try:
        result = delete_prefix(prefix)
        versions = _purge_versions("cleanup_tenant", [prefix], tenant_id=tenant_id)
    except Exception as err:
        log.exception("cleanup_tenant.failed",
                      tenant_id=tenant_id, err=str(err))
        raise self.retry(exc=err, countdown=_retry_delay(self)) from err
    errors = result["errors"] + versions["errors"]
    if errors:
        log.error("cleanup_tenant.incomplete", tenant_id=tenant_id,
                  deleted=result["deleted"], errors=errors)
        raise self.retry(
            exc=CleanupIncomplete(
                f"{errors} objects of tenant {tenant_id} not deleted"),
            countdown=_retry_delay(self))
    log.info("cleanup_tenant.complete",
             tenant_id=tenant_id,
             deleted=result["deleted"],
             versions_deleted=versions["deleted"],
             errors=errors)
    return {
        "tenant_id": tenant_id,
        "deleted": result["deleted"],
        "versions_deleted": versions["deleted"],
        "errors": errors,
    }


@app.task(
    name="tasks.cleanup_storage.cleanup_expired_exports",
    bind=True,
    max_retries=2,
    default_retry_delay=300,
)
def cleanup_expired_exports(self) -> dict:
    """Removes expired tenant exports.

    Steps:
      1. DB query: every TenantExport with expiresAt < now() and
         status != 'expired'.
      2. Per export: delete each item's storageKey from S3
         (delete_object per key; exports have few items, no multi-delete
         needed).
      3. Set TenantExport.status = 'expired'. DB rows (items, token) are
         kept for audit/traceability.

    Idempotent: a second run no longer finds the expired exports, the
    status filter excludes them.

    Triggered by the API every 6 h or manually by a super admin via
    /super/maintenance/run-export-cleanup.

    The ZIPs are deleted one by one with delete_object, NOT with
    delete_prefix: they all live under t/<tenantId>/exports/, and a
    delete_prefix there would also remove the tenant's exports that have
    not expired.
    """
    log.info("cleanup_expired_exports.start")
    from storage import get_bucket, get_s3_client  # lazy, avoids import cycles

    s3 = get_s3_client()
    bucket = get_bucket()

    with get_conn() as conn:
        # Header and items in one go: an export may have several items
        # with storageKeys. The keys are needed for deleting, the export
        # ids for the status update.
        rows = conn.execute(
            'SELECT te.id AS export_id, '
            '       array_agg(tei."storageKey") FILTER (WHERE tei."storageKey" IS NOT NULL) AS keys '
            'FROM tenant_exports te '
            'LEFT JOIN tenant_export_items tei ON tei."exportId" = te.id '
            'WHERE te."expiresAt" < NOW() AND te.status <> %s '
            'GROUP BY te.id',
            ("expired",),
        ).fetchall()

    if not rows:
        log.info("cleanup_expired_exports.nothing_to_do")
        return {"processed": 0, "deleted_keys": 0, "errors": 0}

    deleted_keys = 0
    errors = 0
    processed_ids: list[str] = []
    for r in rows:
        keys = r["keys"] or []
        for key in keys:
            try:
                s3.delete_object(Bucket=bucket, Key=key)
                deleted_keys += 1
            except Exception as err:
                errors += 1
                log.warning(
                    "cleanup_expired_exports.delete_failed",
                    key=key, err=str(err),
                )
        processed_ids.append(str(r["export_id"]))

    # Status update in one batch (Postgres ANY array). Items are NOT
    # updated: the storageKey stays as a trail of what existed, in case
    # the ZIP files ever have to be restored (very theoretical).
    with get_conn() as conn:
        conn.execute(
            'UPDATE tenant_exports SET status = %s, "updatedAt" = NOW() '
            'WHERE id = ANY(%s::uuid[])',
            ("expired", processed_ids),
        )

    log.info(
        "cleanup_expired_exports.complete",
        processed=len(processed_ids), deleted_keys=deleted_keys, errors=errors,
    )
    return {
        "processed": len(processed_ids),
        "deleted_keys": deleted_keys,
        "errors": errors,
    }


_ZIP_KEEP_DEFAULT_S = 24 * 3600
# How long a ZIP can be fetched after it was requested (EXPIRES_IN_DAYS in
# apps/api/src/services/zip.ts).
_ZIP_VALID = timedelta(days=7)

# Rows nobody needs any more. Links that were handed out stay valid for a
# while (%(cutoff)s = now minus that time), so a ZIP goes only after them.
_DEAD_ZIP = (
    '("expiresAt" < %(cutoff)s OR (status = \'expired\' AND "updatedAt" < %(cutoff)s))'
)


def _utcnow() -> datetime:
    return datetime.now(UTC)


def delete_unreferenced(prefix: str, gallery_id: str, cutoff: datetime,
                        object_cutoff: datetime) -> dict:
    """Deletes the ZIP objects of one gallery that no live row refers to.

    - Objects of dead rows: once older than `object_cutoff`.
    - Objects no row refers to: a ZIP that was built again under a new name
      (the row is reused), or a worker that died before it could clean up.
      Nothing tells when the last link to such an object was handed out, only
      that it cannot have been later than _ZIP_VALID after the upload. So it
      is kept that much longer.

    Younger ones are only counted (`young`).
    """
    from storage import get_bucket, get_s3_client  # lazy, as above
    s3, bucket = get_s3_client(), get_bucket()

    # List first, read the rows afterwards: an object that is old enough and
    # was finished by a build is then always found in its row.
    found = [
        obj for page in s3.get_paginator("list_objects_v2").paginate(
            Bucket=bucket, Prefix=prefix)
        for obj in page.get("Contents", []) or []
    ]
    with get_conn() as conn:
        rows = conn.execute(
            f'SELECT z."storageKey" AS key, {_DEAD_ZIP} AS dead '
            'FROM zip_downloads z WHERE z."galleryId" = %(gallery)s '
            f'UNION ALL SELECT p."storageKey", {_DEAD_ZIP} '
            'FROM zip_download_parts p '
            'JOIN zip_downloads z ON z.id = p."zipDownloadId" '
            'WHERE z."galleryId" = %(gallery)s',
            {"gallery": gallery_id, "cutoff": cutoff.replace(tzinfo=None)},
        ).fetchall()
    live = {r["key"] for r in rows if not r["dead"]}
    dead = {r["key"] for r in rows if r["dead"]}

    unused = [o for o in found if o["Key"] not in live]
    old = [
        {"Key": o["Key"]} for o in unused
        if o["LastModified"] < (object_cutoff if o["Key"] in dead
                                else object_cutoff - _ZIP_VALID)
    ]
    errors = 0
    for i in range(0, len(old), 1000):
        batch = old[i:i + 1000]
        resp = s3.delete_objects(Bucket=bucket, Delete={"Objects": batch, "Quiet": True})
        errors += len(resp.get("Errors", []) or [])
    return {"deleted": len(old) - errors, "errors": errors, "young": len(unused) - len(old)}


@app.task(name="tasks.cleanup_storage.cleanup_expired_zips")
def cleanup_expired_zips(keep_seconds: int | None = None) -> dict:
    """Removes ZIP downloads that have expired or were invalidated: objects,
    parts and rows. Queued by the API every 6 h.

    `keep_seconds`: how long links to a ZIP stay valid.

    A row goes only after its objects. It stays when deleting failed or when
    an unused object is still too young: the next run finds the gallery
    through its rows. Safe to run twice at the same time.
    """
    now = _utcnow()
    cutoff = now - timedelta(seconds=_ZIP_KEEP_DEFAULT_S if keep_seconds is None
                             else keep_seconds)
    # No build runs longer than the task limit.
    object_cutoff = min(cutoff, now - timedelta(seconds=TASK_TIME_LIMIT_S))

    with get_conn() as conn:
        galleries = conn.execute(
            'SELECT DISTINCT g.id, g."tenantId" AS tenant FROM zip_downloads z '
            'JOIN galleries g ON g.id = z."galleryId"').fetchall()

    total = {"galleries": len(galleries), "deleted": 0, "rows": 0, "errors": 0}
    for g in galleries:
        gallery_id = _require_uuid(str(g["id"]), "gallery")
        tenant_id = _require_uuid(str(g["tenant"]), "tenant")
        try:
            result = delete_unreferenced(
                f"t/{tenant_id}/downloads/{gallery_id}/", gallery_id, cutoff, object_cutoff)
            total["deleted"] += result["deleted"]
            total["errors"] += result["errors"]
            if result["errors"] or result["young"]:
                continue
            with get_conn() as conn:
                # Same condition again: a row that was requested anew in the
                # meantime is no longer dead. Parts go by cascade.
                total["rows"] += conn.execute(
                    'DELETE FROM zip_downloads WHERE "galleryId" = %(gallery)s '
                    f'AND {_DEAD_ZIP}',
                    {"gallery": gallery_id, "cutoff": cutoff.replace(tzinfo=None)},
                ).rowcount
        except Exception as err:
            total["errors"] += 1
            log.exception("cleanup_expired_zips.gallery_failed",
                          gallery_id=gallery_id, err=str(err))
    (log.error if total["errors"] else log.info)("cleanup_expired_zips.complete", **total)
    return total
