"""The image limit against the real libvips, with the memory measured.

Each case runs in its own process: other test modules put a stand-in for
pyvips into sys.modules, and the peak memory is per process.
"""
from __future__ import annotations

import ctypes.util
import json
import struct
import subprocess
import sys
import zlib
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

import pytest

WORKER_DIR = Path(__file__).resolve().parent.parent


def _has_vips() -> bool:
    try:
        version("pyvips")
    except PackageNotFoundError:
        return False
    return ctypes.util.find_library("vips") is not None


pytestmark = pytest.mark.skipif(
    not _has_vips() or sys.platform != "linux", reason="needs libvips on Linux")

_RUN = """
import json, resource, sys
sys.path.insert(0, sys.argv[1])
import imaging
opener = sys.argv[3]
def small():
    if opener == "crop":
        return imaging.render_print_crop(
            src_path=sys.argv[2], out_path=sys.argv[4] + "/crop.jpg", known_pixels=int(sys.argv[5]),
            crop={"x": 0, "y": 0, "width": 0.01, "height": 0.01})
    if opener == "file":
        return imaging.render_image_sizes(src_path=sys.argv[2], out_dir=sys.argv[4],
                                          specs=[("thumb", 400, 75, "webp")])
    return imaging.open_image_buffer(open(sys.argv[2], "rb").read())
try:
    small(); result = "ok"
except Exception as err:
    result = type(err).__name__
    print(err, file=sys.stderr)
print(json.dumps([result, resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024]))
"""


def _run(path: Path, opener: str = "file", known_pixels: int = 0) -> tuple[str, int]:
    proc = subprocess.run(
        [sys.executable, "-c", _RUN, str(WORKER_DIR), str(path), opener, str(path.parent),
         str(known_pixels)],
        capture_output=True, text=True, check=True, timeout=300)
    return tuple(json.loads(proc.stdout.splitlines()[-1]))


def _chunk(kind: bytes, data: bytes) -> bytes:
    return (struct.pack(">I", len(data)) + kind + data
            + struct.pack(">I", zlib.crc32(kind + data)))


def _png(path: Path, width: int, height: int, *, interlaced: bool) -> Path:
    """A valid one-colour RGB PNG, written without holding the pixels."""
    packer = zlib.compressobj(9)
    out = bytearray()

    def rows(w: int, h: int) -> None:
        row = b"\0" * (1 + w * 3)
        for _ in range(h // 64):
            out.extend(packer.compress(row * 64))
        out.extend(packer.compress(row * (h % 64)))

    if interlaced:
        for x, y, dx, dy in ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
                             (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)):
            rows((width - x + dx - 1) // dx, (height - y + dy - 1) // dy)
    else:
        rows(width, height)
    out.extend(packer.flush())
    path.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, int(interlaced)))
        + _chunk(b"IDAT", bytes(out)) + _chunk(b"IEND", b""))
    return path


@pytest.mark.parametrize("opener", ["file", "buffer"])
def test_interlaced_png_over_the_limit_is_refused_with_little_memory(tmp_path, opener):
    # About 1 MB on disk; decoding it took more than 1.2 GB.
    result, peak_mb = _run(_png(tmp_path / "x", 20_000, 20_000, interlaced=True), opener)
    assert result == "ImageTooLargeError"
    assert peak_mb < 200


def _gif(width: int, height: int) -> bytes:
    """One frame of the full size; its pixel data ends after one pixel."""
    return (b"GIF89a" + struct.pack("<HHBBB", width, height, 0x80, 0, 0) + b"\0\0\0\xff\xff\xff"
            + b"," + struct.pack("<HHHHB", 0, 0, width, height, 0) + b"\x02\x02\x44\x01\x00;")


def _webp(width: int, height: int) -> bytes:
    """Lossless, one colour: the data after the size is the same for every
    size (taken from a file Pillow wrote)."""
    size = (width - 1) | (height - 1) << 14
    data = (b"\x2f" + struct.pack("<I", size)
            + bytes.fromhex("071011fd0f039010feef9722fa9f4a04") + b"\0")
    return (b"RIFF" + struct.pack("<I", 12 + len(data)) + b"WEBPVP8L"
            + struct.pack("<I", 21) + data)


@pytest.mark.parametrize("data", [
    pytest.param(_gif(20_000, 20_000), id="gif"),
    pytest.param(_webp(16_383, 16_383), id="webp"),
])
def test_tiny_file_over_the_limit_is_refused_with_little_memory(tmp_path, data):
    path = tmp_path / "x"
    path.write_bytes(data)
    result, peak_mb = _run(path)
    assert result == "ImageTooLargeError"
    assert peak_mb < 200


def test_print_crop_of_a_processed_file_over_the_limit(tmp_path):
    path = _png(tmp_path / "x", 20_000, 13_000, interlaced=False)
    assert _run(path, "crop")[0] == "ImageTooLargeError"
    assert _run(path, "crop", 20_000 * 13_000 - 1)[0] == "ImageTooLargeError"
    assert _run(path, "crop", 20_000 * 13_000)[0] == "ok"


def test_print_crop_of_a_processed_float_tiff_over_the_memory_limit(tmp_path):
    """208 megapixels, but 2.5 GB decoded."""
    path = tmp_path / "x"
    subprocess.run([sys.executable, "-c", (
        "import pyvips, sys\n"
        "pyvips.Image.black(16000, 13000, bands=3).cast('float').copy(interpretation='scrgb')"
        ".tiffsave(sys.argv[1], compression='deflate', tile_height=64)"), str(path)],
        check=True, timeout=300)
    assert _run(path, "crop")[0] == "ImageTooLargeError"
    assert _run(path, "crop", 16_000 * 13_000)[0] == "ok"


def test_image_below_the_limit_still_renders(tmp_path):
    result, _peak = _run(_png(tmp_path / "x", 6_000, 4_000, interlaced=True))
    assert result == "ok"
    assert (tmp_path / "thumb.webp").stat().st_size > 0
