"""
Lumio Worker — isolated RAW decoding

LibRaw parses dozens of camera formats in native code, and uploads from
guests reach it. It therefore runs in a short-lived process of its own
(raw_child.py): without the worker's environment, with limits on memory,
CPU time, file size and open files, and with a timeout. A crash there is an
ordinary error here. The result is a JPEG, checked before anything reads
it, plus the sensor size.

What this does not cover: the process runs as the worker's user in the
worker's container, so it can still reach the network and the worker's temp
files and end the worker's processes. The images make sure that nothing it
can write is loaded as code when they start again (tests/test_isolation.py).
"""
from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

from image_limits import MAX_IMAGE_PIXELS, ImageTooLargeError

_CHILD = str(Path(__file__).with_name("raw_child.py"))

# Wall time for one file. A full demosaic takes seconds on a server and a
# few minutes for the largest sensors on a small NAS.
TIMEOUT_S = 900
MAX_JPEG_BYTES = 512 * 1024**2
_MAX_RESULT_BYTES = 4096

METHODS = ("embedded_jpeg", "embedded_bitmap", "demosaic")


class RawDecodeError(RuntimeError):
    """The RAW file could not be decoded."""


@dataclass(frozen=True)
class RawResult:
    method: str
    # Sensor size; None when the file does not say.
    width: int | None
    height: int | None


def decode_raw(src_path: str, out_jpeg: str) -> RawResult:
    """Writes the embedded preview, or a demosaiced image if there is none,
    as JPEG to `out_jpeg`. Raises ImageTooLargeError when only a demosaic
    is possible and the sensor image is over the limit."""
    # A file instead of a pipe: the child's size limit applies to it, so
    # endless output cannot fill the worker's memory.
    with tempfile.TemporaryFile() as stdout:
        try:
            proc = subprocess.run(
                # -I: ignore the working directory and user site-packages.
                [sys.executable, "-I", _CHILD, src_path, out_jpeg, str(MAX_IMAGE_PIXELS)],
                # Nothing from the worker. glibc reserves 64 MB of address
                # space per malloc arena, which would eat into RLIMIT_AS.
                env={"MALLOC_ARENA_MAX": "2"},
                stdin=subprocess.DEVNULL, stdout=stdout, stderr=subprocess.DEVNULL,
                timeout=TIMEOUT_S, check=False,
            )
        except subprocess.TimeoutExpired as err:
            raise RawDecodeError(f"RAW decoder timed out after {TIMEOUT_S} s") from err
        stdout.seek(0)
        output = stdout.read(_MAX_RESULT_BYTES + 1)

    if proc.returncode < 0:
        raise RawDecodeError(f"RAW decoder stopped by signal {-proc.returncode}")
    result = _parse(output)
    if result.get("too_large"):
        raise ImageTooLargeError("RAW image too large to demosaic")
    if "error" in result:
        text = "".join(c if c.isprintable() else " " for c in str(result["error"]))
        raise RawDecodeError(f"RAW file could not be decoded: {text[:300]}")
    if proc.returncode != 0 or result.get("method") not in METHODS:
        raise RawDecodeError("RAW decoder returned no valid result")
    _check_jpeg(out_jpeg)
    return RawResult(result["method"], _dimension(result.get("width")),
                     _dimension(result.get("height")))


def _parse(output: bytes) -> dict:
    try:
        result = json.loads(output) if len(output) <= _MAX_RESULT_BYTES else None
    except ValueError:
        result = None
    if not isinstance(result, dict):
        raise RawDecodeError("RAW decoder returned no valid result")
    return result


def _dimension(value: object) -> int | None:
    if value is None or value == 0:
        return None
    if type(value) is not int or not 0 < value <= 1_000_000:
        raise RawDecodeError("RAW decoder returned an invalid size")
    return value


def _check_jpeg(path: str) -> None:
    """A regular file of sane size that starts like a JPEG, so libvips picks
    its JPEG loader for it."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as err:
        raise RawDecodeError("RAW decoder wrote no image") from err
    with open(fd, "rb") as fh:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_size > MAX_JPEG_BYTES
                or fh.read(3) != b"\xff\xd8\xff"):
            raise RawDecodeError("RAW decoder wrote no valid JPEG")
