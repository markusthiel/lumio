"""process_watermark without services: one marked image per page."""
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
