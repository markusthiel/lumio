"""
Lumio Worker — Celery Application

Verarbeitet asynchron alle CPU-intensiven Jobs:
  - process_file:     Thumbnail/Preview/Web/Watermark-Renditions
  - process_raw:      RAW → JPEG-Preview via LibRaw
  - process_video:    Poster, HLS-Transcoding, Scrubbing-Sprites
  - build_zip:        Streaming-ZIP-Erstellung
  - update_usage:     Storage/Bandwidth-Nutzung pro Tenant aktualisieren (Billing)

Konfiguration kommt vollständig aus Environment-Variablen.
"""
from __future__ import annotations

import os

import structlog
from celery import Celery
from celery.signals import worker_process_init
from dotenv import load_dotenv

from isolation import make_undumpable
from redelivery import CountedTask
from version import __version__

load_dotenv()

# Before any upload is processed: decoders running as the same user must not
# read this process's environment, see isolation.py.
make_undumpable()

REDIS_URL = os.environ.get("REDIS_URL", "redis://redis:6379")
CONCURRENCY = int(os.environ.get("WORKER_CONCURRENCY", "4"))
LOG_LEVEL = os.environ.get("LOG_LEVEL", "info").upper()


def task_time_limits(soft_s: int) -> tuple[int, int, int]:
    """Derive (soft limit, hard limit, broker visibility timeout) in seconds
    from the soft limit, so the three always keep their required order.

    - Soft limit: raises SoftTimeLimitExceeded inside the task, which then
      marks its file as failed.
    - Hard limit: five minutes later the pool kills the process, in case the
      task did not stop by itself.
    - Visibility timeout: with the Redis broker and task_acks_late, a task
      that is still unacknowledged after this long is handed to a second
      worker while the first one is still running (Redis default: 1 hour).
      It must therefore be longer than any task can run. Trade-off: a task
      lost together with its worker (container killed mid-task) is only
      redelivered after this long.
    """
    soft = max(60, soft_s)
    hard = soft + 300
    return soft, hard, hard + 3600


# Upper bound for a single task. Pick it from the longest video you expect
# (length x resolution on your CPU) and the largest ZIP download. Default 4 h.
TASK_SOFT_TIME_LIMIT_S, TASK_TIME_LIMIT_S, VISIBILITY_TIMEOUT_S = (
    task_time_limits(int(os.environ.get("WORKER_TASK_TIME_LIMIT_S", "14400")))
)

structlog.configure(
    processors=[
        structlog.processors.add_log_level,
        structlog.processors.TimeStamper(fmt="iso"),
        # WICHTIG: format_exc_info muss VOR dem Renderer kommen, sonst
        # bleibt exc_info=True nur als nichtssagendes Feld stehen und
        # der Traceback verschwindet. Mit diesem Processor wird die
        # Exception in ein lesbares Feld "exception" umgewandelt.
        structlog.processors.format_exc_info,
        structlog.processors.JSONRenderer(),
    ],
    wrapper_class=structlog.make_filtering_bound_logger(
        getattr(__import__("logging"), LOG_LEVEL, 20)
    ),
)
log = structlog.get_logger("lumio.worker")

log.info("lumio.worker.boot", version=__version__, concurrency=CONCURRENCY,
         task_time_limit_s=TASK_SOFT_TIME_LIMIT_S)

app = Celery(
    "lumio",
    broker=REDIS_URL,
    backend=REDIS_URL,
    task_cls=CountedTask,
    include=[
        "tasks.process_file",
        "tasks.process_pdf",
        "tasks.process_raw",
        "tasks.process_video",
        "tasks.process_watermark",
        "tasks.build_zip",
        "tasks.backfill_web_jpeg",
        "tasks.backfill_video_mp4",
        "tasks.backfill_taken_at",
        "tasks.backfill_photo_meta",
        "tasks.backfill_sha256",
        "tasks.cleanup_storage",
        "tasks.export_zip",
        "tasks.recover_deleted",
        "tasks.billing",
        "tasks.webhook_delivery",
        "tasks.auto_tag",
        "tasks.process_appearance_asset",
        "tasks.render_print_item",
        "tasks.render_comment_snapshot",
    ],
)

app.conf.update(
    task_serializer="json",
    accept_content=["json"],
    result_serializer="json",
    timezone="UTC",
    enable_utc=True,
    task_acks_late=True,
    # Celery itself redelivers without a limit; redelivery.py adds one.
    task_reject_on_worker_lost=True,
    # See task_time_limits(). Without these, a hung ffmpeg held a worker slot
    # forever, and a task running longer than an hour was started a second
    # time by another worker while the first was still writing its output.
    broker_transport_options={"visibility_timeout": VISIBILITY_TIMEOUT_S},
    task_soft_time_limit=TASK_SOFT_TIME_LIMIT_S,
    task_time_limit=TASK_TIME_LIMIT_S,
    # Nothing reads task results (the API learns about outcomes from the
    # database and Redis pub/sub), so do not keep one per task in Redis.
    task_ignore_result=True,
    worker_prefetch_multiplier=1,   # CPU-intensive Jobs nicht prefetchen
    worker_max_tasks_per_child=100, # gegen Memory-Leaks von rawpy/ffmpeg
    task_routes={
        "tasks.process_raw.*": {"queue": "heavy"},
        "tasks.process_video.*": {"queue": "heavy"},
        # "io" holds the jobs that build large ZIPs. They run for minutes to
        # hours, so entrypoint.sh gives this queue worker slots of its own;
        # nothing short belongs here. Keep the name: worker nodes with a
        # fixed WORKER_QUEUES serve only the queues they know.
        "tasks.build_zip.*": {"queue": "io"},
        "tasks.export_zip.*": {"queue": "io"},
        "tasks.recover_deleted.*": {"queue": "io"},
        "tasks.billing.*": {"queue": "default"},
        "tasks.webhook_delivery.*": {"queue": "default"},
        # Auto-Tagging laeuft nur auf CLIP-faehigen Workern. Eigene Queue
        # 'ml', damit in Multi-Node-Setups reine Celery-Nodes (ohne CLIP)
        # diese Tasks NICHT ziehen — sonst bekaemen dort verarbeitete
        # Bilder nur rule-based-Tags. Welche Queues ein Worker bedient,
        # steuert WORKER_QUEUES (entrypoint.sh); der Default enthaelt 'ml',
        # damit Single-Node- und Self-Host-Setups unveraendert funktionieren.
        "tasks.auto_tag.*": {"queue": "ml"},
    },
    task_default_queue="default",
)


@worker_process_init.connect
def _guard_pool_process(**_kwargs) -> None:
    # A forked pool process inherits the flag; set it again so this does not
    # depend on how the pool starts its processes.
    make_undumpable()


if __name__ == "__main__":
    log.info("starting_worker", concurrency=CONCURRENCY)
    app.start(["worker", "-l", LOG_LEVEL.lower(), "-c", str(CONCURRENCY)])
