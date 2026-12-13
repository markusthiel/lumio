"""Tests for camera data (#91) and keyword paths (#99) in exif_meta.py.

The record parsers are pure functions and always run. The end-to-end
test writes real XMP keywords with exiftool and is skipped when
exiftool/Pillow are missing (installed in CI).
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from exif_meta import (  # noqa: E402
    _camera_from_record,
    _keyword_paths_from_record,
    extract_all,
)

_HAS_EXIFTOOL = shutil.which("exiftool") is not None
try:
    from PIL import Image  # noqa: F401

    _HAS_PIL = True
except Exception:
    _HAS_PIL = False


# --- camera -----------------------------------------------------------------

def test_camera_model_already_contains_make():
    rec = {"Make": "Canon", "Model": "Canon EOS R5", "LensModel": "RF24-70mm F2.8 L IS USM",
           "FocalLength": 35.0, "FocalLengthIn35mmFormat": 35}
    assert _camera_from_record(rec) == {
        "camera": "Canon EOS R5",
        "lens": "RF24-70mm F2.8 L IS USM",
        "focalLength": 35.0,
        "focalLength35": 35,
    }


def test_camera_brand_prefixed_when_missing():
    assert _camera_from_record({"Make": "SONY", "Model": "ILCE-7M4"})["camera"] == "SONY ILCE-7M4"
    # "NIKON CORPORATION" + "NIKON Z 6_2": first word already there
    assert _camera_from_record({"Make": "NIKON CORPORATION", "Model": "NIKON Z 6_2"})["camera"] == "NIKON Z 6_2"


def test_camera_ignores_junk():
    rec = {"Make": "  ", "LensModel": "----", "FocalLength": "abc", "FocalLengthIn35mmFormat": 0}
    assert _camera_from_record(rec) == {}
    assert _camera_from_record(None) == {}


def test_focal_length_rounded():
    assert _camera_from_record({"FocalLength": 23.456})["focalLength"] == 23.5


# --- keywords ---------------------------------------------------------------

def test_hierarchical_keywords_keep_structure_and_drop_flat_duplicates():
    rec = {
        "HierarchicalSubject": ["Orte|Deutschland|Berlin", "Anlass|Hochzeit"],
        "Subject": ["Berlin", "Deutschland", "Orte", "Hochzeit", "Anlass", "Brautpaar"],
    }
    assert _keyword_paths_from_record(rec) == [
        ["Orte", "Deutschland", "Berlin"],
        ["Anlass", "Hochzeit"],
        ["Brautpaar"],
    ]


def test_flat_keywords_only_single_string_and_dedupe():
    rec = {"Subject": "Luftbild, luftbild; Werk Süd"}
    assert _keyword_paths_from_record(rec) == [["Luftbild"], ["Werk Süd"]]


def test_keywords_limits():
    rec = {"Subject": [f"k{i}" for i in range(500)]}
    assert len(_keyword_paths_from_record(rec)) == 100
    deep = {"HierarchicalSubject": "|".join(f"l{i}" for i in range(20))}
    assert len(_keyword_paths_from_record(deep)[0]) == 6
    assert _keyword_paths_from_record({"Subject": "x" * 500})[0][0] == "x" * 100


def test_keywords_empty():
    assert _keyword_paths_from_record(None) == []
    assert _keyword_paths_from_record({"Subject": ["", "  "]}) == []


# --- end to end -------------------------------------------------------------

@pytest.mark.skipif(not (_HAS_EXIFTOOL and _HAS_PIL), reason="exiftool and/or Pillow not available")
def test_extract_all_reads_camera_and_lightroom_keywords(tmp_path):
    from PIL import Image

    path = tmp_path / "lr.jpg"
    Image.new("RGB", (8, 8), (90, 90, 90)).save(str(path), "JPEG")
    subprocess.run(
        [
            "exiftool", "-overwrite_original", "-q",
            "-EXIF:Make=FUJIFILM", "-EXIF:Model=X-T5", "-EXIF:FocalLength=56",
            "-XMP-dc:Subject=Hochzeit", "-XMP-dc:Subject=Berlin",
            "-XMP-lr:HierarchicalSubject=Orte|Berlin",
            str(path),
        ],
        check=True,
    )
    meta = extract_all(str(path))
    assert meta.camera["camera"] == "FUJIFILM X-T5"
    assert meta.camera["focalLength"] == 56.0
    assert meta.keyword_paths == [["Orte", "Berlin"], ["Hochzeit"]]
