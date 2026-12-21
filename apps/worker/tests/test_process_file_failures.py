"""process_file: files that can never be processed fail once, cleanly."""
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

import psd
import tasks.process_file as pf


@pytest.fixture
def recorded(monkeypatch):
    calls: dict[str, list] = {"failed": [], "status": []}
    monkeypatch.setattr(pf, "fetch_file", lambda fid: {
        "id": fid, "gallery_id": "g1", "tenant_id": "t1", "storage_key": "k"})
    monkeypatch.setattr(pf, "mark_file_failed",
                        lambda fid, msg: calls["failed"].append((fid, msg)))
    monkeypatch.setattr(pf, "_publish_status",
                        lambda gid, fid, st, **_kw: calls["status"].append(st))
    return calls


def test_oversized_psd_fails_without_retry(monkeypatch, recorded):
    attempts = []

    def boom(_row):
        attempts.append(1)
        raise psd.PsdTooLargeError("PSD composite too large: 60000x60000")

    monkeypatch.setattr(pf, "_process", boom)
    result = pf.generate_renditions.apply(args=["f1"]).get()
    assert result == {"file_id": "f1", "status": "failed"}
    assert len(attempts) == 1
    assert recorded["failed"] == [("f1", "PSD composite too large: 60000x60000")]
    assert recorded["status"] == ["failed"]


def test_other_errors_still_retry(monkeypatch, recorded):
    attempts = []

    def boom(_row):
        attempts.append(1)
        raise RuntimeError("storage hiccup")

    monkeypatch.setattr(pf, "_process", boom)
    pf.generate_renditions.apply(args=["f1"], throw=False)
    # Eager mode runs the retries in-process: first try + max_retries.
    assert len(attempts) == 1 + pf.generate_renditions.max_retries


def test_oversized_psd_is_retried_when_it_cannot_be_marked_failed(monkeypatch, recorded):
    """If the failure cannot be recorded (DB or Redis down), the task must
    not end quietly: the file would stay in "processing" for good."""
    attempts = []

    def boom(_row):
        attempts.append(1)
        raise psd.PsdTooLargeError("PSD composite too large: 60000x60000")

    def db_down(_file_id, _msg):
        raise RuntimeError("db down")

    monkeypatch.setattr(pf, "_process", boom)
    monkeypatch.setattr(pf, "mark_file_failed", db_down)
    pf.generate_renditions.apply(args=["f1"], throw=False)
    assert len(attempts) == 1 + pf.generate_renditions.max_retries
