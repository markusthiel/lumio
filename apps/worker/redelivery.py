"""
Lumio Worker — cap on redeliveries after a lost process

When a pool process dies during a task (killed for using too much memory,
crash in a decoder), Celery puts the task back into the queue at once
(task_reject_on_worker_lost). It keeps no count, and max_retries does not
apply: a file that kills its process would do so forever and take the
capacity from everybody else.

CountedTask counts the starts of a task in Redis and removes the count when
the run ends in any way the process survives: success, error, retry. What
is left are runs that ended with their process. After MAX_DELIVERIES of
them the task is not run again and its file is marked as failed.

Counted are the tasks that decode files, listed in ON_GIVE_UP. Not counted
are the ZIP, export, recover and cleanup tasks, which only copy or delete
files, tasks without a file, and tasks interrupted by a normal shutdown
(deploy, restart).
"""
from __future__ import annotations

import os
from collections.abc import Callable

import redis as redis_lib
import structlog
from celery import Task
from celery.signals import worker_shutting_down

from error_codes import FILE_PROCESSING_CRASHED

log = structlog.get_logger(__name__)

# One more try can help when another task used up the memory.
MAX_DELIVERIES = 3

# Longer than the broker takes to redeliver a task whose whole container was
# lost (the visibility timeout, about 5 hours by default, see app.py).
_TTL_S = 7 * 24 * 3600

_client: redis_lib.Redis | None = None


def _redis() -> redis_lib.Redis:
    global _client
    if _client is None:
        _client = redis_lib.from_url(
            os.environ.get("REDIS_URL", "redis://redis:6379"),
            socket_timeout=5, socket_connect_timeout=5,
        )
    return _client


def _key(task_id: str) -> str:
    return f"lumio:task-starts:{task_id}"


# ---------------------------------------------------------------------------
# What giving up means per task. Gets the task's arguments. db is imported
# late: app.py imports this module before it has loaded .env.
# ---------------------------------------------------------------------------

def _fail_file(file_id: str) -> None:
    from db import fetch_file, mark_file_failed
    from rt import file_status

    row = fetch_file(file_id)
    if row:
        status = mark_file_failed(file_id, FILE_PROCESSING_CRASHED) or "failed"
        file_status(row["gallery_id"], file_id, status)


def _fail_print_order(order_id: str) -> None:
    from db import get_conn

    with get_conn() as conn:
        conn.execute(
            """
            UPDATE print_order_items SET "printFileError" = %s
             WHERE "printOrderId" = %s
               AND crop IS NOT NULL AND "printFileKey" IS NULL
            """,
            (FILE_PROCESSING_CRASHED, order_id),
        )


def _only_log(*_args: object) -> None:
    """For work on files that are already processed: the file itself is fine
    and stays as it is."""


ON_GIVE_UP: dict[str, Callable[..., None]] = {
    "tasks.process_file.generate_renditions": _fail_file,
    "tasks.process_raw.generate_raw_preview": _fail_file,
    "tasks.process_pdf.generate_pdf_renditions": _fail_file,
    "tasks.process_video.transcode": _fail_file,
    "tasks.render_print_item.render_order": _fail_print_order,
    "tasks.process_watermark.generate": _only_log,
    "tasks.process_watermark.sweep": _only_log,
    "tasks.auto_tag.tag_image": _only_log,
    "tasks.process_appearance_asset.optimize": _only_log,
    "tasks.render_comment_snapshot.render": _only_log,
    "tasks.backfill_web_jpeg.run_for_gallery": _only_log,
    "tasks.backfill_web_jpeg.run_for_tenant": _only_log,
    "tasks.backfill_video_mp4.run_for_gallery": _only_log,
    "tasks.backfill_video_mp4.run_global": _only_log,
    "tasks.backfill_taken_at.run_for_gallery": _only_log,
    "tasks.backfill_taken_at.run_global": _only_log,
    "tasks.backfill_photo_meta.run_for_gallery": _only_log,
    "tasks.backfill_photo_meta.run_global": _only_log,
    "tasks.backfill_sha256.run_for_gallery": _only_log,
}


def _count_start(task_id: str) -> int:
    """Number of starts including this one. 0 when Redis does not answer:
    the task then runs as if there were no cap."""
    try:
        pipe = _redis().pipeline()
        pipe.incr(_key(task_id))
        pipe.expire(_key(task_id), _TTL_S)
        return int(pipe.execute()[0])
    except Exception as err:
        log.warning("redelivery.count_failed", task_id=task_id, err=str(err))
        return 0


def _clear(task_id: str) -> bool:
    try:
        _redis().delete(_key(task_id))
        return True
    except Exception as err:
        log.warning("redelivery.clear_failed", task_id=task_id, err=str(err))
        return False


class CountedTask(Task):
    abstract = True

    def __call__(self, *args, **kwargs):
        request = self.request
        if request.called_directly:
            return super().__call__(*args, **kwargs)
        if request.is_eager or self.name not in ON_GIVE_UP:
            return self.run(*args, **kwargs)

        task_id = request.id
        starts = _count_start(task_id)
        if starts > MAX_DELIVERIES:
            log.error("redelivery.gave_up", task=self.name, task_id=task_id,
                      args=args, lost_runs=starts - 1)
            try:
                ON_GIVE_UP[self.name](*args)
            except Exception as err:
                # Keep the count, so the retry lands here again.
                raise self.retry(exc=err, countdown=60) from err
            _clear(task_id)
            return {"status": "gave_up"}
        try:
            return self.run(*args, **kwargs)
        finally:
            _clear(task_id)


@worker_shutting_down.connect
def _forgive_running_tasks(**_kwargs) -> None:
    """A container is killed a few seconds after the stop signal. Whatever
    was running then is not to blame; without this, a long video could be
    given up after three deploys."""
    from celery.worker import state

    for request in list(state.active_requests):
        if not _clear(request.id):
            break
