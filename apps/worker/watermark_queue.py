"""
Lumio Worker — queue the watermark job for a file that became ready

The API queues process_watermark when the watermark is switched on or files
are linked into a collection, but only for files that are ready at that
moment. Files that become ready later are queued here.
"""
from __future__ import annotations

import structlog

from app import app
from db import watermark_wanted

log = structlog.get_logger(__name__)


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
