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

import pytest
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
    """Sweep over an in-memory backlog; a file leaves it when handled."""
    state = types.SimpleNamespace(backlog=[], broken=set(), handled=[], sent=[],
                                  clock=0.0, cost=1.0)

    @contextmanager
    def lock(_name):
        yield True

    def mark(file_id):
        state.handled.append(file_id)
        state.backlog.remove(file_id)
        state.clock += state.cost
        if file_id in state.broken:
            raise RuntimeError("broken")
        return "ready"

    monkeypatch.setattr(pw, "try_lock", lock)
    monkeypatch.setattr(pw, "watermark_pending",
                        lambda limit, max_attempts: state.backlog[:limit])
    monkeypatch.setattr(pw, "_mark_file", mark)
    monkeypatch.setattr(pw.time, "monotonic", lambda: state.clock)
    monkeypatch.setattr(pw.app, "send_task",
                        lambda name, **_kw: state.sent.append(name))
    return state


def test_sweep_works_through_several_batches(sweep):
    sweep.cost = 0
    sweep.backlog = [f"f{i}" for i in range(pw.SWEEP_BATCH * 2 + 1)]
    result = pw.sweep_watermarks.apply().get()
    assert result["marked"] == pw.SWEEP_BATCH * 2 + 1
    assert sweep.sent == []


def test_sweep_continues_in_a_new_task_when_time_is_up(sweep):
    sweep.cost = pw.SWEEP_BUDGET_S / 2
    sweep.backlog = ["a", "b", "c"]
    assert pw.sweep_watermarks.apply().get()["marked"] == 2
    assert sweep.sent == ["tasks.process_watermark.sweep"]


def test_sweep_stops_when_everything_fails(sweep):
    # Storage down: do not use up the attempts of the whole backlog.
    sweep.backlog = [f"f{i}" for i in range(20)]
    sweep.broken = set(sweep.backlog)
    assert pw.sweep_watermarks.apply().get()["failed"] == pw.SWEEP_MAX_ERRORS
    assert sweep.sent == []


def test_single_broken_files_do_not_stop_the_sweep(sweep):
    sweep.backlog = ["bad1", "ok1", "bad2", "ok2", "bad3", "ok3", "bad4", "ok4"]
    sweep.broken = {"bad1", "bad2", "bad3", "bad4"}
    result = pw.sweep_watermarks.apply().get()
    assert (result["marked"], result["failed"]) == (4, 4)


def test_sweep_stops_at_the_soft_time_limit(sweep, monkeypatch):
    def limit(_file_id):
        raise SoftTimeLimitExceeded()

    monkeypatch.setattr(pw, "_mark_file", limit)
    sweep.backlog = ["a", "b"]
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
