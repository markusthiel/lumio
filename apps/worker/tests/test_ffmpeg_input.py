"""Every ffmpeg/ffprobe input in the worker carries the protocol and demuxer
whitelists from ffmpeg_input.py.

Checked twice: statically (no module may build "-i <input>" itself or hand
ffprobe a bare path) and on the real commands of the call sites.
"""
from __future__ import annotations

import ast
import os
import shutil
import subprocess
import sys
import types
from pathlib import Path

import pytest

sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("S3_ENDPOINT", "http://localhost:9000")
os.environ.setdefault("S3_BUCKET", "test")
os.environ.setdefault("S3_ACCESS_KEY", "test")
os.environ.setdefault("S3_SECRET_KEY", "test")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")

import ffmpeg_input

WORKER = Path(__file__).resolve().parent.parent
HELPERS = {"local_input_args", "remote_input_args"}


def _worker_modules() -> list[Path]:
    skip = {"tests", ".venv", "venv"}
    return [
        p for p in WORKER.rglob("*.py")
        if not skip.intersection(p.relative_to(WORKER).parts)
        and p.name != "ffmpeg_input.py"
    ]


def _is_helper_call(node: ast.AST) -> bool:
    if not isinstance(node, ast.Call):
        return False
    f = node.func
    name = f.attr if isinstance(f, ast.Attribute) else getattr(f, "id", None)
    return name in HELPERS


# ---------------------------------------------------------------------------
# Static scan
# ---------------------------------------------------------------------------

def test_no_module_passes_dash_i_itself():
    offenders = []
    for path in _worker_modules():
        tree = ast.parse(path.read_text(), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and node.value == "-i":
                offenders.append(f"{path.relative_to(WORKER)}:{node.lineno}")
    assert offenders == [], f"build ffmpeg inputs via ffmpeg_input: {offenders}"


def test_every_ffprobe_call_uses_the_helper():
    offenders = []
    for path in _worker_modules():
        tree = ast.parse(path.read_text(), filename=str(path))
        for node in ast.walk(tree):
            if not isinstance(node, ast.List) or not node.elts:
                continue
            first = node.elts[0]
            if not (isinstance(first, ast.Constant) and first.value == "ffprobe"):
                continue
            if not any(isinstance(e, ast.Starred) and _is_helper_call(e.value)
                       for e in node.elts):
                offenders.append(f"{path.relative_to(WORKER)}:{node.lineno}")
    assert offenders == [], f"ffprobe without whitelists: {offenders}"


def test_every_ffmpeg_command_with_an_input_uses_the_helper():
    """A function that starts ffmpeg must call a helper, unless the command
    has no input at all (e.g. `ffmpeg -encoders`)."""
    offenders = []
    for path in _worker_modules():
        tree = ast.parse(path.read_text(), filename=str(path))
        for fn in ast.walk(tree):
            if not isinstance(fn, ast.FunctionDef | ast.AsyncFunctionDef):
                continue
            starts_ffmpeg = any(
                isinstance(n, ast.List) and n.elts
                and isinstance(n.elts[0], ast.Constant)
                and n.elts[0].value == "ffmpeg"
                and not any(isinstance(e, ast.Constant) and e.value == "-encoders"
                            for e in n.elts)
                for n in ast.walk(fn)
            )
            if starts_ffmpeg and not any(_is_helper_call(n) for n in ast.walk(fn)):
                offenders.append(f"{path.relative_to(WORKER)}:{fn.lineno} {fn.name}")
    assert offenders == [], f"ffmpeg without whitelists: {offenders}"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def test_local_input_args_whitelist_protocols_and_demuxers():
    args = ffmpeg_input.local_input_args(Path("/tmp/x/source"))
    assert args[-2:] == ["-i", "/tmp/x/source"]
    opts = dict(zip(args[0:-2:2], args[1:-2:2], strict=True))
    assert opts["-protocol_whitelist"] == "file"
    demuxers = opts["-format_whitelist"].split(",")
    for bad in ("hls", "concat", "image2", "applehttp", "tty", "lavfi"):
        assert bad not in demuxers
    for good in ("mov", "matroska", "avi", "asf", "mpegts"):
        assert good in demuxers


@pytest.mark.parametrize(("url", "protocols"), [
    ("https://s3.example/b/k?X-Amz-Signature=1", "https,tls,tcp"),
    ("http://minio:9000/b/k?X-Amz-Signature=1", "http,tcp"),
])
def test_remote_input_args_only_allow_the_urls_own_scheme(url, protocols):
    args = ffmpeg_input.remote_input_args(url, formats=ffmpeg_input.MP4_FORMATS)
    assert args == ["-protocol_whitelist", protocols,
                    "-format_whitelist", ffmpeg_input.MP4_FORMATS,
                    "-max_pixels", str(ffmpeg_input.MAX_VIDEO_PIXELS), "-i", url]


@pytest.mark.parametrize("url", ["file:///etc/passwd", "concat:a|b", "rtmp://x/y", "/etc/passwd"])
def test_remote_input_args_reject_other_schemes(url):
    with pytest.raises(ValueError):
        ffmpeg_input.remote_input_args(url, formats=ffmpeg_input.MP4_FORMATS)


# ---------------------------------------------------------------------------
# Real ffmpeg (skipped where it is not installed)
# ---------------------------------------------------------------------------

needs_ffmpeg = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="ffmpeg/ffprobe not installed",
)


def _probe_ok(path: Path) -> bool:
    proc = subprocess.run(
        ["ffprobe", "-v", "error", *ffmpeg_input.local_input_args(path),
         "-show_entries", "format=format_name", "-of", "csv=p=0"],
        capture_output=True, text=True, check=False, timeout=60,
    )
    return proc.returncode == 0


@needs_ffmpeg
def test_real_ffmpeg_opens_a_video_but_refuses_playlists(tmp_path):
    video = tmp_path / "clip.mp4"
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi",
         "-i", "testsrc=size=64x48:rate=5", "-t", "1", "-pix_fmt", "yuv420p",
         str(video)],
        check=True, timeout=60,
    )
    # The worker stores uploads as "source" without extension.
    source = tmp_path / "source"
    source.write_bytes(video.read_bytes())
    assert _probe_ok(source)

    hls = tmp_path / "playlist"
    hls.write_text("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1.0,\n"
                   f"{video}\n#EXT-X-ENDLIST\n")
    concat = tmp_path / "list"
    concat.write_text(f"ffconcat version 1.0\nfile '{video}'\n")
    assert not _probe_ok(hls)
    assert not _probe_ok(concat)


@needs_ffmpeg
def test_real_poster_and_sprite_still_work(tmp_path):
    from tasks.process_video import _make_poster, _make_sprite, _probe

    src = tmp_path / "source"
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi",
         "-i", "testsrc=size=320x240:rate=10", "-t", "3", "-pix_fmt", "yuv420p",
         "-f", "mov", str(src)],
        check=True, timeout=60,
    )
    info = _probe(src)
    assert (info["width"], info["height"]) == (320, 240)
    _make_poster(src, tmp_path / "poster.jpg", timestamp_s=1.0)
    assert (tmp_path / "poster.jpg").stat().st_size > 0
    meta = _make_sprite(src, tmp_path / "sprite.jpg", info["duration_s"])
    assert meta is not None
    assert meta["tileHeight"] > 0


def test_uploaded_video_formats_cover_mpeg_elementary_streams():
    """The API routes any video/* upload to the video pipeline; an MPEG
    video elementary stream (.m2v, video/mpeg) uses the mpegvideo demuxer."""
    import ffmpeg_input

    assert "mpegvideo" in ffmpeg_input.UPLOADED_VIDEO_FORMATS.split(",")
