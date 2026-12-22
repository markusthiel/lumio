"""Images are refused from their header when decoding them would need too
much memory, with an error that no task retries.

A few kilobytes can declare hundreds of megapixels, and several decoders
hold the whole picture in memory (interlaced PNG, WebP, GIF, HEIF,
progressive JPEG). The tests with a fake pyvips run anywhere; the ones at
the end use the real libraries.
"""
from __future__ import annotations

import os
import subprocess
import types
from contextlib import contextmanager
from pathlib import Path

import pytest

os.environ.setdefault("S3_ENDPOINT", "http://localhost:9000")
os.environ.setdefault("S3_BUCKET", "test")
os.environ.setdefault("S3_ACCESS_KEY", "test")
os.environ.setdefault("S3_SECRET_KEY", "test")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")

import error_codes
import ffmpeg_input
import imaging
import psd
import tasks.process_appearance_asset as pa
import tasks.process_file as pf
import tasks.process_pdf as pp
import tasks.process_raw as pr
import tasks.process_video as pv
import tasks.process_watermark as pw
import tasks.render_print_item as ri
from image_limits import MAX_IMAGE_PIXELS, ImageTooLargeError, check_image_size

# ---------------------------------------------------------------------------
# The limit itself
# ---------------------------------------------------------------------------


def _header(width, height, bands=3, fmt="uchar"):
    return types.SimpleNamespace(width=width, height=height, bands=bands, format=fmt)


@pytest.fixture
def header(monkeypatch):
    """Makes libvips report the given header for every image."""
    def install(image):
        fake = types.SimpleNamespace(Image=types.SimpleNamespace(
            new_from_file=lambda *_a, **_k: image,
            new_from_buffer=lambda *_a, **_k: image))
        monkeypatch.setattr(imaging, "vips", lambda: fake)
    return install


def _open_both(tmp_path):
    path = tmp_path / "upload"
    path.write_bytes(b"\x89PNG" + b"\0" * 32)
    return (lambda: imaging.open_image(path),
            lambda: imaging.open_image_buffer(path.read_bytes()))


def test_limit_matches_the_psd_limit():
    assert MAX_IMAGE_PIXELS == psd.PSD_MAX_PIXELS == 250_000_000


@pytest.mark.parametrize("image", [
    _header(20_000, 20_000),                 # 400 MP
    _header(250_000_001, 1, bands=1),        # one pixel over
    _header(15_000, 15_000, 4, "float"),     # 225 MP at 16 bytes per pixel
    _header(10_000, 10_000, 64),             # few pixels, many channels
    _header(15_000, 15_000, 4, "unheard-of"),
])
def test_too_large_images_are_refused_by_both_openers(header, tmp_path, image):
    header(image)
    for opener in _open_both(tmp_path):
        with pytest.raises(ImageTooLargeError):
            opener()


@pytest.mark.parametrize("image", [
    _header(8_192, 5_464),                   # 45 MP camera
    _header(14_204, 10_652, 3, "ushort"),    # 151 MP, 16 bit
    _header(25_000, 10_000, 4, "ushort"),    # exactly 250 MP, 16-bit RGBA
    _header(9_000, 9_000, 3, "float"),       # 81 MP HDR TIFF
])
def test_photos_up_to_the_limit_open(header, tmp_path, image):
    header(image)
    for opener in _open_both(tmp_path):
        assert opener() is image


# ---------------------------------------------------------------------------
# Every task that opens an image fails once, with the code
# ---------------------------------------------------------------------------

FILE_TASKS = [
    pytest.param(pf, pf.generate_renditions, id="file"),
    pytest.param(pr, pr.generate_raw_preview, id="raw"),
    pytest.param(pp, pp.generate_pdf_renditions, id="pdf"),
    pytest.param(pv, pv.transcode_video, id="video"),
]


@pytest.fixture
def file_task(monkeypatch):
    def install(module, error, *, db_down=False):
        calls = types.SimpleNamespace(attempts=0, failed=[], status=[])

        def process(_row):
            calls.attempts += 1
            raise error

        def mark(_file_id, message):
            if db_down:
                raise RuntimeError("db down")
            calls.failed.append(message)

        monkeypatch.setattr(module, "fetch_file", lambda fid: {
            "id": fid, "gallery_id": "g1", "tenant_id": "t1", "storage_key": "k"})
        monkeypatch.setattr(module, "_process", process)
        monkeypatch.setattr(module, "mark_file_failed", mark)
        monkeypatch.setattr(module, "_publish_status",
                            lambda _g, _f, st, **_kw: calls.status.append(st))
        return calls
    return install


@pytest.mark.parametrize(("module", "task"), FILE_TASKS)
def test_file_task_fails_once_with_the_code(file_task, module, task):
    calls = file_task(module, ImageTooLargeError("20000x20000"))
    result = task.apply(args=["f1"]).get()
    assert result == {"file_id": "f1", "status": "failed"}
    assert calls.attempts == 1
    assert calls.failed == [error_codes.IMAGE_TOO_LARGE]
    assert calls.status == ["failed"]


@pytest.mark.parametrize(("module", "task"), FILE_TASKS)
def test_file_task_retries_when_the_failure_cannot_be_recorded(file_task, module, task):
    calls = file_task(module, ImageTooLargeError("20000x20000"), db_down=True)
    task.apply(args=["f1"], throw=False)
    assert calls.attempts == 1 + task.max_retries


@pytest.mark.parametrize(("module", "task"), FILE_TASKS)
def test_other_errors_keep_their_text_and_retries(file_task, module, task):
    calls = file_task(module, RuntimeError("storage hiccup"))
    task.apply(args=["f1"], throw=False)
    assert calls.attempts == 1 + task.max_retries
    assert set(calls.failed) == {"storage hiccup"}


def test_too_large_logo_falls_back_to_the_text_watermark(monkeypatch):
    def open_image(*_a, **_kw):
        raise ImageTooLargeError("20000x20000")

    monkeypatch.setattr(pw, "open_image", open_image)
    assert pw._load_logo("logo.png", img=None) is None


class _Db:
    """db.get_conn() stand-in: returns `rows`, records other statements."""

    def __init__(self, rows):
        self.rows, self.writes = rows, []

    @contextmanager
    def get_conn(self):
        yield self

    @contextmanager
    def cursor(self):
        yield self

    def execute(self, sql, params=()):
        if not sql.lstrip().startswith("SELECT"):
            self.writes.append((sql, params))
        return self

    def fetchall(self):
        return self.rows

    def fetchone(self):
        return self.rows[0]

    def commit(self):
        pass


def test_known_pixels_raise_the_limit_to_that_size_only():
    check_image_size(20_000, 15_000, 3, 1, known_pixels=300_000_000)
    with pytest.raises(ImageTooLargeError):
        check_image_size(20_000, 15_001, 3, 1, known_pixels=300_000_000)
    # Up to 32-bit float RGBA, also below the general pixel limit.
    check_image_size(20_000, 15_000, 4, 4, known_pixels=300_000_000)
    check_image_size(16_000, 13_000, 3, 4, known_pixels=208_000_000)
    with pytest.raises(ImageTooLargeError):
        check_image_size(16_000, 13_000, 3, 4)
    with pytest.raises(ImageTooLargeError):  # more memory per pixel
        check_image_size(16_000, 13_000, 4, 8, known_pixels=208_000_000)
    check_image_size(20_000, 12_500, 3, 1, known_pixels=1)  # never lowers it


@pytest.mark.parametrize(("row", "known"), [
    ({}, 300_000_000),
    ({"kind": "heic"}, 300_000_000),
    ({"status": "hidden"}, 300_000_000),  # hidden by the studio after the sale
    ({"width": None, "height": None}, 0),
    ({"status": "failed"}, 0),
    ({"kind": "raw"}, 0),  # the size is what the file declares, not measured
    ({"kind": "raw", "status": "hidden"}, 0),
    ({"kind": "video"}, 0),
])
def test_print_crop_of_a_processed_file_knows_its_size(monkeypatch, row, known):
    """A paid order for a file processed before the limit existed."""
    row = {"kind": "image", "status": "ready", "width": 20_000, "height": 15_000, **row}
    seen = []
    db = _Db([{"item_id": "i1", "existing_key": None, "storage_key": "k", "tenant_id": "t1",
               "crop": {"x": 0, "y": 0, "width": 1, "height": 1}, **row}])
    monkeypatch.setattr(ri.db, "get_conn", db.get_conn)
    monkeypatch.setattr(ri.storage, "download_to_file", lambda *_a: None)
    monkeypatch.setattr(ri.storage, "upload_file", lambda *_a, **_k: None)
    monkeypatch.setattr(ri, "render_print_crop",
                        lambda **kw: seen.append(kw["known_pixels"]) or (1, 1))
    assert ri.render_order.apply(args=["o1"]).get()["rendered"] == 1
    assert seen == [known]


def test_print_item_records_the_code(monkeypatch):
    db = _Db([{"item_id": "i1", "existing_key": None, "storage_key": "k", "tenant_id": "t1",
               "kind": "image", "status": "ready", "width": 100, "height": 100,
               "crop": {"x": 0, "y": 0, "width": 1, "height": 1}}])

    def crop(**_kw):
        raise ImageTooLargeError("20000x20000")

    monkeypatch.setattr(ri.db, "get_conn", db.get_conn)
    monkeypatch.setattr(ri.storage, "download_to_file", lambda *_a: None)
    monkeypatch.setattr(ri, "render_print_crop", crop)
    assert ri.render_order.apply(args=["o1"]).get()["failed"] == 1
    assert [params for _sql, params in db.writes] == [(error_codes.IMAGE_TOO_LARGE, "i1")]


def test_appearance_asset_is_refused_without_the_pillow_fallback(monkeypatch):
    db = _Db([{"id": "t1", "src": "t/t1/logo.png"}])

    def probe(*_a, **_k):
        raise ImageTooLargeError("20000x20000")

    def fallback(*_a):
        raise AssertionError("must not hand the file to the next decoder")

    monkeypatch.setattr(pa.db, "get_conn", db.get_conn)
    monkeypatch.setattr(pa.storage, "download_to_file", lambda *_a: None)
    monkeypatch.setattr(pa, "probe_dimensions", probe)
    monkeypatch.setattr(pa, "_transcode_via_pillow", fallback)
    result = pa.optimize.apply(args=["t1", "studioLogo"]).get()
    assert result == {"ok": False, "reason": error_codes.IMAGE_TOO_LARGE}


# ---------------------------------------------------------------------------
# Videos
# ---------------------------------------------------------------------------

def test_every_ffmpeg_input_has_a_pixel_limit():
    limit = ["-max_pixels", str(ffmpeg_input.MAX_VIDEO_PIXELS)]
    for args in (ffmpeg_input.local_input_args("/tmp/x"),
                 ffmpeg_input.remote_input_args("https://s3/x", formats="mov")):
        at = args.index("-max_pixels")
        assert args[at:at + 2] == limit
        assert at < args.index("-i")


def test_video_limit_covers_8k_and_vr():
    assert ffmpeg_input.MAX_VIDEO_PIXELS >= 8192 * 8192


def _ffprobe(monkeypatch, *, stdout="{}", error=None, warning=""):
    def run(cmd, **_kw):
        if error:
            raise subprocess.CalledProcessError(1, cmd, stderr=error)
        return types.SimpleNamespace(stdout=stdout, stderr=warning)
    monkeypatch.setattr(pv.subprocess, "run", run)


def test_probe_turns_ffmpegs_refusal_into_the_error(monkeypatch):
    _ffprobe(monkeypatch, error="[h264 @ 0x1] Picture size 16384x16384 exceeds "
                                "specified max pixel count 67108864, see the documentation")
    with pytest.raises(ImageTooLargeError):
        pv._probe(Path("/tmp/x"))


def test_probe_notices_the_refusal_when_ffprobe_succeeds(monkeypatch):
    """MJPEG and ProRes: exit code 0 and a size of 0x0."""
    _ffprobe(monkeypatch, stdout='{"streams": [{"codec_type": "video",'
                                 ' "width": 0, "height": 0}], "format": {}}',
             warning="[mjpeg @ 0x1] Picture size 16384x16384 exceeds "
                     "specified max pixel count 67108864, see the documentation")
    with pytest.raises(ImageTooLargeError):
        pv._probe(Path("/tmp/x"))


def test_probe_checks_the_size_the_container_declares(monkeypatch):
    _ffprobe(monkeypatch, stdout='{"streams": [{"codec_type": "video",'
                                 ' "width": 16384, "height": 16384}], "format": {}}')
    with pytest.raises(ImageTooLargeError):
        pv._probe(Path("/tmp/x"))


def test_probe_keeps_other_ffprobe_errors(monkeypatch):
    _ffprobe(monkeypatch, error="moov atom not found")
    with pytest.raises(subprocess.CalledProcessError):
        pv._probe(Path("/tmp/x"))


# ---------------------------------------------------------------------------
# RAW: only a full demosaic holds the sensor image in memory
# ---------------------------------------------------------------------------

def test_raw_decoder_reports_a_sensor_over_the_limit(monkeypatch, tmp_path):
    import raw_decoder

    script = tmp_path / "stand_in.py"
    script.write_text('import json, sys\n'
                      'print(json.dumps({"too_large": sys.argv[3], "error": "x"}))')
    monkeypatch.setattr(raw_decoder, "_CHILD", str(script))
    with pytest.raises(ImageTooLargeError):
        raw_decoder.decode_raw("/tmp/x", str(tmp_path / "out.jpg"))
