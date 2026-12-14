"""
Lumio Worker — Backfill camera data + keywords (#91, #99)

New uploads get camera data (files.exif->'camera') and keyword tags
("lightroom / …") while they are processed (process_file /
process_raw). For images uploaded BEFORE that, this task reads the
originals again and fills both in.

It downloads each original (the metadata sits in the header, but a
partial download isn't worth the complexity for a one-off operator run),
so spread larger instances over several runs via `limit`.

Global for all tenants (default batch 500):

    docker compose exec worker celery -A app call \\
        tasks.backfill_photo_meta.run_global

    # larger batch:
    docker compose exec worker celery -A app call \\
        tasks.backfill_photo_meta.run_global --args='[2000]'

Or per gallery:

    docker compose exec worker celery -A app call \\
        tasks.backfill_photo_meta.run_for_gallery --args='["<galleryId>"]'

Idempotent: only files without exif->'camera' are picked. Every checked
file gets the key (as {} when it has no camera data), so a second run
skips it. Keyword tags are reused, never duplicated.
"""
from __future__ import annotations

import os
import tempfile

import structlog

from app import app
from db import apply_keyword_tags, get_conn, set_camera_meta
from exif_meta import extract_all
from storage import download_to_file
from celery.exceptions import SoftTimeLimitExceeded

log = structlog.get_logger(__name__)

_KINDS = ("image", "raw")


@app.task(name="tasks.backfill_photo_meta.run_for_gallery", bind=True)
def run_for_gallery(self, gallery_id: str) -> dict:
    log.info("backfill_photo_meta.gallery_start", gallery_id=gallery_id)
    return _run(_pending(gallery_id=gallery_id, limit=None))


@app.task(name="tasks.backfill_photo_meta.run_global", bind=True)
def run_global(self, limit: int = 500) -> dict:
    log.info("backfill_photo_meta.global_start", limit=limit)
    return _run(_pending(gallery_id=None, limit=limit))


def _run(files: list[dict]) -> dict:
    log.info("backfill_photo_meta.files_pending", count=len(files))
    with_camera = 0
    tagged = 0
    failed = 0
    for f in files:
        try:
            has_camera, n_tags = _backfill_one(f)
            with_camera += 1 if has_camera else 0
            tagged += 1 if n_tags else 0
        except SoftTimeLimitExceeded:
            # Zeitlimit erreicht: Lauf beenden statt die übrigen Dateien
            # bis zum harten Limit weiterzuschieben (#82). Was fertig ist,
            # bleibt fertig; ein neuer Lauf macht beim Rest weiter.
            log.warning("backfill_photo_meta.time_limit")
            raise
        except Exception as err:
            log.warning("backfill_photo_meta.file_failed",
                        file_id=f["id"], err=str(err))
            failed += 1
    result = {
        "with_camera": with_camera,
        "with_keywords": tagged,
        "failed": failed,
        "total": len(files),
    }
    log.info("backfill_photo_meta.complete", **result)
    return result


def _backfill_one(f: dict) -> tuple[bool, int]:
    with tempfile.TemporaryDirectory(prefix="lumio-meta-bf-") as td:
        src_path = os.path.join(td, "source")
        download_to_file(f["storageKey"], src_path)
        meta = extract_all(src_path)
    n_tags = apply_keyword_tags(f["id"], meta.keyword_paths)
    # Last, so a failed keyword step leaves the file pending for a retry.
    set_camera_meta(f["id"], meta.camera)
    return bool(meta.camera), n_tags


def _pending(*, gallery_id: str | None, limit: int | None) -> list[dict]:
    sql = (
        'SELECT f.id, f."storageKey" FROM files f '
        "WHERE f.status = %s AND f.kind = ANY(%s) "
        "  AND (f.exif IS NULL OR NOT (f.exif ? 'camera')) "
    )
    params: list = ["ready", list(_KINDS)]
    if gallery_id:
        sql += 'AND f."galleryId" = %s '
        params.append(gallery_id)
    sql += 'ORDER BY f."createdAt" '
    if limit:
        sql += "LIMIT %s"
        params.append(limit)
    with get_conn() as conn:
        return list(conn.execute(sql, params).fetchall())
