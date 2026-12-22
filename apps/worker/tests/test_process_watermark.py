"""process_watermark without services: one marked image per page."""
from __future__ import annotations

import os
import sys
import types
from contextlib import contextmanager

sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("S3_ENDPOINT", "http://localhost:9000")
os.environ.setdefault("S3_BUCKET", "test")
os.environ.setdefault("S3_ACCESS_KEY", "test")
os.environ.setdefault("S3_SECRET_KEY", "test")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")

import psycopg
import pytest
from boto3.exceptions import S3UploadFailedError
from botocore.exceptions import ClientError, EndpointConnectionError
from celery.exceptions import SoftTimeLimitExceeded

import tasks.process_watermark as pw


class FakeImage:
    width = height = 10

    def copy_memory(self):
        return self

    def write_to_file(self, _target):
        pass


@pytest.fixture
def stored(monkeypatch) -> list[dict]:
    """Replaces database, storage and libvips; collects the renditions."""
    out: list[dict] = []
    monkeypatch.setattr(pw, "fetch_file", lambda fid: {
        "id": fid, "gallery_id": "g1", "tenant_id": "t1", "kind": "pdf"})
    monkeypatch.setattr(pw, "_fetch_tenant_watermark", lambda _t: {
        "image_key": None, "text": "x", "tenant_name": "x"})
    monkeypatch.setattr(pw, "_find_sources", lambda _f: [(0, "s0"), (1, "s1")])
    monkeypatch.setattr(pw, "open_image", lambda *_a, **_kw: FakeImage())
    monkeypatch.setattr(pw, "_apply_watermark", lambda **_kw: FakeImage())
    monkeypatch.setattr(pw, "upload_file", lambda *_a: 1)
    monkeypatch.setattr(pw, "record_watermark_attempt", lambda _f: None)
    monkeypatch.setattr(pw, "clear_watermark_attempts", lambda _f: None)
    monkeypatch.setattr(pw, "upsert_rendition", lambda **kw: out.append(kw))
    return out


def test_marks_every_page_under_its_own_number(monkeypatch, stored):
    loaded = []
    monkeypatch.setattr(pw, "download_to_file",
                        lambda key, path: loaded.append((key, path)))
    assert pw.generate_watermark.apply(args=["f1"]).get()["status"] == "ready"
    assert [(r["kind"], r["page"]) for r in stored] == [
        ("watermarked", 0), ("watermarked", 1)]
    assert len({r["storage_key"] for r in stored}) == 2
    assert [key for key, _ in loaded] == ["s0", "s1"]
    # libvips caches loads by file name: a reused name returns page 0 again.
    assert len({path for _, path in loaded}) == 2


# --- sweep ------------------------------------------------------------------


@pytest.fixture
def sweep(monkeypatch):
    """Sweep over an in-memory backlog of (file, studio); a file leaves it
    when handled."""
    state = types.SimpleNamespace(backlog=[], errors={}, handled=[], queued=0,
                                  queries=0, clock=0.0, cost=0.0)

    @contextmanager
    def lock(_name):
        yield True

    def pending(limit, max_attempts, skip_tenants):
        state.queries += 1
        return [row for row in state.backlog if row[1] not in skip_tenants][:limit]

    def mark(file_id):
        state.handled.append(file_id)
        state.backlog = [row for row in state.backlog if row[0] != file_id]
        state.clock += state.cost
        if file_id in state.errors:
            raise state.errors[file_id]
        return "ready"

    def queue():
        state.queued += 1

    monkeypatch.setattr(pw, "try_lock", lock)
    monkeypatch.setattr(pw, "watermark_pending", pending)
    monkeypatch.setattr(pw, "_mark_file", mark)
    monkeypatch.setattr(pw.time, "monotonic", lambda: state.clock)
    monkeypatch.setattr(pw, "sweep_started", lambda: None)
    monkeypatch.setattr(pw, "queue_sweep", queue)
    return state


def _files(prefix: str, count: int, tenant: str = "t1") -> list[tuple[str, str]]:
    return [(f"{prefix}{i}", tenant) for i in range(count)]


def _fail(rows, err: Exception) -> dict:
    return {file_id: err for file_id, _tenant in rows}


def test_sweep_works_through_several_batches(sweep):
    sweep.backlog = _files("f", pw.SWEEP_BATCH * 2 + 1)
    assert pw.sweep_watermarks.apply().get()["marked"] == pw.SWEEP_BATCH * 2 + 1
    assert sweep.queued == 0


def test_sweep_asks_the_database_once_for_a_small_backlog(sweep):
    sweep.backlog = _files("f", 3)
    pw.sweep_watermarks.apply().get()
    assert sweep.queries == 1


def test_sweep_marks_a_file_once_even_if_it_is_listed_twice(sweep):
    # A PDF with a missing page and an outdated one.
    sweep.backlog = [("pdf", "t1"), ("pdf", "t1")]
    assert pw.sweep_watermarks.apply().get()["marked"] == 1


def test_sweep_continues_in_a_new_task_when_time_is_up(sweep):
    sweep.cost = pw.SWEEP_BUDGET_S / 2
    sweep.backlog = _files("f", 3)
    assert pw.sweep_watermarks.apply().get()["marked"] == 2
    assert sweep.queued == 1


def test_one_run_leaves_the_worker_slot_soon():
    # A worker with a single slot processes no uploads in the meantime.
    assert pw.SWEEP_BUDGET_S <= 60


@pytest.mark.parametrize("err", [
    EndpointConnectionError(endpoint_url="http://s3"),
    ClientError({"Error": {"Code": "SlowDown"}}, "GetObject"),
    ClientError({"Error": {"Code": "403"}}, "HeadObject"),
    S3UploadFailedError("boom"),
    psycopg.OperationalError("db down"),
], ids=["endpoint", "slow_down", "denied", "upload", "database"])
def test_sweep_stops_when_storage_or_database_is_down(sweep, err):
    # Do not use up the attempts of the whole backlog, whoever owns it.
    sweep.backlog = [(f"f{i}", f"t{i}") for i in range(20)]
    sweep.errors = _fail(sweep.backlog, err)
    assert pw.sweep_watermarks.apply().get()["failed"] == pw.SWEEP_MAX_ERRORS
    assert sweep.queued == 0


@pytest.mark.parametrize("err", [
    RuntimeError("cannot mark"),
    ClientError({"Error": {"Code": "404"}}, "HeadObject"),
], ids=["image", "missing_object"])
def test_one_studio_does_not_stop_the_sweep_for_others(sweep, err):
    # More broken files than one batch holds, all ahead of the good ones.
    bad = _files("bad", pw.SWEEP_BATCH + 5, "t1")
    good = _files("good", 4, "t2")
    sweep.errors = _fail(bad, err)
    sweep.backlog = bad + good
    result = pw.sweep_watermarks.apply().get()
    assert (result["marked"], result["failed"]) == (4, pw.SWEEP_MAX_ERRORS)


def test_single_broken_files_do_not_stop_their_studio(sweep):
    sweep.backlog = _files("f", 40)
    sweep.errors = _fail(sweep.backlog[::4], RuntimeError("broken file"))
    result = pw.sweep_watermarks.apply().get()
    assert (result["marked"], result["failed"]) == (30, 10)


def test_sweep_stops_at_the_soft_time_limit(sweep, monkeypatch):
    def limit(_file_id):
        raise SoftTimeLimitExceeded()

    monkeypatch.setattr(pw, "_mark_file", limit)
    sweep.backlog = _files("f", 2)
    with pytest.raises(SoftTimeLimitExceeded):
        pw.sweep_watermarks()


def test_retries_of_one_job_count_as_one_attempt(stored, monkeypatch):
    attempts = []
    monkeypatch.setattr(pw, "record_watermark_attempt", attempts.append)

    def broken(*_a):
        raise RuntimeError("storage hiccup")

    monkeypatch.setattr(pw, "download_to_file", broken)
    pw.generate_watermark.apply(args=["f1"], throw=False)
    assert attempts == ["f1"]


@pytest.mark.parametrize("text", [None, "", "  \n\t "])
def test_blank_text_falls_back_to_the_studio_name(stored, monkeypatch, text):
    used = []
    monkeypatch.setattr(pw, "_fetch_tenant_watermark", lambda _t: {
        "image_key": None, "text": text, "tenant_name": "Studio"})
    monkeypatch.setattr(pw, "_apply_watermark",
                        lambda text, **_kw: used.append(text) or FakeImage())
    monkeypatch.setattr(pw, "download_to_file", lambda *_a: None)
    pw.generate_watermark.apply(args=["f1"])
    assert used == ["Studio", "Studio"]
