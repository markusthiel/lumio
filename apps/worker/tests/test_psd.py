"""Tests for PSD detection (psd.is_psd) and flattening.

The flattening tests build a minimal uncompressed PSD by hand (Pillow
cannot write PSD).
"""
from __future__ import annotations

import os
import struct
import sys

import pytest
from PIL import Image

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import psd
from psd import PSD_MAGIC, is_psd


def test_psd_magic_detected(tmp_path):
    f = tmp_path / "layered.psd"
    # PSD-Header: Signatur + Version 1 + Reserved + Channels …
    f.write_bytes(PSD_MAGIC + b"\x00\x01" + b"\x00" * 32)
    assert is_psd(str(f)) is True


def test_psb_magic_detected(tmp_path):
    f = tmp_path / "huge.psb"
    f.write_bytes(PSD_MAGIC + b"\x00\x02" + b"\x00" * 32)
    assert is_psd(str(f)) is True


def test_non_psd_rejected(tmp_path):
    f = tmp_path / "photo.jpg"
    f.write_bytes(b"\xff\xd8\xff\xe0JFIF")  # JPEG-Header
    assert is_psd(str(f)) is False


def test_missing_file_is_false():
    assert is_psd("/nope/does-not-exist.psd") is False


# ---------------------------------------------------------------------------
# Flattening and the decompression-bomb guard
# ---------------------------------------------------------------------------


def _psd_bytes(width: int, height: int, *, pixels: bool = True) -> bytes:
    """Minimal uncompressed 8-bit RGB PSD: header, empty sections, then
    planar channel data (R plane, G plane, B plane)."""
    header = (
        psd.PSD_MAGIC
        + struct.pack(">H", 1)            # version 1 (PSD)
        + b"\x00" * 6                     # reserved
        + struct.pack(">H", 3)            # channels
        + struct.pack(">II", height, width)
        + struct.pack(">H", 8)            # bits per channel
        + struct.pack(">H", 3)            # colour mode RGB
    )
    sections = struct.pack(">III", 0, 0, 0)  # colour data, resources, layers
    compression = struct.pack(">H", 0)       # raw
    data = b""
    if pixels:
        n = width * height
        data = b"\xff" * n + b"\x00" * n + b"\x00" * n  # pure red
    return header + sections + compression + data


def test_normal_psd_flattens_to_png(tmp_path):
    src = tmp_path / "in.psd"
    src.write_bytes(_psd_bytes(40, 30))
    out = tmp_path / "out.png"
    psd.flatten_psd_to_png(str(src), str(out))
    with Image.open(out) as im:
        assert im.format == "PNG"
        assert im.size == (40, 30)
        assert im.mode == "RGB"
        assert im.getpixel((5, 5)) == (255, 0, 0)


def test_flattening_leaves_the_global_pillow_guard_alone(tmp_path):
    before = Image.MAX_IMAGE_PIXELS
    src = tmp_path / "in.psd"
    src.write_bytes(_psd_bytes(8, 8))
    psd.flatten_psd_to_png(str(src), str(tmp_path / "out.png"))
    assert Image.MAX_IMAGE_PIXELS == before
    assert Image.MAX_IMAGE_PIXELS is not None


def test_oversized_declared_composite_is_rejected_before_loading(tmp_path, monkeypatch):
    # 60000 x 60000 = 3.6 GP declared in a file of a few dozen bytes.
    src = tmp_path / "bomb.psd"
    src.write_bytes(_psd_bytes(60000, 60000, pixels=False))
    out = tmp_path / "out.png"

    from PIL import ImageFile

    def no_load(*_a, **_kw):
        raise AssertionError("pixel data must not be loaded")

    monkeypatch.setattr(ImageFile.ImageFile, "load", no_load)
    with pytest.raises(psd.PsdTooLargeError) as exc:
        psd.flatten_psd_to_png(str(src), str(out))
    assert "60000x60000" in str(exc.value)
    assert not out.exists()


def test_limit_lets_large_legitimate_composites_through():
    # A 200 MP composite (e.g. a stitched panorama) must still be accepted.
    assert psd.PSD_MAX_PIXELS >= 200_000_000
    psd.check_psd_dimensions((20000, 10000))
    with pytest.raises(psd.PsdTooLargeError):
        psd.check_psd_dimensions((psd.PSD_MAX_PIXELS + 1, 1))


def test_oversized_composite_beyond_pillows_own_hard_limit_is_ours(tmp_path):
    """Far above Pillow's own decompression-bomb threshold (which only
    Image.open applies, not the plugin class used here) the worker still
    reports its PSD limit."""
    src = tmp_path / "bomb.psd"
    src.write_bytes(_psd_bytes(30000, 30000, pixels=False))
    with pytest.raises(psd.PsdTooLargeError):
        psd.flatten_psd_to_png(str(src), str(tmp_path / "out.png"))
