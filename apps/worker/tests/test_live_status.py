"""The live event carries the status that is stored: a hidden file stays
hidden while it is processed, and an open studio tab must not show it as
visible (or failed) until the next reload."""
from __future__ import annotations

import os
import sys
import types

sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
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
import tasks.process_video as pv
from image_limits import ImageTooLargeError
from raw_decoder import RawResult

ROW = {"id": "f1", "gallery_id": "g1", "tenant_id": "t1", "storage_key": "k",
       "size_bytes": 1, "original_filename": "x"}
TASKS = [(pf, "generate_renditions"), (pr, "generate_raw_preview"),
         (pp, "generate_pdf_renditions"), (pv, "transcode_video")]


@pytest.fixture
def published(monkeypatch) -> list[str]:
    out: list[str] = []
    for mod, _task in TASKS:
        monkeypatch.setattr(mod, "fetch_file", lambda _f: ROW)
        monkeypatch.setattr(mod, "mark_file_failed", lambda *_a: "hidden")
        monkeypatch.setattr(mod, "mark_file_ready", lambda *_a, **_kw: "hidden")
        monkeypatch.setattr(mod, "_publish_status",
                            lambda _g, _f, status, **_kw: out.append(status))
    return out


@pytest.mark.parametrize("error", [RuntimeError, ImageTooLargeError])
@pytest.mark.parametrize("mod, task", TASKS, ids=["file", "raw", "pdf", "video"])
def test_failure(monkeypatch, published, mod, task, error):
    def boom(*_a, **_kw):
        raise error("boom")

    monkeypatch.setattr(mod, "_process", boom)
    getattr(mod, task).apply(args=["f1"], throw=False)
    assert set(published) == {"hidden"}


@pytest.mark.parametrize("mod", [pf, pr, pp], ids=["file", "raw", "pdf"])
def test_success(monkeypatch, published, mod):
    def download(_key, dest):
        with open(dest, "wb") as f:
            f.write(b"x")

    meta = types.SimpleNamespace(taken_at=None, original_md5=None,
                                 original_size=None, camera={}, keyword_paths=[])
    for name, value in {
        "download_to_file": download,
        "reconcile_original_size": lambda *_a: None,
        "extract_all": lambda _p: meta,
        "set_taken_at": lambda *_a: None,
        "_store_photo_meta": lambda *_a: None,
        "is_psd": lambda _p: False,
        "render_image_sizes": lambda **_kw: (10, 10),
        "decode_raw": lambda *_a: RawResult("embedded_jpeg", None, None),
        "_render_pages_to_png": lambda *_a: ["p1"],
        "set_page_count": lambda *_a: None,
        "queue_watermark": lambda _f: None,
    }.items():
        if hasattr(mod, name):
            monkeypatch.setattr(mod, name, value)
    monkeypatch.setattr(imaging, "render_image_sizes", lambda **_kw: (10, 10))
    monkeypatch.setattr(mod.app, "send_task", lambda *_a, **_kw: None)
    mod._process(ROW)
    assert published == ["hidden"]
