"""RAW files are decoded in a separate process without the worker's secrets.

LibRaw parses camera RAW formats in native code and is fed with guest
uploads, so it never runs inside the worker process: raw_decoder.py starts
raw_child.py with an empty environment, resource limits and a timeout and
accepts only a JPEG and plain numbers from it.
"""
from __future__ import annotations

import ast
import os
import struct
import sys
import textwrap
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

import pytest

import raw_decoder
from raw_decoder import RawDecodeError, decode_raw

WORKER_DIR = Path(__file__).resolve().parent.parent
JPEG = b"\xff\xd8\xff\xe0" + b"\0" * 32


def _installed(name: str) -> bool:
    # Not find_spec(): other test modules put a stand-in into sys.modules.
    try:
        return bool(version(name))
    except PackageNotFoundError:
        return False


needs_rawpy = pytest.mark.skipif(
    not (_installed("rawpy") and _installed("imageio")), reason="rawpy not installed")
linux_only = pytest.mark.skipif(sys.platform != "linux", reason="needs Linux rlimits")


def make_dng(path: Path, width: int, height: int, *,
             declared: tuple[int, int] | None = None,
             preview: tuple[bytes, int, int] | None = None) -> None:
    """A well-formed uncompressed 16-bit Bayer DNG. `declared` writes other
    dimensions into the header than the data has, `preview` adds an embedded
    JPEG (data, width, height) in a second IFD."""
    dw, dh = declared or (width, height)

    def entry(tag, typ, values):
        code = {1: "B", 2: "s", 3: "H", 4: "I", 5: "II", 10: "ii"}[typ]
        if typ == 2:
            raw = values
        elif typ in (5, 10):
            raw = b"".join(struct.pack("<" + code, *v) for v in values)
        else:
            raw = struct.pack(f"<{len(values)}{code}", *values)
        return tag, typ, len(values), raw

    identity = [(int(i % 4 == 0), 1) for i in range(9)]
    entries = [
        entry(254, 4, [0]), entry(256, 4, [dw]), entry(257, 4, [dh]),
        entry(258, 3, [16]), entry(259, 3, [1]), entry(262, 3, [32803]),
        entry(271, 2, b"Test\0"), entry(272, 2, b"Cam\0"), entry(273, 4, [0]),
        entry(274, 3, [1]), entry(277, 3, [1]), entry(278, 4, [dh]),
        entry(279, 4, [width * height * 2]), entry(33421, 3, [2, 2]),
        entry(33422, 1, [0, 1, 1, 2]), entry(50706, 1, [1, 4, 0, 0]),
        entry(50708, 2, b"Test Cam\0"), entry(50717, 4, [65535]),
        entry(50721, 10, identity), entry(50728, 5, [(1, 1)] * 3),
        entry(50778, 3, [21]),
    ]
    offset = 8 + 2 + 12 * len(entries) + 4
    total = offset + sum(len(e[3]) for e in entries if len(e[3]) > 4)
    total += total % 2
    extra = table = b""
    for tag, typ, count, raw in entries:
        if tag == 273:
            raw = struct.pack("<I", total)
        if len(raw) <= 4:
            value = raw.ljust(4, b"\0")
        else:
            value = struct.pack("<I", offset + len(extra))
            extra += raw
        table += struct.pack("<HHI", tag, typ, count) + value
    row = struct.pack(f"<{width}H", *((x * 127) & 0xFFFF for x in range(width)))
    second, second_at = b"", 0
    if preview:
        jpeg, pw, ph = preview
        second_at = total + len(row) * height
        data_at = second_at + 2 + 12 * 12 + 4
        shorts = struct.pack("<3H", 8, 8, 8)
        fields = [(254, 4, 1, 1), (256, 4, 1, pw), (257, 4, 1, ph), (258, 3, 3, data_at),
                  (259, 3, 1, 7), (262, 3, 1, 6), (273, 4, 1, data_at + len(shorts)),
                  (274, 3, 1, 1), (277, 3, 1, 3), (278, 4, 1, ph), (279, 4, 1, len(jpeg)),
                  (284, 3, 1, 1)]
        second = (struct.pack("<H", len(fields))
                  + b"".join(struct.pack("<HHII", *f) for f in fields)
                  + b"\0" * 4 + shorts + jpeg)
    head = (b"II*\0" + struct.pack("<IH", 8, len(entries)) + table
            + struct.pack("<I", second_at) + extra)
    path.write_bytes(head.ljust(total, b"\0") + row * height + second)


@pytest.fixture
def child(monkeypatch, tmp_path):
    """Replaces the decoder script by a stand-in with the given body. It
    sees `src` and `out` like the real one."""
    def install(body: str) -> None:
        script = tmp_path / "stand_in.py"
        script.write_text("import json, os, sys, time\nsrc, out = sys.argv[1:3]\n"
                          + textwrap.dedent(body))
        monkeypatch.setattr(raw_decoder, "_CHILD", str(script))
    return install


def _decode(tmp_path):
    src = tmp_path / "source.raw"
    if not src.exists():
        src.write_bytes(b"raw")
    return decode_raw(str(src), str(tmp_path / "preview.jpg"))


# ---------------------------------------------------------------------------
# Only raw_child.py touches LibRaw
# ---------------------------------------------------------------------------

def test_only_the_child_script_imports_rawpy():
    offenders = []
    for path in WORKER_DIR.rglob("*.py"):
        if "tests" in path.relative_to(WORKER_DIR).parts or path.name == "raw_child.py":
            continue
        for node in ast.walk(ast.parse(path.read_text(), filename=str(path))):
            names = [a.name for a in node.names] if isinstance(node, ast.Import) else (
                [node.module] if isinstance(node, ast.ImportFrom) else [])
            if "rawpy" in names:
                offenders.append(str(path.relative_to(WORKER_DIR)))
    assert offenders == []


def test_child_script_imports_nothing_from_the_worker():
    """It runs without the worker's modules, and importing app or db would
    fail there (no DATABASE_URL)."""
    own = {p.stem for p in WORKER_DIR.glob("*.py")} | {"tasks", "ml"}
    tree = ast.parse((WORKER_DIR / "raw_child.py").read_text())
    imported = {a.name.split(".")[0] for n in ast.walk(tree)
                if isinstance(n, ast.Import) for a in n.names}
    imported |= {(n.module or "").split(".")[0] for n in ast.walk(tree)
                 if isinstance(n, ast.ImportFrom)}
    assert not imported & own


# ---------------------------------------------------------------------------
# What the parent passes on and what it accepts
# ---------------------------------------------------------------------------

def test_child_gets_none_of_the_workers_environment(monkeypatch, child, tmp_path):
    monkeypatch.setenv("S3_SECRET_KEY", "secret-value")
    monkeypatch.setenv("SOME_SETTING", "x")
    child("""
        open(out, "wb").write(b"\\xff\\xd8\\xff" + json.dumps(dict(os.environ)).encode())
        print(json.dumps({"method": "demosaic", "width": 1, "height": 1}))
    """)
    _decode(tmp_path)
    env = (tmp_path / "preview.jpg").read_bytes()
    assert b"SECRET" not in env
    assert b"SOME_SETTING" not in env
    assert b"PATH" not in env


def test_result_is_passed_on(child, tmp_path):
    child(f"""
        open(out, "wb").write({JPEG!r})
        print(json.dumps({{"method": "embedded_jpeg", "width": 6000, "height": 4000}}))
    """)
    result = _decode(tmp_path)
    assert (result.method, result.width, result.height) == ("embedded_jpeg", 6000, 4000)


def test_unknown_sensor_size_is_none(child, tmp_path):
    child(f"""
        open(out, "wb").write({JPEG!r})
        print(json.dumps({{"method": "demosaic", "width": None, "height": 0}}))
    """)
    result = _decode(tmp_path)
    assert (result.width, result.height) == (None, None)


@pytest.mark.parametrize("body", [
    # no output file
    'print(json.dumps({"method": "demosaic", "width": 1, "height": 1}))',
    # not a JPEG
    ('open(out, "wb").write(b"<svg/>")\n'
    'print(json.dumps({"method": "demosaic", "width": 1, "height": 1}))'),
    # a link to some other file
    ('open(src + ".jpg", "wb").write(b"\\xff\\xd8\\xff")\nos.symlink(src + ".jpg", out)\n'
    'print(json.dumps({"method": "demosaic", "width": 1, "height": 1}))'),
    # nonsense instead of the result
    'open(out, "wb").write(b"\\xff\\xd8\\xff")\nprint("hello")',
    'open(out, "wb").write(b"\\xff\\xd8\\xff")\nprint("[1]")',
    ('open(out, "wb").write(b"\\xff\\xd8\\xff")\n'
    'print(json.dumps({"method": "x" * 9, "width": 1, "height": 1}))'),
    ('open(out, "wb").write(b"\\xff\\xd8\\xff")\n'
    'print(json.dumps({"method": "demosaic", "width": "1; DROP", "height": -4}))'),
    # endless output
    'open(out, "wb").write(b"\\xff\\xd8\\xff")\nprint("[" * 1_000_000)',
])
def test_anything_but_a_jpeg_and_numbers_is_refused(child, tmp_path, body):
    child(body)
    with pytest.raises(RawDecodeError):
        _decode(tmp_path)


def test_oversized_jpeg_is_refused(monkeypatch, child, tmp_path):
    monkeypatch.setattr(raw_decoder, "MAX_JPEG_BYTES", 16)
    child(f"""
        open(out, "wb").write({JPEG!r})
        print(json.dumps({{"method": "demosaic", "width": 1, "height": 1}}))
    """)
    with pytest.raises(RawDecodeError):
        _decode(tmp_path)


def test_crash_of_the_child_is_an_ordinary_error(child, tmp_path):
    child("os.kill(os.getpid(), 9)")
    with pytest.raises(RawDecodeError, match="signal 9"):
        _decode(tmp_path)


def test_timeout_stops_the_child(monkeypatch, child, tmp_path):
    monkeypatch.setattr(raw_decoder, "TIMEOUT_S", 0.5)
    child("time.sleep(30)")
    with pytest.raises(RawDecodeError, match="timed out"):
        _decode(tmp_path)


def test_error_text_of_the_child_is_shortened_and_printable(child, tmp_path):
    child('print(json.dumps({"error": "bad\\x00\\x1b[31m file " + "x" * 3000}))')
    with pytest.raises(RawDecodeError) as err:
        _decode(tmp_path)
    assert str(err.value).isprintable()
    assert len(str(err.value)) < 400


# ---------------------------------------------------------------------------
# The real decoder
# ---------------------------------------------------------------------------

@needs_rawpy
def test_real_dng_is_demosaiced(tmp_path):
    make_dng(tmp_path / "source.raw", 512, 384)
    result = _decode(tmp_path)
    assert (result.method, result.width, result.height) == ("demosaic", 512, 384)
    from PIL import Image
    with Image.open(tmp_path / "preview.jpg") as im:
        assert (im.format, im.size) == ("JPEG", (512, 384))


@needs_rawpy
def test_embedded_preview_is_preferred_even_over_the_pixel_limit(tmp_path):
    """Extracting the preview does not load the sensor image, so a file too
    large for a demosaic still works. The size reported is the sensor's."""
    import io

    from PIL import Image
    buf = io.BytesIO()
    Image.effect_noise((640, 480), 50).convert("RGB").save(buf, "JPEG")
    for declared in (None, (20_000, 20_000)):
        make_dng(tmp_path / "source.raw", 512, 384, declared=declared,
                 preview=(buf.getvalue(), 640, 480))
        result = _decode(tmp_path)
        assert (result.method, result.width, result.height) == (
            "embedded_jpeg", *(declared or (512, 384)))
        with Image.open(tmp_path / "preview.jpg") as im:
            assert (im.format, im.size) == ("JPEG", (640, 480))


@needs_rawpy
def test_file_that_is_not_raw_is_refused(tmp_path):
    with pytest.raises(RawDecodeError, match="LibRaw"):
        _decode(tmp_path)


@linux_only
def test_child_applies_its_limits():
    """Goes through main() to the point where decoding would start. In a
    subprocess: the limits cannot be raised again."""
    import subprocess
    code = ("import sys, resource as r; sys.path.insert(0, sys.argv.pop(1)); import raw_child\n"
            "raw_child.decode = lambda *_a: "
            "print(*(r.getrlimit(getattr(r, 'RLIMIT_' + n)) == (v, v) for n, v in"
            " raw_child.LIMITS.items()), sorted(raw_child.LIMITS))\n"
            "raw_child.main()")
    out = subprocess.run([sys.executable, "-c", code, str(WORKER_DIR), "src", "out", "9"], env={},
                         capture_output=True, text=True, check=True).stdout
    assert out.splitlines()[0] == ("True True True True True "
                                   "['AS', 'CORE', 'CPU', 'FSIZE', 'NOFILE']")


def test_tasks_use_the_isolated_decoder():
    for name in ("process_raw.py", "process_appearance_asset.py"):
        assert "decode_raw(" in (WORKER_DIR / "tasks" / name).read_text(), name
    assert os.path.exists(raw_decoder._CHILD)


@needs_rawpy
def test_sensor_over_the_pixel_limit_is_not_demosaiced(tmp_path):
    from image_limits import ImageTooLargeError

    # The header declares 400 MP; the data behind it is tiny.
    make_dng(tmp_path / "source.raw", 64, 64, declared=(20_000, 20_000))
    with pytest.raises(ImageTooLargeError):
        _decode(tmp_path)
    assert not (tmp_path / "preview.jpg").exists()
