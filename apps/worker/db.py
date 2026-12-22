"""
Lumio Worker — Database Access

Thin DB access via psycopg + raw SQL. No ORM overkill on the worker
side -- the logic is limited: update file status, insert renditions,
consume the job stream.
"""
from __future__ import annotations

import json
import os
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from typing import Any

import psycopg
from psycopg.rows import dict_row

DATABASE_URL = os.environ["DATABASE_URL"]


@contextmanager
def get_conn() -> Iterator[psycopg.Connection]:
    """One connection per job -- keep it simple. Switch to a connection
    pool (psycopg_pool) if load increases."""
    conn = psycopg.connect(DATABASE_URL, row_factory=dict_row)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def fetch_file(file_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        return conn.execute(
            """
            SELECT f.id, f."originalFilename" AS original_filename,
                   f."storageKey" AS storage_key, f."mimeType" AS mime_type,
                   f."sizeBytes" AS size_bytes, f.kind, f.status,
                   f.width, f.height, f."galleryId" AS gallery_id,
                   g."tenantId" AS tenant_id
            FROM files f
            JOIN galleries g ON g.id = f."galleryId"
            WHERE f.id = %s
            """,
            (file_id,),
        ).fetchone()


def mark_file_ready(
    file_id: str,
    width: int | None,
    height: int | None,
    sha256: str | None = None,
    original_md5: str | None = None,
    original_size: int | None = None,
) -> str | None:
    """Sets status='ready' + final dimensions. When sha256/original_md5
    are given, they are written in the same transaction -- avoids an
    intermediate row with ready=true but hash=NULL (for sha256 that would
    incorrectly count as "unhashed" in dup detection).

    A file the studio has hidden stays hidden ('hidden' takes the place of
    'ready'), here and in mark_file_failed: otherwise reprocessing would
    show it to customers. Both return the stored status for the live event
    (None if the file is gone).

    original_md5 (+ optional original_size, the original master's byte
    size -- a cheap pre-filter for Selection-Import, see
    ImportSelectionTask.lua) get NO dedicated column, instead landing
    under exif->'lumio'->{originalMd5,originalSize}. The exif column
    already exists (currently written by nothing, only read defensively
    by auto_tag.py) -- no schema change needed.

    The exif clause only runs when original_md5 is actually set. For
    every other file (the vast majority -- everything except files
    published via the Lightroom plug-in), exif is left completely
    untouched, in particular an existing NULL stays NULL instead of
    flipping to {} on every call. original_size without original_md5 is
    ignored -- doesn't happen in practice, both come from the same
    embedded XMP packet (extract_metadata).

    jsonb_set targets only the 'lumio' key within exif (path {lumio});
    the new value for it is merged separately beforehand from the
    EXISTING 'lumio' object (COALESCE(exif->'lumio', '{}') ||
    jsonb_strip_nulls(jsonb_build_object(...))) -- a future third field
    under 'lumio' survives an originalMd5/-Size write unharmed, and vice
    versa; jsonb_strip_nulls leaves originalSize out entirely instead of
    writing it as {"originalSize": null} when no size was given. The
    detour via the one-level path {lumio} instead of directly
    {lumio,originalMd5} is necessary because jsonb_set cannot create
    multiple MISSING intermediate levels -- a two-level path on an empty
    exif would be a silent no-op."""
    with get_conn() as conn:
        if original_md5 is not None:
            row = conn.execute(
                """
                UPDATE files
                SET status = CASE WHEN status = 'hidden' THEN status ELSE 'ready' END,
                    width = %s, height = %s,
                    sha256 = COALESCE(%s, sha256),
                    exif = jsonb_set(
                        COALESCE(exif, '{}'::jsonb),
                        '{lumio}',
                        COALESCE(exif->'lumio', '{}'::jsonb) || jsonb_strip_nulls(
                            jsonb_build_object('originalMd5', %s::text, 'originalSize', %s::bigint)
                        ),
                        true
                    ),
                    "updatedAt" = NOW()
                WHERE id = %s
                RETURNING status
                """,
                (width, height, sha256, original_md5, original_size, file_id),
            ).fetchone()
        else:
            row = conn.execute(
                """
                UPDATE files
                SET status = CASE WHEN status = 'hidden' THEN status ELSE 'ready' END,
                    width = %s, height = %s,
                    sha256 = COALESCE(%s, sha256),
                    "updatedAt" = NOW()
                WHERE id = %s
                RETURNING status
                """,
                (width, height, sha256, file_id),
            ).fetchone()
    return row["status"] if row else None


def reconcile_original_size(file_id: str, size_bytes: int) -> None:
    """Writes the ACTUAL size of the uploaded original back into
    files.sizeBytes.

    Background: at /uploads/init the client reports the size itself; this
    value lands in files.sizeBytes unchecked. For single-part uploads the
    presigned URL does pin the Content-Length, but for multipart uploads
    the part URLs are not size-bound -- a client could report a small
    size and actually upload more. Since storage/quota accounting
    (computeStorageBytes) sums up files.sizeBytes, that would be a way to
    circumvent the storage limit.

    The worker knows the real size after downloading (os.path.getsize)
    and corrects the value here -- the only source of truth is the
    object actually sitting in S3. Idempotent; always overwrites with the
    measured value."""
    if size_bytes is None or size_bytes < 0:
        return
    with get_conn() as conn:
        conn.execute(
            'UPDATE files SET "sizeBytes" = %s, "updatedAt" = NOW() WHERE id = %s',
            (size_bytes, file_id),
        )


def update_file_sha256(file_id: str, sha256: str) -> None:
    """Sets only the sha256 (for backfilling existing files)."""
    with get_conn() as conn:
        conn.execute(
            'UPDATE files SET sha256 = %s, "updatedAt" = NOW() WHERE id = %s',
            (sha256, file_id),
        )


def set_taken_at(file_id: str, taken_at) -> None:
    """Sets the capture timestamp from EXIF. taken_at is a (naive)
    datetime or None. On None, NOTHING happens -- we don't overwrite an
    already-set date with NULL."""
    if taken_at is None:
        return
    with get_conn() as conn:
        conn.execute(
            'UPDATE files SET "takenAt" = %s, "updatedAt" = NOW() WHERE id = %s',
            (taken_at, file_id),
        )


def mark_file_failed(file_id: str, message: str) -> str | None:
    with get_conn() as conn:
        row = conn.execute(
            """
            UPDATE files
            SET status = CASE WHEN status = 'hidden' THEN status ELSE 'failed' END,
                "errorMessage" = %s, "updatedAt" = NOW()
            WHERE id = %s
            RETURNING status
            """,
            (message[:500], file_id),
        ).fetchone()
    return row["status"] if row else None


def upsert_rendition(
    file_id: str,
    kind: str,
    storage_key: str,
    fmt: str,
    width: int | None,
    height: int | None,
    size_bytes: int,
    metadata: dict | None = None,
    page: int = 0,
) -> None:
    """Insert or update (unique on fileId+kind+page)."""
    import json
    meta_json = json.dumps(metadata) if metadata is not None else None
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO renditions
                (id, "fileId", kind, page, "storageKey", format, width, height,
                 "sizeBytes", metadata, "createdAt")
            VALUES
                (gen_random_uuid(), %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, NOW())
            ON CONFLICT ("fileId", kind, page) DO UPDATE
                SET "storageKey" = EXCLUDED."storageKey",
                    format = EXCLUDED.format,
                    width = EXCLUDED.width,
                    height = EXCLUDED.height,
                    "sizeBytes" = EXCLUDED."sizeBytes",
                    metadata = EXCLUDED.metadata
            """,
            (file_id, kind, page, storage_key, fmt, width, height,
             size_bytes, meta_json),
        )


def watermark_wanted(file_id: str) -> bool:
    """True if the file's own gallery or any collection linking the file has
    the watermark switched on. The marked version belongs to the file, so one
    of them is enough."""
    with get_conn() as conn:
        row = conn.execute(
            """
            SELECT 1
            FROM galleries g
            WHERE g."watermarkEnabled"
              AND (
                g.id = (SELECT "galleryId" FROM files WHERE id = %s)
                OR g.id IN (
                    SELECT "galleryId" FROM gallery_file_links
                    WHERE "fileId" = %s
                )
              )
            LIMIT 1
            """,
            (file_id, file_id),
        ).fetchone()
    return row is not None


def record_watermark_attempt(file_id: str) -> None:
    """Counts a started run before the work begins, so a run that kills the
    worker counts as well."""
    with get_conn() as conn:
        conn.execute(
            """
            UPDATE files
            SET "watermarkAttempts" = "watermarkAttempts" + 1,
                "watermarkAttemptedAt" = NOW()
            WHERE id = %s
            """,
            (file_id,),
        )


def clear_watermark_attempts(file_id: str) -> None:
    with get_conn() as conn:
        conn.execute(
            """
            UPDATE files
            SET "watermarkAttempts" = 0, "watermarkAttemptedAt" = NULL
            WHERE id = %s
            """,
            (file_id,),
        )


def watermark_pending(
    limit: int, max_attempts: int, skip_tenants: Sequence[str]
) -> list[tuple[str, str]]:
    """Files that need a marked version and lack it for at least one page,
    as (file id, tenant id).

    Left out: videos (never marked), files that just became ready (their own
    job is most likely still queued), files in studios being archived (their
    renditions are being removed), files tried too often or too recently and
    the studios in `skip_tenants`. The pause after an attempt grows: 1 h,
    4 h, 16 h, 64 h.

    With a JPEG logo, marked versions without the "mark" metadata count as
    missing too: a CMYK logo left the image unmarked before that metadata
    existed, and only a JPEG can be CMYK."""
    with get_conn() as conn:
        rows = conn.execute(
            """
            WITH wanted AS (
              SELECT f.id, og."tenantId",
                     t."watermarkImageKey" ~* '[.]jpe?g$' AS jpeg_logo
              FROM files f
              JOIN galleries og ON og.id = f."galleryId"
              JOIN tenants t ON t.id = og."tenantId"
              WHERE f.id IN (
                  SELECT own.id
                  FROM galleries g
                  JOIN files own ON own."galleryId" = g.id
                  WHERE g."watermarkEnabled"
                  UNION
                  SELECT l."fileId"
                  FROM galleries g
                  JOIN gallery_file_links l ON l."galleryId" = g.id
                  WHERE g."watermarkEnabled"
                )
                AND f.status IN ('ready', 'hidden')
                AND f.kind <> 'video'
                AND f."publicVisibility" <> 'rejected'
                AND f."updatedAt" < NOW() - interval '15 minutes'
                AND (
                  f."watermarkAttempts" = 0
                  OR (
                    f."watermarkAttempts" < %s
                    AND f."watermarkAttemptedAt"
                        < NOW() - interval '1 hour' * power(4, f."watermarkAttempts" - 1)
                  )
                )
                AND og."tenantId" <> ALL(%s::uuid[])
                AND NOT EXISTS (
                  SELECT 1 FROM billing_subscriptions b
                  WHERE b."tenantId" = og."tenantId" AND b."archivedSince" IS NOT NULL
                )
            )
            SELECT w.id, w."tenantId"
            FROM wanted w
            WHERE EXISTS (
              SELECT 1 FROM renditions src
              WHERE src."fileId" = w.id
                AND src.kind IN ('web', 'preview')
                AND NOT EXISTS (
                  SELECT 1 FROM renditions marked
                  WHERE marked."fileId" = w.id
                    AND marked.kind = 'watermarked'
                    AND marked.page = src.page
                )
            )
            UNION ALL
            SELECT w.id, w."tenantId"
            FROM wanted w
            JOIN renditions marked ON marked."fileId" = w.id
              AND marked.kind = 'watermarked'
              AND (marked.metadata -> 'mark') IS NULL
            WHERE w.jpeg_logo
              AND EXISTS (
                SELECT 1 FROM renditions src
                WHERE src."fileId" = w.id
                  AND src.kind IN ('web', 'preview')
                  AND src.page = marked.page
              )
            LIMIT %s
            """,
            (max_attempts, list(skip_tenants), limit),
        ).fetchall()
    return [(str(row["id"]), str(row["tenantId"])) for row in rows]


@contextmanager
def try_lock(name: str) -> Iterator[bool]:
    """Cluster-wide lock, without waiting. Yields whether it was free.
    Bound to its own connection, so it is released if the worker dies."""
    conn = psycopg.connect(DATABASE_URL, autocommit=True, row_factory=dict_row)
    try:
        yield conn.execute(
            "SELECT pg_try_advisory_lock(hashtext(%s)) AS locked", (name,)
        ).fetchone()["locked"]
    finally:
        conn.close()


def set_page_count(file_id: str, page_count: int) -> None:
    """Sets the page count of a multi-page document (PDF)."""
    with get_conn() as conn:
        conn.execute(
            'UPDATE files SET "pageCount" = %s, "updatedAt" = NOW() WHERE id = %s',
            (page_count, file_id),
        )


# ---------------------------------------------------------------------------
# Camera data (#91) and keyword tags (#99)
# ---------------------------------------------------------------------------

# Root tag that keywords read from files (Lightroom & co.) are filed under,
# so they stay apart from the studio's own tags: "lightroom / Hochzeit".
KEYWORD_ROOT_TAG = "lightroom"


def set_camera_meta(file_id: str, camera: dict) -> None:
    """Stores camera data under files.exif->'camera' (merged into the
    existing exif object, other keys like 'lumio' stay untouched).

    Always writes the key, even as {} for files without camera data --
    that marks the file as checked, so the backfill doesn't pick it up
    again on every run."""
    with get_conn() as conn:
        conn.execute(
            """
            UPDATE files
            SET exif = COALESCE(exif, '{}'::jsonb)
                       || jsonb_build_object('camera', %s::jsonb),
                "updatedAt" = NOW()
            WHERE id = %s
            """,
            (json.dumps(camera or {}), file_id),
        )


def apply_keyword_tags(file_id: str, paths: list[list[str]]) -> int:
    """Assigns keywords as tags under the root tag "lightroom". Each path
    becomes a tag chain (lightroom / Orte / Berlin); the file gets the
    LAST tag of each path. Tags that already exist (same parent, same name
    ignoring case) are reused.

    A transaction-level advisory lock per tenant keeps two workers from
    creating the same tag twice at the same time. Returns the number of
    tags assigned."""
    if not paths:
        return 0
    with get_conn() as conn:
        row = conn.execute(
            """
            SELECT g."tenantId" AS tenant_id
            FROM files f JOIN galleries g ON g.id = f."galleryId"
            WHERE f.id = %s
            """,
            (file_id,),
        ).fetchone()
        if not row:
            return 0
        tenant_id = row["tenant_id"]
        conn.execute(
            "SELECT pg_advisory_xact_lock(hashtext(%s))",
            (f"lumio-tags-{tenant_id}",),
        )

        cache: dict[tuple[str | None, str], str] = {}

        def find_or_create(name: str, parent_id: str | None) -> str:
            key = (parent_id, name.casefold())
            if key in cache:
                return cache[key]
            found = conn.execute(
                """
                SELECT id FROM tags
                WHERE "tenantId" = %s
                  AND "parentId" IS NOT DISTINCT FROM %s
                  AND lower(name) = lower(%s)
                ORDER BY "createdAt"
                LIMIT 1
                """,
                (tenant_id, parent_id, name),
            ).fetchone()
            if found:
                tag_id = str(found["id"])
            else:
                tag_id = str(
                    conn.execute(
                        """
                        INSERT INTO tags ("tenantId", name, "parentId", "updatedAt")
                        VALUES (%s, %s, %s, NOW())
                        RETURNING id
                        """,
                        (tenant_id, name, parent_id),
                    ).fetchone()["id"]
                )
            cache[key] = tag_id
            return tag_id

        root_id = find_or_create(KEYWORD_ROOT_TAG, None)
        leaf_ids: set[str] = set()
        for path in paths:
            parent = root_id
            for name in path:
                parent = find_or_create(name, parent)
            leaf_ids.add(parent)
        for tag_id in leaf_ids:
            conn.execute(
                """
                INSERT INTO file_tags ("fileId", "tagId")
                VALUES (%s, %s)
                ON CONFLICT DO NOTHING
                """,
                (file_id, tag_id),
            )
        return len(leaf_ids)
