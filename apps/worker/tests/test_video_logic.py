"""
Tests für die rein-funktionalen Teile der Worker-Tasks.

Wir mocken die nativen Imports (pyvips, rawpy) auf Modul-Ebene, damit
die Tests in CI auch ohne installierte System-Bibliotheken laufen
(beim normalen Import würden sie sofort scheitern).
"""
from __future__ import annotations

import os
import sys
import types

import pytest


# Stub für native deps anlegen, BEVOR irgendwas aus tasks.process_video importiert
sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))

# Env-Vars, die `storage.py` beim Import erwartet
os.environ.setdefault("S3_ENDPOINT", "http://localhost:9000")
os.environ.setdefault("S3_BUCKET", "test")
os.environ.setdefault("S3_ACCESS_KEY", "test")
os.environ.setdefault("S3_SECRET_KEY", "test")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")


# -----------------------------------------------------------------------------
# kbps-Parser
# -----------------------------------------------------------------------------
def test_kbps_to_int_strips_suffix():
    from tasks.process_video import _kbps_to_int
    assert _kbps_to_int("2500k") == 2500
    assert _kbps_to_int("96k") == 96
    assert _kbps_to_int("5000K") == 5000


# -----------------------------------------------------------------------------
# HLS-Variant-Auswahl: nichts upscalen, mindestens eine Variante zurückgeben
# -----------------------------------------------------------------------------
def test_hls_variant_selection_fhd():
    from tasks.process_video import HLS_VARIANTS
    chosen = [v for v in HLS_VARIANTS if v[0] <= 1080]
    assert [v[0] for v in chosen] == [480, 720, 1080]


def test_hls_variant_selection_hd():
    from tasks.process_video import HLS_VARIANTS
    chosen = [v for v in HLS_VARIANTS if v[0] <= 720]
    assert [v[0] for v in chosen] == [480, 720]


def test_hls_variant_selection_low_source():
    """Bei sehr kleinem Quellvideo (z.B. 360p) gibt's keine passende
    Variante — _make_hls fällt dann auf die 480p-Variante zurück. Das
    testen wir indirekt indem wir die Filterung allein anschauen."""
    from tasks.process_video import HLS_VARIANTS
    source_height = 360
    chosen = [v for v in HLS_VARIANTS if v[0] <= source_height]
    assert chosen == []  # leer → triggert den Fallback in _make_hls


# -----------------------------------------------------------------------------
# Rendition-Key-Generation (muss exakt zur API matchen)
# -----------------------------------------------------------------------------
def test_rendition_key_format():
    from storage import rendition_key
    key = rendition_key(
        tenant_id="t1",
        gallery_id="g1",
        file_id="f1",
        kind="thumb",
        extension="webp",
    )
    assert key == "t/t1/g/g1/r/f1/thumb.webp"


def test_rendition_key_hls_master():
    """Konsistenz-Check: das HLS-Upload-Layout muss mit dem API-Helper
    übereinstimmen (master.m3u8 unter .../r/<fileId>/hls/master.m3u8)."""
    from storage import rendition_key
    # process_video baut den Pfad selbst (nicht über rendition_key), deshalb
    # verifizieren wir hier nur das Standard-Schema. Der HLS-Pfad in
    # _upload_hls_tree ist: t/<tenant>/g/<gallery>/r/<file>/hls/master.m3u8 —
    # gleicher Präfix wie hier ohne Extension-Suffix.
    base = rendition_key("t1", "g1", "f1", "hls", "m3u8")
    assert base.startswith("t/t1/g/g1/r/f1/")


# -----------------------------------------------------------------------------
# HLS-Filter: Pixelformat pro Encoder (#75, 10-bit-HEVC-Quellen)
# -----------------------------------------------------------------------------
@pytest.mark.parametrize("encoder", ["software", "nvenc"])
def test_hls_filter_forces_8bit_yuv420p(encoder):
    from tasks.process_video import _hls_filter_complex
    fc = _hls_filter_complex([480, 720, 1080], encoder)
    assert fc.startswith("[0:v]split=3[v0][v1][v2];")
    for i, h in enumerate([480, 720, 1080]):
        assert f"[v{i}]scale=-2:{h},format=yuv420p[v{i}out]" in fc
    assert not fc.endswith(";")


def test_hls_filter_qsv_uses_nv12():
    from tasks.process_video import _hls_filter_complex
    fc = _hls_filter_complex([720], "qsv")
    assert fc == "[0:v]split=1[v0];[v0]scale=-2:720,format=nv12[v0out]"


def test_hls_filter_vaapi_uploads_nv12():
    from tasks.process_video import _hls_filter_complex
    fc = _hls_filter_complex([1080], "vaapi")
    assert "[v0]format=nv12,hwupload,scale_vaapi=-2:1080[v0out]" in fc


# -----------------------------------------------------------------------------
# Render device: the worker runs unprivileged. A /dev/dri device it cannot
# open (host render group not added) must mean software, not a failed video.
# -----------------------------------------------------------------------------
@pytest.fixture()
def render_device(monkeypatch, tmp_path):
    import encoder_profile
    dev = tmp_path / "renderD128"
    dev.touch()
    monkeypatch.setattr(encoder_profile, "RENDER_DEVICE", dev)
    monkeypatch.setattr(encoder_profile, "_render_access_warned", False)
    monkeypatch.setattr(encoder_profile, "_available_encoders",
                        {"vaapi", "qsv", "software"})
    monkeypatch.setattr(encoder_profile, "_nvidia_device_present", lambda: False)
    return dev


def test_render_device_usable(render_device, monkeypatch):
    import encoder_profile
    monkeypatch.setattr(encoder_profile.os, "access", lambda p, m: True)
    monkeypatch.setenv("LUMIO_HW_ENCODER", "vaapi")
    assert encoder_profile.select_encoder() == "vaapi"


@pytest.mark.parametrize("requested", ["vaapi", "qsv", "auto"])
def test_inaccessible_render_device_falls_back_to_software(
        render_device, monkeypatch, requested):
    import encoder_profile
    monkeypatch.setattr(encoder_profile.os, "access", lambda p, m: False)
    monkeypatch.setenv("LUMIO_HW_ENCODER", requested)
    assert encoder_profile.select_encoder() == "software"


def test_missing_render_device(render_device, monkeypatch):
    import encoder_profile
    render_device.unlink()
    monkeypatch.setenv("LUMIO_HW_ENCODER", "auto")
    assert encoder_profile.select_encoder() == "software"


def test_stderr_tail_picks_last_non_empty_lines():
    from tasks.process_video import _stderr_tail
    err = "x264 [error]: main profile doesn't support a bit depth of 10\n\nError initializing output stream 0:0\n"
    assert _stderr_tail(err) == "Error initializing output stream 0:0"
    assert _stderr_tail(err, lines=2).startswith("x264 [error]")
    assert _stderr_tail(None) == ""


# -----------------------------------------------------------------------------
# Time limits and timeouts: a hung ffmpeg must not hold a worker slot forever,
# and a long task must not be redelivered to a second worker while it runs.
# -----------------------------------------------------------------------------
def test_task_time_limits_keep_their_order():
    from app import task_time_limits
    soft, hard, visibility = task_time_limits(14400)
    assert soft == 14400
    # Hard limit after the soft one, so the task can still mark its file as
    # failed; visibility timeout after both, or Redis redelivers the task
    # while it is still running.
    assert soft < hard < visibility


def test_task_time_limits_clamp_nonsense_values():
    from app import task_time_limits
    soft, hard, visibility = task_time_limits(0)
    assert soft == 60
    assert soft < hard < visibility


def test_celery_config_applies_the_limits():
    from app import (
        TASK_SOFT_TIME_LIMIT_S,
        TASK_TIME_LIMIT_S,
        VISIBILITY_TIMEOUT_S,
        app,
    )
    assert app.conf.task_soft_time_limit == TASK_SOFT_TIME_LIMIT_S
    assert app.conf.task_time_limit == TASK_TIME_LIMIT_S
    visibility = app.conf.broker_transport_options["visibility_timeout"]
    assert visibility == VISIBILITY_TIMEOUT_S
    assert visibility > app.conf.task_time_limit


def test_run_ffmpeg_stops_a_hung_process():
    import subprocess
    import time

    from tasks.process_video import _run_ffmpeg
    start = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        _run_ffmpeg(["sleep", "30"], timeout=0.5)
    assert time.monotonic() - start < 10


def test_timeout_message_names_the_program():
    import subprocess

    from celery.exceptions import SoftTimeLimitExceeded

    from tasks.process_video import _timeout_message
    err = subprocess.TimeoutExpired(["/usr/bin/ffmpeg", "-i", "x"], 10800)
    assert _timeout_message(err) == "ffmpeg timed out after 10800 s"
    assert "time limit" in _timeout_message(SoftTimeLimitExceeded())


@pytest.mark.parametrize("kind", ["ffmpeg_timeout", "soft_time_limit"])
def test_transcode_timeout_marks_failed_without_retry(monkeypatch, kind):
    import subprocess

    from celery.exceptions import SoftTimeLimitExceeded

    from tasks import process_video as pv

    failed: list[tuple[str, str]] = []
    published: list[tuple] = []
    monkeypatch.setattr(pv, "fetch_file",
                        lambda fid: {"id": fid, "gallery_id": "g1"})
    if kind == "ffmpeg_timeout":
        exc: Exception = subprocess.TimeoutExpired(["ffmpeg"], 5)
    else:
        exc = SoftTimeLimitExceeded()

    def _boom(_row):
        raise exc
    monkeypatch.setattr(pv, "_process", _boom)
    monkeypatch.setattr(pv, "mark_file_failed",
                        lambda fid, msg: failed.append((fid, msg)))
    monkeypatch.setattr(pv, "_publish_status",
                        lambda *a, **k: published.append(a))

    def _no_retry(*_a, **_k):
        raise AssertionError("a timed-out transcode must not be retried")
    monkeypatch.setattr(pv.transcode_video, "retry", _no_retry)

    with pytest.raises(type(exc)):
        pv.transcode_video("f1")
    assert len(failed) == 1 and failed[0][0] == "f1"
    assert "time" in failed[0][1]
    assert published == [("g1", "f1", "failed")]
