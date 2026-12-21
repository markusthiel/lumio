"""Pillow only decodes the formats each untrusted-input path needs.

Image.open() picks a plugin from the file content. Where the worker opens
an upload with Pillow, the set of plugins is pinned with formats=[...].
"""
from __future__ import annotations

import os
import sys
import types

import pytest
from PIL import Image, UnidentifiedImageError, features

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")
os.environ.setdefault("DATABASE_URL", "postgresql://test@localhost/test")

from psd import flatten_psd_to_png
from tasks.process_appearance_asset import _transcode_via_pillow


def _save(tmp_path, name, fmt):
    path = tmp_path / name
    Image.new("RGB", (8, 6), (200, 10, 10)).save(path, fmt)
    return str(path)


def test_appearance_fallback_transcodes_bmp(tmp_path):
    src = _save(tmp_path, "src", "BMP")
    out = _transcode_via_pillow(src, str(tmp_path))
    assert out is not None
    with Image.open(out) as im:
        assert im.format == "JPEG"


@pytest.mark.skipif(not features.check("jpg_2000"), reason="Pillow without OpenJPEG")
def test_appearance_fallback_transcodes_jpeg2000(tmp_path):
    src = _save(tmp_path, "src", "JPEG2000")
    assert _transcode_via_pillow(src, str(tmp_path)) is not None


@pytest.mark.parametrize("fmt", ["PPM", "TGA", "PCX", "SGI", "ICO"])
def test_appearance_fallback_refuses_other_formats(tmp_path, fmt):
    src = _save(tmp_path, "src", fmt)
    assert _transcode_via_pillow(src, str(tmp_path)) is None


def test_psd_flatten_refuses_non_psd_content(tmp_path):
    # psd.py opens the file with the PSD plugin directly (#152), which
    # raises SyntaxError for anything that is not a PSD.
    src = _save(tmp_path, "fake.psd", "PNG")
    with pytest.raises((UnidentifiedImageError, SyntaxError)):
        flatten_psd_to_png(src, str(tmp_path / "out.png"))
