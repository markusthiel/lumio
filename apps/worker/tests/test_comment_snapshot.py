"""Tests für das Zeichnen der Markierungen ins Mail-Vorschaubild."""
from __future__ import annotations

import io
import os
import sys
import types

from PIL import Image

sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")
os.environ.setdefault("DATABASE_URL", "postgresql://test@localhost/test")

from tasks.render_comment_snapshot import draw_strokes, fit, to_jpeg


def _gray(w=400, h=300):
    return Image.new("RGB", (w, h), (128, 128, 128))


def _is_red(px):
    r, g, b = px[:3]
    return r > 180 and g < 120 and b < 120


def test_freehand_is_drawn_where_the_points_are():
    out = draw_strokes(_gray(), [
        {"kind": "freehand", "color": "red", "points": [[0.1, 0.5], [0.9, 0.5]]},
    ])
    assert out.size == (400, 300)
    assert _is_red(out.getpixel((200, 150)))
    # weit weg vom Strich bleibt das Bild unverändert
    assert out.getpixel((200, 20)) == (128, 128, 128)


def test_arrow_has_line_and_head():
    out = draw_strokes(_gray(), [
        {"kind": "arrow", "color": "green", "from": [0.1, 0.5], "to": [0.8, 0.5]},
    ])
    r, g, _b = out.getpixel((150, 150))
    assert g > 150 and r < 120
    # Pfeilspitze ist breiter als die Linie
    r, g, _b = out.getpixel((308, 154))
    assert g > 120


def test_garbage_strokes_are_ignored():
    out = draw_strokes(_gray(), [
        None,
        {"kind": "freehand", "points": [[0.5, 0.5]]},
        {"kind": "arrow", "from": "x", "to": [0.2, 0.2]},
        {"kind": "freehand", "color": "pink", "points": [["a", 1], [float("nan"), 0]]},
        {"kind": "unknown"},
    ])
    assert out.getpixel((200, 150)) == (128, 128, 128)


def test_out_of_range_points_are_clamped():
    out = draw_strokes(_gray(), [
        {"kind": "freehand", "color": "red", "points": [[-1, 0.5], [2, 0.5]]},
    ])
    assert _is_red(out.getpixel((5, 150)))


def test_fit_and_jpeg():
    img = fit(Image.new("RGB", (4000, 2000)), 1200)
    assert img.size == (1200, 600)
    data = to_jpeg(img)
    assert Image.open(io.BytesIO(data)).format == "JPEG"


# ---------------------------------------------------------------------------
# Video frame: ffmpeg input hardening
# ---------------------------------------------------------------------------

class _FakeS3:
    def __init__(self, url):
        self.url = url

    def generate_presigned_url(self, *_a, **_kw):
        return self.url


def _patch_frame_sources(monkeypatch, *, rendition, url, calls):
    import tasks.render_comment_snapshot as snap

    monkeypatch.setattr(snap, "_rendition_key", lambda _fid, kinds: (
        rendition if "video_mp4" in kinds else None))
    monkeypatch.setattr(snap.storage, "get_s3_client", lambda: _FakeS3(url))
    monkeypatch.setattr(snap.storage, "get_bucket", lambda: "bucket")

    def fake_run(cmd, **_kw):
        calls.append(cmd)
        out = cmd[-1]
        Image.new("RGB", (64, 48), (10, 20, 30)).save(out, format="JPEG")

    monkeypatch.setattr(snap.subprocess, "run", fake_run)
    return snap


def _opts_before_input(cmd):
    i = cmd.index("-i")
    pre = cmd[:i]
    return {pre[k]: pre[k + 1] for k in range(len(pre) - 1) if pre[k].startswith("-")}


def test_video_frame_restricts_protocols_and_demuxer(monkeypatch, tmp_path):
    calls = []
    snap = _patch_frame_sources(
        monkeypatch, rendition="t/r/video_mp4.mp4",
        url="https://s3.example/b/t/r/video_mp4.mp4?X-Amz-Signature=x",
        calls=calls,
    )
    frame = snap._video_frame("f1", 2.5, str(tmp_path))
    assert frame is not None
    (cmd,) = calls
    opts = _opts_before_input(cmd)
    assert opts["-protocol_whitelist"] == "https,tls,tcp"
    assert opts["-format_whitelist"].split(",")[0] == "mov"
    assert "hls" not in opts["-format_whitelist"]
    assert "-ss" in opts


def test_video_frame_follows_an_http_storage_endpoint(monkeypatch, tmp_path):
    calls = []
    snap = _patch_frame_sources(
        monkeypatch, rendition="t/r/video_mp4.mp4",
        url="http://minio:9000/b/t/r/video_mp4.mp4?X-Amz-Signature=x",
        calls=calls,
    )
    snap._video_frame("f1", 0, str(tmp_path))
    assert _opts_before_input(calls[0])["-protocol_whitelist"] == "http,tcp"


def test_video_frame_never_reads_the_untrusted_original(monkeypatch, tmp_path):
    """Without a web MP4 there is no frame: the original upload may be a
    playlist that pulls other URLs, so it is never handed to ffmpeg."""
    calls = []
    snap = _patch_frame_sources(
        monkeypatch, rendition=None,
        url="https://s3.example/b/t/o/original.mov?X-Amz-Signature=x",
        calls=calls,
    )
    assert snap._video_frame("f1", 1.0, str(tmp_path)) is None
    assert calls == []
