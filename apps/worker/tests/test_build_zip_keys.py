"""
Object names of ZIP builds (tasks.build_zip).

The name used to be label + UTC second. The labels are shared: "picked" for
every ad-hoc selection, "studio_all" for the web and the original version.
Two builds of one gallery that started in the same second therefore wrote
the same object, and both rows pointed to whichever was written last.
"""
from __future__ import annotations

import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")

from tasks import build_zip

TENANT = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b"
GALLERY = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d"
ZIP_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
ZIP_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
PREFIX = f"t/{TENANT}/downloads/{GALLERY}/"


@pytest.fixture()
def uploads(monkeypatch) -> list[str]:
    """Runs _build without S3 and database; collects the object names."""
    keys: list[str] = []

    def pack(_s3, _bucket, files, out_key):
        keys.append(out_key)
        return 1, len(files)

    class FrozenClock(build_zip.datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 1, 2, 3, 4, 5, tzinfo=tz)

    monkeypatch.setattr(build_zip, "datetime", FrozenClock)
    monkeypatch.setattr(build_zip, "get_s3_client", lambda: None)
    monkeypatch.setattr(build_zip, "get_bucket", lambda: "bucket")
    monkeypatch.setattr(build_zip, "_pack_and_upload", pack)
    monkeypatch.setattr(build_zip, "_set_ready", lambda *a: True)
    monkeypatch.setattr(build_zip, "_set_ready_multipart", lambda *a: True)
    monkeypatch.setattr(build_zip, "_fetch_section_map", lambda _g: {
        "1": (0, "Trauung"), "2": (1, "Feier"),
    })
    monkeypatch.setattr(build_zip, "_fetch_files", lambda *a: [
        {"id": i, "original_filename": f"{i}.jpg", "storage_key": i, "size_bytes": 10}
        for i in ("1", "2")
    ])
    return keys


def _run(zip_id: str, *, label: str = "picked", cap: int = 1000, variant: str = "original") -> None:
    build_zip._build(
        zip_download_id=zip_id, token="t", tenant_id=TENANT, gallery_id=GALLERY,
        file_ids=None, label=label, variant=variant, part_max_bytes=cap,
    )


@pytest.mark.parametrize("cap", [1000, 10], ids=["single", "multi-part"])
def test_two_rows_built_in_the_same_second_never_share_an_object(uploads, cap):
    _run(ZIP_A, label="studio_all", cap=cap)
    _run(ZIP_B, label="studio_all", cap=cap, variant="web")
    assert len(uploads) == len(set(uploads))
    assert all(ZIP_A in k or ZIP_B in k for k in uploads)


@pytest.mark.parametrize("cap", [1000, 10], ids=["single", "multi-part"])
def test_a_rebuild_of_the_same_row_in_the_same_second_gets_a_new_object(uploads, cap):
    _run(ZIP_A, cap=cap)
    _run(ZIP_A, cap=cap)
    assert len(uploads) == len(set(uploads))


def test_names_stay_in_the_gallery_prefix_the_cleanup_deletes(uploads):
    _run(ZIP_A, cap=10)
    assert all(k.startswith(PREFIX) and k.endswith(".zip") for k in uploads)
    assert "Trauung" in uploads[0]


def test_name_fits_a_file_name_with_many_tags_and_a_long_section(uploads, monkeypatch):
    # MinIO stores each path segment as a file name: 255 bytes at most.
    monkeypatch.setattr(build_zip, "_fetch_section_map", lambda _g: {
        "1": (0, "\u5a5a" * 80), "2": (1, "Feier"),
    })
    _run(ZIP_A, label="studio_tags_" + "_".join([ZIP_B] * 20), cap=10)
    assert all(len(k.rsplit("/", 1)[1].encode()) <= 255 for k in uploads)
