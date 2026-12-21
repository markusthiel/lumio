"""process_pdf: page rasterising is bounded by pixels, not by DPI.

A PDF page can declare a huge MediaBox (up to 200 x 200 inches, more with
UserUnit). Rendered at a fixed DPI, a few-hundred-byte PDF turned into a
multi-gigapixel bitmap in pdftoppm's memory.
"""
from __future__ import annotations

import os
import shutil
import sys
import types

import pytest

sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("S3_ENDPOINT", "http://localhost:9000")
os.environ.setdefault("S3_BUCKET", "test")
os.environ.setdefault("S3_ACCESS_KEY", "test")
os.environ.setdefault("S3_SECRET_KEY", "test")
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")

from PIL import Image

import tasks.process_pdf as pp


def _pdf(width_pt: float, height_pt: float) -> bytes:
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width_pt} {height_pt}] "
         f"/Contents 4 0 R >>").encode(),
        b"<< /Length 0 >>\nstream\n\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objs, start=1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += (f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref}\n%%EOF\n").encode()
    return bytes(out)


def test_pdftoppm_is_capped_by_long_edge(monkeypatch, tmp_path):
    seen = []
    monkeypatch.setattr(pp.subprocess, "run",
                        lambda cmd, **_kw: seen.append(cmd))
    pp._render_pages_to_png(str(tmp_path / "in.pdf"), str(tmp_path))
    (cmd,) = seen
    assert cmd[0] == "pdftoppm"
    assert cmd[cmd.index("-scale-to") + 1] == str(pp.PDF_RENDER_MAX_EDGE)
    assert "-r" not in cmd
    assert cmd[cmd.index("-l") + 1] == str(pp.MAX_PAGES)


def test_render_edge_matches_the_largest_rendition():
    assert pp.PDF_RENDER_MAX_EDGE == max(s[1] for s in pp.PDF_RENDITION_SPECS)


@pytest.mark.skipif(not shutil.which("pdftoppm"), reason="pdftoppm not installed")
def test_real_pdftoppm_keeps_a_huge_page_small(tmp_path):
    src = tmp_path / "huge.pdf"
    src.write_bytes(_pdf(14400, 14400))  # 200 x 200 in: 40000 px at 200 DPI
    pages = pp._render_pages_to_png(str(src), str(tmp_path))
    assert len(pages) == 1
    with Image.open(pages[0]) as im:
        assert max(im.size) <= pp.PDF_RENDER_MAX_EDGE
