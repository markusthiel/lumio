"""A task whose process dies is redelivered at once, and Celery does not
count that. redelivery.py does and gives up after MAX_DELIVERIES."""
from __future__ import annotations

import os

os.environ.setdefault("S3_ENDPOINT", "http://localhost:9000")
os.environ.setdefault("S3_BUCKET", "test")
os.environ.setdefault("S3_ACCESS_KEY", "test")
os.environ.setdefault("S3_SECRET_KEY", "test")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")

import pytest
from celery.exceptions import Retry

import db
import error_codes
import redelivery
import rt
import tasks.process_file as pf
from app import app

app.loader.import_default_modules()


class FakeRedis:
    def __init__(self):
        self.values: dict[str, int] = {}
        self.ttl: dict[str, int] = {}
        self.down = False

    def _check(self):
        if self.down:
            raise ConnectionError("redis down")

    def pipeline(self):
        return FakePipeline(self)

    def delete(self, key):
        self._check()
        self.values.pop(key, None)


class FakePipeline:
    def __init__(self, redis):
        self.redis, self.results = redis, []

    def incr(self, key):
        self.redis._check()
        self.redis.values[key] = self.redis.values.get(key, 0) + 1
        self.results.append(self.redis.values[key])

    def expire(self, key, seconds):
        self.redis.ttl[key] = seconds
        self.results.append(True)

    def execute(self):
        return self.results


class Killed(BaseException):
    """Stands for SIGKILL: nothing after it runs, see `deliver`."""


@pytest.fixture
def redis(monkeypatch):
    fake = FakeRedis()
    monkeypatch.setattr(redelivery, "_redis", lambda: fake)
    return fake


@pytest.fixture
def failed(monkeypatch):
    calls = []
    monkeypatch.setattr(db, "fetch_file", lambda fid: {"id": fid, "gallery_id": "g1"})
    monkeypatch.setattr(db, "mark_file_failed", lambda fid, msg: calls.append((fid, msg)))
    monkeypatch.setattr(rt, "file_status", lambda *a: calls.append(a))
    return calls


def deliver(monkeypatch, redis, task, args, outcome, *, task_id="id-1", retries=0):
    """Runs the task the way a pool process does. outcome is a function
    called instead of the task's body; raising Killed ends the process."""
    monkeypatch.setattr(task, "run", outcome, raising=False)
    task.push_request(id=task_id, retries=retries, args=args, called_directly=False)
    before = redis.values.get(redelivery._key(task_id), 0)
    try:
        return task(*args)
    except Killed:
        # A killed process cannot clean up after itself.
        redis.values[redelivery._key(task_id)] = before + 1
        return "killed"
    finally:
        task.pop_request()


def _killed(*_a):
    raise Killed


def test_file_is_marked_failed_after_the_last_delivery(monkeypatch, redis, failed):
    runs = []

    def crash(file_id):
        runs.append(file_id)
        raise Killed

    task = pf.generate_renditions
    for _ in range(redelivery.MAX_DELIVERIES):
        assert deliver(monkeypatch, redis, task, ["f1"], crash) == "killed"
    assert failed == []
    result = deliver(monkeypatch, redis, task, ["f1"], crash)
    assert result == {"status": "gave_up"}
    assert len(runs) == redelivery.MAX_DELIVERIES
    assert failed == [("f1", error_codes.FILE_PROCESSING_CRASHED), ("g1", "f1", "failed")]
    assert redis.values == {}


@pytest.mark.parametrize("name", [
    "tasks.process_file.generate_renditions",
    "tasks.process_raw.generate_raw_preview",
    "tasks.process_pdf.generate_pdf_renditions",
    "tasks.process_video.transcode",
])
def test_every_processing_task_marks_its_file(monkeypatch, redis, failed, name):
    redis.values[redelivery._key("id-1")] = redelivery.MAX_DELIVERIES
    deliver(monkeypatch, redis, app.tasks[name], ["f1"], _killed)
    assert failed[0] == ("f1", error_codes.FILE_PROCESSING_CRASHED)


@pytest.mark.parametrize("name", [
    "tasks.process_watermark.generate",
    "tasks.auto_tag.tag_image",
    "tasks.backfill_web_jpeg.run_for_gallery",
])
def test_tasks_on_finished_files_stop_but_leave_the_file_alone(monkeypatch, redis, failed, name):
    redis.values[redelivery._key("id-1")] = redelivery.MAX_DELIVERIES
    result = deliver(monkeypatch, redis, app.tasks[name], ["f1"], _killed)
    assert result == {"status": "gave_up"}
    assert failed == []


def test_print_order_records_the_code_on_the_open_items(monkeypatch, redis):
    writes = []

    class Conn:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def execute(self, sql, params):
            writes.append((" ".join(sql.split()), params))

    monkeypatch.setattr(db, "get_conn", Conn)
    redis.values[redelivery._key("id-1")] = redelivery.MAX_DELIVERIES
    deliver(monkeypatch, redis, app.tasks["tasks.render_print_item.render_order"], ["o1"], _killed)
    (sql, params), = writes
    assert params == (error_codes.FILE_PROCESSING_CRASHED, "o1")
    assert '"printFileKey" IS NULL' in sql
    assert "crop IS NOT NULL" in sql


def test_every_task_that_decodes_files_is_covered():
    names = {n for n in app.tasks if n.startswith("tasks.")}
    decoding = {n for n in names if n.split(".")[1].startswith(
        ("process_", "backfill_", "auto_tag", "render_"))}
    assert decoding <= set(redelivery.ON_GIVE_UP)
    assert set(redelivery.ON_GIVE_UP) <= names


# ---------------------------------------------------------------------------
# What must not count
# ---------------------------------------------------------------------------

def test_normal_retries_are_not_counted(monkeypatch, redis, failed):
    def retry(_file_id):
        raise Retry("later")

    for attempt in range(redelivery.MAX_DELIVERIES * 3):
        with pytest.raises(Retry):
            deliver(monkeypatch, redis, pf.generate_renditions, ["f1"], retry, retries=attempt)
    assert failed == []
    assert redis.values == {}


def test_a_finished_run_clears_the_count(monkeypatch, redis, failed):
    deliver(monkeypatch, redis, pf.generate_renditions, ["f1"], _killed)
    assert deliver(monkeypatch, redis, pf.generate_renditions, ["f1"], lambda _f: "ok") == "ok"
    assert redis.values == {}


def test_tasks_running_at_a_shutdown_are_not_counted(monkeypatch, redis):
    """docker stops a container 10 s after the signal; a video being
    encoded is then killed through no fault of its own."""
    from celery.signals import worker_shutting_down
    from celery.worker import state

    class Request:
        id = "id-1"

    running = Request()
    monkeypatch.setattr(state, "active_requests", {running})
    redis.values[redelivery._key("id-1")] = 1
    worker_shutting_down.send(sender="w", sig="TERM", how="Warm", exitcode=0)
    assert redis.values == {}


def test_tasks_without_a_file_are_not_touched(monkeypatch, redis):
    task = app.tasks["tasks.billing.enforce_limits"]
    for _ in range(redelivery.MAX_DELIVERIES * 2):
        assert deliver(monkeypatch, redis, task, [], lambda: "ran") == "ran"
    assert redis.values == {}
    assert redis.ttl == {}


def test_redis_errors_do_not_stop_the_task(monkeypatch, redis, failed):
    redis.down = True
    monkeypatch.setattr(pf.generate_renditions, "run", lambda _f: "ok", raising=False)
    pf.generate_renditions.push_request(id="id-1", args=["f1"], called_directly=False)
    try:
        assert pf.generate_renditions("f1") == "ok"
    finally:
        pf.generate_renditions.pop_request()


def test_giving_up_is_repeated_when_the_file_cannot_be_marked(monkeypatch, redis, failed):
    def db_down(*_a):
        raise RuntimeError("db down")

    monkeypatch.setattr(db, "mark_file_failed", db_down)
    monkeypatch.setattr(pf.generate_renditions, "retry", lambda **_kw: Retry("later"))
    redis.values[redelivery._key("id-1")] = redelivery.MAX_DELIVERIES
    with pytest.raises(Retry):
        deliver(monkeypatch, redis, pf.generate_renditions, ["f1"], _killed)
    # Still over the limit: the retry must not run the task again.
    assert redis.values[redelivery._key("id-1")] > redelivery.MAX_DELIVERIES


def test_deleted_file_is_not_marked(monkeypatch, redis, failed):
    monkeypatch.setattr(db, "fetch_file", lambda _f: None)
    redis.values[redelivery._key("id-1")] = redelivery.MAX_DELIVERIES
    assert deliver(monkeypatch, redis, pf.generate_renditions, ["f1"], _killed) == {
        "status": "gave_up"}
    assert failed == []


def test_hidden_file_stays_hidden(monkeypatch, redis, failed):
    monkeypatch.setattr(db, "mark_file_failed", lambda *_a: "hidden")
    redis.values[redelivery._key("id-1")] = redelivery.MAX_DELIVERIES
    deliver(monkeypatch, redis, pf.generate_renditions, ["f1"], _killed)
    assert failed == [("g1", "f1", "hidden")]


def test_direct_calls_are_not_counted(redis, monkeypatch):
    """backfill_web_jpeg.run_for_tenant calls run_for_gallery directly."""
    import tasks.backfill_web_jpeg as bf

    monkeypatch.setattr(bf, "_files_needing_backfill", lambda gallery_id: [])
    assert bf.run_for_gallery("g1")["ok"] == 0
    assert redis.values == {}


def test_counter_outlives_the_visibility_timeout(monkeypatch, redis):
    from app import VISIBILITY_TIMEOUT_S

    deliver(monkeypatch, redis, pf.generate_renditions, ["f1"], _killed)
    assert min(redis.ttl.values()) > 2 * VISIBILITY_TIMEOUT_S
    assert isinstance(app.tasks["tasks.process_file.generate_renditions"], redelivery.CountedTask)
