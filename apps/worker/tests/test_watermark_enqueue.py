"""Every file that becomes ready is watermarked when a gallery asks for it.

The API only queues files that are already ready when the watermark is
switched on. Files uploaded or finished later were never marked, so the
processing tasks have to queue the job themselves.
"""
from __future__ import annotations

import os
import sys
import types

sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("S3_ENDPOINT", "http://localhost:9000")
os.environ.setdefault("S3_BUCKET", "test")
os.environ.setdefault("S3_ACCESS_KEY", "test")
os.environ.setdefault("S3_SECRET_KEY", "test")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")

import pytest

import imaging
import tasks.process_file as pf
import tasks.process_pdf as pp
import tasks.process_raw as pr
import watermark_queue

ROW = {"id": "f1", "gallery_id": "g1", "tenant_id": "t1", "storage_key": "k"}
WATERMARK_TASK = "tasks.process_watermark.generate"


@pytest.fixture
def steps(monkeypatch) -> list[tuple]:
    """Order of the DB commit, the flag lookup and the queued tasks."""
    out: list[tuple] = []
    meta = types.SimpleNamespace(taken_at=None, original_md5=None,
                                 original_size=None, camera={}, keyword_paths=[])

    def download(_key, dest):
        with open(dest, "wb") as f:
            f.write(b"x")

    def render(**_kw):
        return (10, 10)

    for mod in (pf, pr, pp):
        monkeypatch.setattr(mod, "download_to_file", download)
        monkeypatch.setattr(mod, "reconcile_original_size", lambda *_a: None)
        monkeypatch.setattr(mod, "mark_file_ready",
                            lambda *_a, **_kw: out.append(("ready",)))
        monkeypatch.setattr(mod, "_publish_status", lambda *_a, **_kw: None)
    for mod in (pf, pr):
        monkeypatch.setattr(mod, "extract_all", lambda _p: meta)
        monkeypatch.setattr(mod, "set_taken_at", lambda *_a: None)
        monkeypatch.setattr(mod, "_store_photo_meta", lambda *_a: None)
    monkeypatch.setattr(pf, "is_psd", lambda _p: False)
    monkeypatch.setattr(pf, "render_image_sizes", render)
    monkeypatch.setattr(pp, "render_image_sizes", render)
    monkeypatch.setattr(imaging, "render_image_sizes", render)
    monkeypatch.setattr(pr, "_extract_or_demosaic", lambda *_a: "embedded_jpeg")
    monkeypatch.setattr(pr, "_read_sensor_size", lambda _p: (None, None))
    monkeypatch.setattr(pp, "_render_pages_to_png", lambda *_a: ["p1", "p2"])
    monkeypatch.setattr(pp, "set_page_count", lambda *_a: None)

    def wanted(file_id):
        out.append(("flag", file_id))
        return True

    monkeypatch.setattr(watermark_queue, "watermark_wanted", wanted)
    monkeypatch.setattr(watermark_queue.app, "send_task",
                        lambda name, args=None, **_kw: out.append((name, args)))
    return out


@pytest.mark.parametrize("module", [pf, pr, pp], ids=["file", "raw", "pdf"])
def test_ready_file_is_queued_after_the_commit(steps, module):
    module._process(ROW)
    # The flag is read after the ready commit: either the settings change
    # sees the ready file, or this lookup sees the flag.
    assert [s for s in steps if s[0] in ("ready", "flag", WATERMARK_TASK)] == [
        ("ready",), ("flag", "f1"), (WATERMARK_TASK, ["f1"]),
    ]


def test_nothing_is_queued_without_a_watermark(steps, monkeypatch):
    monkeypatch.setattr(watermark_queue, "watermark_wanted", lambda _f: False)
    pf._process(ROW)
    assert WATERMARK_TASK not in [s[0] for s in steps]


def test_queue_error_does_not_fail_the_file(steps, monkeypatch):
    def down(_file_id):
        raise RuntimeError("db down")

    monkeypatch.setattr(watermark_queue, "watermark_wanted", down)
    pp._process(ROW)
    assert ("ready",) in steps


class FakeRedis:
    def __init__(self) -> None:
        self.keys: dict[str, int] = {}

    def set(self, key, _value, nx, ex):
        assert nx
        if key in self.keys:
            return None
        self.keys[key] = ex
        return True

    def delete(self, key):
        self.keys.pop(key, None)


@pytest.fixture
def broker(monkeypatch):
    fake = FakeRedis()
    monkeypatch.setattr(watermark_queue, "_redis", lambda: fake)
    sent = []
    monkeypatch.setattr(watermark_queue.app, "send_task",
                        lambda name, **kw: sent.append((name, kw)))
    return fake, sent


def test_only_one_sweep_waits_in_the_queue(broker):
    """The periodic trigger and a sweep that continues both queue one. If
    both got through, each would continue on its own, one more every 10
    minutes."""
    fake, sent = broker
    watermark_queue.queue_sweep()
    watermark_queue.queue_sweep()
    assert [name for name, _ in sent] == ["tasks.process_watermark.sweep"]
    # The marker never outlives the message, and never blocks for good.
    assert sent[0][1]["expires"] == fake.keys[watermark_queue.SWEEP_QUEUED_KEY]

    watermark_queue.sweep_started()
    watermark_queue.queue_sweep()
    assert len(sent) == 2


def test_failed_send_does_not_block_the_next_sweep(broker, monkeypatch):
    fake, _sent = broker

    def down(*_a, **_kw):
        raise RuntimeError("broker down")

    monkeypatch.setattr(watermark_queue.app, "send_task", down)
    with pytest.raises(RuntimeError):
        watermark_queue.queue_sweep()
    assert fake.keys == {}
