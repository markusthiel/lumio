"""
ZIP builds must not hold up other work. They run for minutes to hours, so
they have a queue ("io") and worker slots of their own.

No new queue: a worker node with a fixed WORKER_QUEUES would not serve it,
and its jobs would wait forever.
"""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

WORKER_DIR = Path(__file__).resolve().parent.parent


def _queue(task: str) -> str:
    from app import app
    return app.amqp.router.route({}, task)["queue"].name


@pytest.mark.parametrize("task", [
    "tasks.build_zip.build", "tasks.export_zip.build", "tasks.recover_deleted.recover",
])
def test_zip_jobs_use_the_zip_queue(task):
    assert _queue(task) == "io"


@pytest.mark.parametrize("task", [
    "tasks.webhook_delivery.deliver", "tasks.process_file.process",
    "tasks.render_print_item.render", "tasks.cleanup_storage.cleanup_gallery",
])
def test_short_jobs_do_not_wait_behind_zips(task):
    assert _queue(task) == "default"


@pytest.fixture()
def start(tmp_path):
    """Runs entrypoint.sh with a stub for celery and returns, per started
    Celery process, {queues: (concurrency, node name)}."""
    log = tmp_path / "log"
    for name in ("celery", "python"):
        stub = tmp_path / name
        stub.write_text(f'#!/bin/bash\necho "{name} $*" >> "{log}"\n')
        stub.chmod(0o755)

    def run(**env: str) -> dict[str, tuple[str, str | None]]:
        # The script ends as soon as one process does ("wait -n"). Here it
        # waits for all of them, so that every start is in the log.
        subprocess.run(
            ["bash", "-c", 'wait() { builtin wait; }; export -f wait; exec bash "$0"',
             str(WORKER_DIR / "entrypoint.sh")],
            env={"PATH": f"{tmp_path}:{os.environ['PATH']}", **env},
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60, check=False)
        calls = [line.split() for line in log.read_text().splitlines()]
        assert sum(c[0] == "python" for c in calls) == 1, "one stream consumer"
        return {
            c[c.index("-Q") + 1]: (c[c.index("-c") + 1],
                                   c[c.index("-n") + 1] if "-n" in c else None)
            for c in calls if c[0] == "celery"
        }
    return run


def test_single_server_has_a_lane_for_zips(start):
    assert start() == {
        "default": ("2", "fast@%h"),
        "io": ("2", "zip@%h"),
        "heavy,ml": ("4", "heavy@%h"),
    }


def test_lane_sizes_can_be_set(start):
    lanes = start(WORKER_CONCURRENCY="8", WORKER_FAST_CONCURRENCY="3", WORKER_ZIP_CONCURRENCY="1")
    assert {q: c for q, (c, _) in lanes.items()} == {"default": "3", "io": "1", "heavy,ml": "8"}


@pytest.mark.parametrize(("queues", "rest"), [
    ("default,heavy,io", "default,heavy"),  # docker-compose.worker.yml
    ("io,default", "default"),
    ("default, io, ml", "default,ml"),
])
def test_worker_node_keeps_zips_apart(start, queues, rest):
    lanes = start(WORKER_QUEUES=queues, WORKER_CONCURRENCY="10")
    assert lanes == {rest: ("10", None), "io": ("2", "zip@%h")}


@pytest.mark.parametrize("queues", ["heavy", "io", "default,heavy"])
def test_worker_node_without_a_mix_stays_one_process(start, queues):
    assert start(WORKER_QUEUES=queues, WORKER_CONCURRENCY="10") == {queues: ("10", None)}
