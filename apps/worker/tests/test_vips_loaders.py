"""Untrusted uploads may only reach the libvips loaders the product needs.

libvips picks the loader from the file content, not the extension. Without
a restriction, a "photo.jpg" that is really SVG, PDF or anything ImageMagick
reads would reach those parsers. These tests use a fake pyvips module that
records the calls, so they run without libvips on the machine.
"""
from __future__ import annotations

import ast
import struct
import sys
import types
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

WORKER_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(WORKER_DIR))

import imaging
from tiff_guard import UnsafeTiff

NEEDED_LOADERS = {
    "VipsForeignLoadJpeg",
    "VipsForeignLoadPng",
    "VipsForeignLoadWebp",
    "VipsForeignLoadTiff",
    "VipsForeignLoadNsgif",
    "VipsForeignLoadHeif",
}


class _FakeImage:
    width = 40
    height = 30
    bands = 3
    format = "uchar"

    def autorot(self):
        return self


class _FakeError(Exception):
    pass


def _fake_pyvips(events: list, *, version=(8, 14)):
    """Models pyvips 2.2.3: the block functions always exist, but they only
    have an effect from libvips 8.13 on."""
    mod = types.ModuleType("pyvips")
    mod.Error = _FakeError
    effective = version >= (8, 13)
    blocked: dict[str, bool] = {}
    mod.version = lambda i: (*version, 0)[i]

    def block_untrusted_set(state):
        events.append(("untrusted", state))
        if effective:
            blocked["untrusted"] = state

    def operation_block_set(name, state):
        events.append(("op", name, state))
        if effective:
            blocked[name] = state

    mod.block_untrusted_set = block_untrusted_set
    mod.operation_block_set = operation_block_set

    class Image:
        @staticmethod
        def new_from_file(path, **kwargs):
            events.append(("open", str(path)))
            return _FakeImage()

        @staticmethod
        def new_from_buffer(data, options, **kwargs):
            events.append(("open_buffer", bytes(data[:4])))
            return _FakeImage()

        @staticmethod
        def svgload_buffer(data, **kwargs):
            events.append(("probe", "svgload_buffer"))
            if blocked.get("VipsForeignLoad") or blocked.get("untrusted"):
                raise _FakeError("unable to call VipsForeignLoadSvgBuffer")
            return _FakeImage()

    mod.Image = Image
    return mod


@pytest.fixture
def fake_vips(monkeypatch):
    events: list = []
    monkeypatch.setitem(sys.modules, "pyvips", _fake_pyvips(events))
    monkeypatch.setattr(imaging, "_loaders_restricted", False)
    return events


@pytest.fixture
def jpeg_file(tmp_path):
    path = tmp_path / "upload.jpg"
    path.write_bytes(b"\xff\xd8\xff\xe0" + b"\0" * 32)
    return path


def _blocked_state(events, upto):
    """Replays the block calls before index `upto` into a name->blocked map."""
    state: dict[str, bool] = {}
    for ev in events[:upto]:
        if ev[0] == "op":
            state[ev[1]] = ev[2]
    return state


def test_vips_blocks_all_loaders_except_the_needed_ones(fake_vips):
    imaging.vips()
    assert ("untrusted", True) in fake_vips
    state = _blocked_state(fake_vips, len(fake_vips))
    assert state.get("VipsForeignLoad") is True
    unblocked = {name for name, blocked in state.items() if blocked is False}
    assert unblocked == NEEDED_LOADERS
    # The parent block must come before the unblocks, otherwise it would
    # undo them.
    names = [ev[1] for ev in fake_vips if ev[0] == "op"]
    assert names[0] == "VipsForeignLoad"


def test_vips_verifies_the_block_with_a_blocked_loader(fake_vips):
    imaging.vips()
    assert ("probe", "svgload_buffer") in fake_vips


def test_probe_dimensions_opens_files_only_after_loaders_are_restricted(fake_vips, jpeg_file):
    assert imaging.probe_dimensions(jpeg_file) == (40, 30)
    open_at = next(i for i, ev in enumerate(fake_vips) if ev[0] == "open")
    assert _blocked_state(fake_vips, open_at).get("VipsForeignLoad") is True


def test_render_paths_open_files_only_after_loaders_are_restricted(fake_vips, jpeg_file, tmp_path):
    with pytest.raises(AttributeError):
        # The fake image cannot render; we only care about the order.
        imaging.render_image_sizes(
            src_path=jpeg_file,
            specs=[("thumb", 10, 80, "webp")],
            out_dir=tmp_path,
        )
    open_at = next(i for i, ev in enumerate(fake_vips) if ev[0] == "open")
    assert _blocked_state(fake_vips, open_at).get("VipsForeignLoad") is True


def _jp2k_tiff() -> bytes:
    # Little-endian classic TIFF, one IFD, Compression = 34712 (JPEG 2000).
    return (b"II*\0" + struct.pack("<I", 8) + struct.pack("<H", 1)
            + struct.pack("<HHII", 259, 3, 1, 34712) + struct.pack("<I", 0))


def test_open_image_refuses_jp2k_tiff_before_libvips_sees_it(fake_vips, tmp_path):
    path = tmp_path / "photo.jpg"
    path.write_bytes(_jp2k_tiff())
    with pytest.raises(UnsafeTiff):
        imaging.open_image(path)
    with pytest.raises(UnsafeTiff):
        imaging.probe_dimensions(path)
    with pytest.raises(UnsafeTiff):
        imaging.open_image_buffer(_jp2k_tiff())
    assert not [ev for ev in fake_vips if ev[0] in ("open", "open_buffer")]


def test_open_image_buffer_passes_other_content(fake_vips):
    imaging.open_image_buffer(b"\xff\xd8\xff\xe0" + b"\0" * 8)
    assert ("open_buffer", b"\xff\xd8\xff\xe0") in fake_vips


def test_restriction_runs_once_per_process(fake_vips):
    imaging.vips()
    first = len(fake_vips)
    imaging.vips()
    assert len(fake_vips) == first


def test_restriction_runs_once_under_concurrent_first_use(fake_vips):
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda _: imaging.vips(), range(32)))
    assert sum(1 for ev in fake_vips if ev == ("untrusted", True)) == 1


def test_vips_refuses_old_libvips(monkeypatch):
    # pyvips 2.2.3 always has the block functions, but before libvips 8.13
    # they do nothing: fail closed instead of opening uploads with every
    # loader.
    monkeypatch.setitem(sys.modules, "pyvips", _fake_pyvips([], version=(8, 12)))
    monkeypatch.setattr(imaging, "_loaders_restricted", False)
    with pytest.raises(RuntimeError, match="8.13"):
        imaging.vips()


def test_vips_refuses_when_the_block_has_no_effect(monkeypatch):
    mod = _fake_pyvips([])
    mod.operation_block_set = lambda name, state: None
    mod.block_untrusted_set = lambda state: None
    monkeypatch.setitem(sys.modules, "pyvips", mod)
    monkeypatch.setattr(imaging, "_loaders_restricted", False)
    with pytest.raises(RuntimeError, match="not effective"):
        imaging.vips()
    assert imaging._loaders_restricted is False


def _imports_pyvips(path: Path) -> bool:
    tree = ast.parse(path.read_text(), filename=str(path))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import) and any(a.name == "pyvips" for a in node.names):
            return True
        if isinstance(node, ast.ImportFrom) and node.module == "pyvips":
            return True
    return False


def test_only_imaging_imports_pyvips_directly():
    """Every pyvips use goes through imaging.vips(), so a new task, script
    or entry point cannot open an upload with the loaders unrestricted."""
    offenders = [
        str(p.relative_to(WORKER_DIR))
        for p in WORKER_DIR.rglob("*.py")
        if "tests" not in p.relative_to(WORKER_DIR).parts
        and p.name != "imaging.py"
        and _imports_pyvips(p)
    ]
    assert offenders == []


_OPEN_CALLS = {"new_from_file", "new_from_buffer", "new_from_source",
               "thumbnail_buffer", "thumbnail_source"}


def _opens_images_directly(path: Path) -> bool:
    tree = ast.parse(path.read_text(), filename=str(path))
    for node in ast.walk(tree):
        if not isinstance(node, ast.Attribute):
            continue
        if node.attr in _OPEN_CALLS:
            return True
        # pyvips.Image.thumbnail(...); Pillow's img.thumbnail() is fine.
        if (node.attr == "thumbnail" and isinstance(node.value, ast.Attribute)
                and node.value.attr == "Image"):
            return True
    return False


def test_only_imaging_opens_images_with_libvips():
    """Every libvips open goes through imaging.open_image*, which runs the
    TIFF compression guard first."""
    offenders = [
        str(p.relative_to(WORKER_DIR))
        for p in WORKER_DIR.rglob("*.py")
        if "tests" not in p.relative_to(WORKER_DIR).parts
        and p.name != "imaging.py"
        and _opens_images_directly(p)
    ]
    assert offenders == []


def test_worker_images_block_untrusted_loaders_via_environment():
    # Second layer, read by libvips itself at start-up in every process of
    # the image (Celery children, stream consumer, docker exec scripts).
    for name in ("Dockerfile", "Dockerfile.ml"):
        text = (WORKER_DIR / name).read_text()
        assert "VIPS_BLOCK_UNTRUSTED=1" in text, name
