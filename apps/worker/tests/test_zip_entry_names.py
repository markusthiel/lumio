"""ZIP entry names built from stored file names are safe to extract.

File names come from users, including upload-link guests. Used verbatim as
ZIP entry names, "../../x", "/etc/x", "C:\\x" or control characters make
an archive that writes outside the target folder or breaks extraction
(zip slip). Every archive the worker builds goes through
ziputil.safe_entry_name().
"""
from __future__ import annotations

import io
import os
import sys
import types
import zipfile

import pytest

sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("S3_ENDPOINT", "http://localhost:9000")
os.environ.setdefault("S3_BUCKET", "test")
os.environ.setdefault("S3_ACCESS_KEY", "test")
os.environ.setdefault("S3_SECRET_KEY", "test")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")

from ziputil import MAX_ENTRY_NAME_BYTES, safe_entry_name

# Kept in sync with apps/api/src/lib/filename.test.ts.
CASES = [
    ("IMG_0001.JPG", "IMG_0001.JPG"),
    ("../../etc/passwd", "passwd"),
    ("/abs/path/photo.jpg", "photo.jpg"),
    ("C:\\Users\\x\\photo.jpg", "photo.jpg"),
    ("..\\..\\evil.exe", "evil.exe"),
    ("photos/", "photos"),
    ("C:evil.jpg", "C_evil.jpg"),
    ("a\x00b\x1fc\x7f.jpg", "abc.jpg"),
    ("line\nbreak\r.jpg", "linebreak.jpg"),
    ("photo\u202egpj.exe", "photogpj.exe"),
    ("a:b*c?<d>|e.jpg", "a_b_c__d__e.jpg"),
    ('quo"te.jpg', "quo_te.jpg"),
    ("", "file"),
    (".", "file"),
    ("..", "file"),
    ("   ", "file"),
    ("///", "file"),
    ("photo.jpg. . ", "photo.jpg"),
    ("  photo.jpg", "photo.jpg"),
    ("CON", "_CON"),
    ("con.jpg", "_con.jpg"),
    ("LPT1.tar.gz", "_LPT1.tar.gz"),
    ("CONSOLE.jpg", "CONSOLE.jpg"),
    (".hidden", ".hidden"),
    ("Grüße aus Köln – Café.jpg", "Grüße aus Köln – Café.jpg"),
    # No Unicode normalisation: macOS names may be NFD, and the Lightroom
    # plug-in matches the stored name byte for byte.
    ("Gru\u0308ße.jpg", "Gru\u0308ße.jpg"),
    ("日本語の写真.png", "日本語の写真.png"),
    ("con .jpg", "_con.jpg"),
    ("NUL .txt", "_NUL.txt"),
    ("aux. .png", "_aux.png"),
    ("CONIN$", "_CONIN$"),
    ("conout$.log", "_conout$.log"),
    ("COM\u00b9.jpg", "_COM\u00b9.jpg"),
    ("lpt\u00b3", "_lpt\u00b3"),
    ("COM10.jpg", "COM10.jpg"),
    ("x\u00a0.", "x"),
    ("x.\u00a0", "x"),
    ("\u00a0x.jpg", "x.jpg"),
    ("\ufeffphoto.jpg", "photo.jpg"),
    ("a..jpg", "a.jpg"),
    ("..jpg", "file.jpg"),
    ("photo.jp\u00a0", "photo.jp"),
    ("a.\U0001F4F7\U0001F4F7", "a.\U0001F4F7\U0001F4F7"),
]


@pytest.mark.parametrize(("raw", "expected"), CASES)
def test_safe_entry_name(raw, expected):
    assert safe_entry_name(raw) == expected


@pytest.mark.parametrize("raw", [c[0] for c in CASES] + [
    "x" * 400 + ".jpeg", "u\u0308" * 150 + ".jpg", "CON" + " " * 300 + "x.jpg",
    "a." + "x" * 400, " . . ", "a\u00a0.\u00a0.jpg",
])
def test_safe_entry_name_is_idempotent(raw):
    once = safe_entry_name(raw)
    assert safe_entry_name(once) == once


def test_extension_length_counts_code_points():
    ext = "." + "\U0001F4F7" * 10  # 11 code points, 21 UTF-16 units
    assert safe_entry_name("x" * 300 + ext).endswith(ext)


def test_nfd_name_stays_byte_identical():
    nfd = "Mu\u0308nchen Stra\u00dfe.CR3".replace("\u00df", "ss")
    assert safe_entry_name(nfd).encode("utf-8") == nfd.encode("utf-8")


def test_cut_never_leaves_a_dangling_combining_sequence():
    out = safe_entry_name("u\u0308" * 150 + ".jpg")
    stem = out[:-4]
    assert len(stem.encode("utf-8")) <= MAX_ENTRY_NAME_BYTES
    assert stem.endswith("u\u0308")


@pytest.mark.parametrize("stem", ["x" * 400, "ü" * 400, "日" * 400])
def test_long_names_are_trimmed_keeping_the_extension(stem):
    out = safe_entry_name(stem + ".jpeg")
    assert out.endswith(".jpeg")
    assert len(out.encode("utf-8")) <= MAX_ENTRY_NAME_BYTES
    assert out[:-5] == stem[: len(out) - 5]  # cut on a character boundary


def test_long_extension_is_not_treated_as_one():
    out = safe_entry_name("a." + "x" * 400)
    assert len(out.encode("utf-8")) <= MAX_ENTRY_NAME_BYTES


def test_none_becomes_a_placeholder():
    assert safe_entry_name(None) == "file"


# ---------------------------------------------------------------------------
# Archive builders
# ---------------------------------------------------------------------------

HOSTILE = [
    "../../evil.sh",
    "/etc/cron.d/evil",
    "..\\..\\Windows\\evil.exe",
    "ok.jpg",
    "sub/ok.jpg",
    "CON.jpg",
    "..",
]


def _assert_safe_names(names):
    for n in names:
        assert not n.startswith(("/", "\\"))
        assert "\\" not in n
        assert ".." not in n.split("/")
        assert all(ord(c) >= 32 for c in n)
    assert len(names) == len(set(names))


class _Body:
    def __init__(self, data: bytes):
        self._buf = io.BytesIO(data)

    def read(self, n=-1):
        return self._buf.read(n)


class _FakeS3:
    class exceptions:
        class NoSuchKey(Exception):
            pass

    def __init__(self, versions=None):
        self.uploaded: dict[str, bytes] = {}
        self._versions = versions or {}

    def get_object(self, Bucket, Key, **_kw):
        return {"Body": _Body(Key.encode()), "ContentLength": len(Key.encode())}

    def put_object(self, Bucket, Key, Body, **_kw):
        self.uploaded[Key] = Body.read()

    def list_object_versions(self, **_kw):
        return {
            "DeleteMarkers": [{"Key": k, "IsLatest": True} for k in self._versions],
            "Versions": [
                {"Key": k, "VersionId": "v1", "LastModified": 1, "Size": 1}
                for k in self._versions
            ],
            "IsTruncated": False,
        }


def test_build_zip_entries_are_sanitised_and_deduplicated():
    from tasks import build_zip

    s3 = _FakeS3()
    files = [
        {"id": str(i), "original_filename": n, "storage_key": f"k{i}", "size_bytes": 1}
        for i, n in enumerate(HOSTILE)
    ]
    build_zip._pack_and_upload(s3, "b", files, "out.zip")
    with zipfile.ZipFile(io.BytesIO(s3.uploaded["out.zip"])) as zf:
        names = zf.namelist()
    _assert_safe_names(names)
    assert names == [
        "evil.sh", "evil", "evil.exe", "ok.jpg", "ok_2.jpg", "_CON.jpg", "file",
    ]


def test_export_zip_entries_are_sanitised_and_deduplicated(monkeypatch):
    from tasks import export_zip

    s3 = _FakeS3()
    monkeypatch.setattr(export_zip, "get_s3_client", lambda: s3)
    monkeypatch.setattr(export_zip, "get_bucket", lambda: "b")
    monkeypatch.setattr(export_zip, "_fetch_gallery_meta",
                        lambda _g: {"slug": "s", "title": "../T"})
    monkeypatch.setattr(export_zip, "_fetch_sections", lambda _g: [])
    monkeypatch.setattr(export_zip, "_fetch_comments", lambda _g: [])
    monkeypatch.setattr(export_zip, "_fetch_selections", lambda _g: [])
    monkeypatch.setattr(export_zip, "_fetch_files", lambda _g: [
        {"id": str(i), "original_filename": n, "storage_key": f"k{i}",
         "mime_type": "image/jpeg", "size_bytes": 1, "kind": "image"}
        for i, n in enumerate(HOSTILE)
    ])
    captured = {}

    def fake_upload(path, key):
        with open(path, "rb") as fh:
            captured[key] = fh.read()

    monkeypatch.setattr(export_zip, "_multipart_upload", fake_upload)
    export_zip._build(tenant_id="t", gallery_id="g")
    (data,) = captured.values()
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
        import json
        meta = json.loads(zf.read("metadata.json"))
    _assert_safe_names(names)
    originals = [n for n in names if n.startswith("originals/")]
    assert originals == [
        "originals/evil.sh", "originals/evil", "originals/evil.exe",
        "originals/ok.jpg", "originals/ok (2).jpg", "originals/_CON.jpg",
        "originals/file",
    ]
    assert [f["filename_in_zip"] for f in meta["files"]] == originals
    # The raw name stays available as data.
    assert meta["files"][0]["original_filename"] == "../../evil.sh"


def test_recover_deleted_entries_are_sanitised(monkeypatch):
    from tasks import recover_deleted

    prefix = "t/t/g/g/orig/"
    keys = [prefix + "f1/..", prefix + "f2/a\\..\\..\\x.jpg", prefix + "f3/ok.jpg",
            prefix + "f4/ok.jpg"]
    s3 = _FakeS3(versions=keys)
    monkeypatch.setattr(recover_deleted, "get_s3_client", lambda: s3)
    monkeypatch.setattr(recover_deleted, "get_bucket", lambda: "b")
    captured = {}

    def fake_upload(path, key):
        with open(path, "rb") as fh:
            captured[key] = fh.read()

    monkeypatch.setattr(recover_deleted, "_multipart_upload", fake_upload)
    recover_deleted._build(tenant_id="t", gallery_id="g")
    (data,) = captured.values()
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
    _assert_safe_names(names)
    assert sorted(names) == sorted(["file", "x.jpg", "ok.jpg", "ok (2).jpg"])
