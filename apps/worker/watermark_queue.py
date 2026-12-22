"""
Lumio Worker — queue watermark jobs

The API queues process_watermark when the watermark is switched on or files
are linked into a collection, but only for files that are ready at that
moment. Files that become ready later are queued here, and so is the sweep
that finds files without a marked version.
"""
from __future__ import annotations

import os

import redis
import structlog

from app import app
from db import watermark_wanted

log = structlog.get_logger(__name__)

REDIS_URL = os.environ.get("REDIS_URL", "redis://redis:6379")
# Set while a sweep waits in the queue. The message expires together with
# this marker, so there is never more than one.
SWEEP_QUEUED_KEY = "lumio:watermark:sweep_queued"
SWEEP_QUEUED_TTL_S = 6 * 3600


def _redis() -> redis.Redis:
    return redis.from_url(REDIS_URL)


def queue_sweep() -> None:
    """Queues tasks.process_watermark.sweep unless one is already waiting.
    Used by the periodic trigger (consumer.py) and by a sweep that has more
    to do."""
    r = _redis()
    if not r.set(SWEEP_QUEUED_KEY, 1, nx=True, ex=SWEEP_QUEUED_TTL_S):
        return
    try:
        app.send_task("tasks.process_watermark.sweep", expires=SWEEP_QUEUED_TTL_S)
    except Exception:
        r.delete(SWEEP_QUEUED_KEY)
        raise


def sweep_started() -> None:
    """The waiting sweep has left the queue, the next one may be queued."""
    _redis().delete(SWEEP_QUEUED_KEY)


def queue_watermark(file_id: str) -> None:
    """Call AFTER mark_file_ready has committed. Then a watermark switched
    on at the same time is never missed: either the API already sees the
    ready file, or the flag is visible here.

    Always queues, even if a marked version exists: after reprocessing the
    old one no longer matches the image. Never raises, the file itself is
    done; the watermark sweep picks up what is lost here."""
    try:
        if watermark_wanted(file_id):
            app.send_task("tasks.process_watermark.generate", args=[file_id])
    except Exception as err:
        log.warning("watermark.enqueue_failed", file_id=file_id, err=str(err))
