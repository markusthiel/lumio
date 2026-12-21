"""TIFF compression guard.

libvips' TIFF reader decodes JPEG 2000 tiles with OpenJPEG itself, not
through the jp2kload operation, so blocking loaders does not cover it.
tiff_guard walks every IFD and SubIFD and refuses compressions the product
does not need. These tests build TIFF structures byte by byte.
"""
from __future__ import annotations

import io
import os
import struct
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from tiff_guard import UnsafeTiff, check_tiff, is_tiff

COMPRESSION = 259
SUBIFDS = 330
WIDTH = 256


def _tiff(ifds, *, big=False, order="<", first=None, next_override=None):
    """Builds a TIFF. `ifds` is a list of IFDs; each IFD is a list of
    (tag, type, values). Values that do not fit inline go after the IFD.
    IFD i links to IFD i+1. A value "IFD:n" is replaced by IFD n's offset.
    """
    off_fmt = "Q" if big else "I"
    off_size = 8 if big else 4
    count_fmt = "Q" if big else "H"
    entry_size = 20 if big else 12
    header_size = 16 if big else 8
    type_size = {3: 2, 4: 4, 13: 4, 16: 8, 18: 8}

    # Lay out: header, then each IFD followed by its out-of-line data.
    sizes = []
    for entries in ifds:
        extra = 0
        for _tag, typ, values in entries:
            n = type_size[typ] * len(values)
            if n > off_size:
                extra += n
        sizes.append(struct.calcsize(order + count_fmt) + entry_size * len(entries)
                     + off_size + extra)
    offsets = []
    pos = header_size
    for s in sizes:
        offsets.append(pos)
        pos += s

    def resolve(v):
        return offsets[int(v[4:])] if isinstance(v, str) else v

    out = bytearray()
    if big:
        out += (b"II" if order == "<" else b"MM") + struct.pack(order + "HHHQ", 43, 8, 0,
                                                                  first if first is not None else offsets[0])
    else:
        out += (b"II" if order == "<" else b"MM") + struct.pack(order + "HI", 42,
                                                                  first if first is not None else offsets[0])
    for i, entries in enumerate(ifds):
        base = offsets[i]
        data_pos = base + struct.calcsize(order + count_fmt) + entry_size * len(entries) + off_size
        body = bytearray(struct.pack(order + count_fmt, len(entries)))
        extra = bytearray()
        for tag, typ, values in entries:
            values = [resolve(v) for v in values]
            fmt = {3: "H", 4: "I", 13: "I", 16: "Q", 18: "Q"}[typ]
            raw = struct.pack(order + fmt * len(values), *values)
            body += struct.pack(order + "HH" + ("Q" if big else "I"), tag, typ, len(values))
            if len(raw) <= off_size:
                body += raw.ljust(off_size, b"\0")
            else:
                body += struct.pack(order + off_fmt, data_pos + len(extra))
                extra += raw
        if next_override is not None and i == len(ifds) - 1:
            nxt = next_override
        else:
            nxt = offsets[i + 1] if i + 1 < len(ifds) else 0
        body += struct.pack(order + off_fmt, nxt)
        out += body + extra
    return bytes(out)


def _check(data):
    check_tiff(io.BytesIO(data))


def _ifd(compression):
    return [(WIDTH, 3, [8]), (COMPRESSION, 3, [compression])]


@pytest.mark.parametrize("compression", [1, 2, 3, 4, 5, 7, 8, 32773, 32946])
def test_allowed_compressions_pass(compression):
    _check(_tiff([_ifd(compression)]))


def test_missing_compression_tag_means_none_and_passes():
    _check(_tiff([[(WIDTH, 3, [8])]]))


@pytest.mark.parametrize("compression", [33003, 33004, 33005, 34712, 6, 34661, 50000, 50001])
def test_other_compressions_are_refused(compression):
    with pytest.raises(UnsafeTiff):
        _check(_tiff([_ifd(compression)]))


def test_long_typed_compression_is_read():
    with pytest.raises(UnsafeTiff):
        _check(_tiff([[(COMPRESSION, 4, [34712])]]))


def test_jp2k_in_second_ifd_is_refused():
    with pytest.raises(UnsafeTiff):
        _check(_tiff([_ifd(5), _ifd(34712)]))


def test_multi_page_allowed_passes():
    _check(_tiff([_ifd(5), _ifd(8), _ifd(7)]))


def test_jp2k_in_subifd_is_refused():
    main = _ifd(1) + [(SUBIFDS, 4, ["IFD:1"])]
    # IFD 1 is only reachable as a SubIFD: unlink it from the main chain.
    data = _tiff([main, _ifd(33003)])
    data = _unlink_chain(data)
    with pytest.raises(UnsafeTiff):
        _check(data)


def test_several_subifds_out_of_line_are_all_checked():
    main = _ifd(1) + [(SUBIFDS, 4, ["IFD:1", "IFD:2"])]
    data = _unlink_chain(_tiff([main, _ifd(5), _ifd(33005)]))
    with pytest.raises(UnsafeTiff):
        _check(data)


def _unlink_chain(data):
    """Sets the next-IFD pointer of the first (classic, little-endian) IFD
    to 0, so later IFDs are reachable only through SubIFDs."""
    first = struct.unpack_from("<I", data, 4)[0]
    n = struct.unpack_from("<H", data, first)[0]
    pos = first + 2 + 12 * n
    return data[:pos] + struct.pack("<I", 0) + data[pos + 4:]


@pytest.mark.parametrize("order", ["<", ">"])
def test_bigtiff_both_byte_orders(order):
    _check(_tiff([_ifd(8)], big=True, order=order))
    with pytest.raises(UnsafeTiff):
        _check(_tiff([_ifd(8), _ifd(34712)], big=True, order=order))


def test_bigtiff_subifd_ifd8_type():
    main = _ifd(1) + [(SUBIFDS, 18, ["IFD:1"])]
    data = _tiff([main, _ifd(33003)], big=True)
    first = struct.unpack_from("<Q", data, 8)[0]
    n = struct.unpack_from("<Q", data, first)[0]
    pos = first + 8 + 20 * n
    data = data[:pos] + struct.pack("<Q", 0) + data[pos + 8:]
    with pytest.raises(UnsafeTiff):
        _check(data)


def test_big_endian_classic():
    _check(_tiff([_ifd(7)], order=">"))
    with pytest.raises(UnsafeTiff):
        _check(_tiff([_ifd(33003)], order=">"))


def test_cyclic_ifd_chain_is_refused():
    data = _tiff([_ifd(1), _ifd(1)], next_override=8)  # last IFD points back to the first
    with pytest.raises(UnsafeTiff, match="cycle"):
        _check(data)


def test_self_referencing_subifd_is_refused():
    main = _ifd(1) + [(SUBIFDS, 4, [8])]
    with pytest.raises(UnsafeTiff, match="cycle"):
        _check(_tiff([main]))


@pytest.mark.parametrize("cut", [5, 7, 9, 15, 20])
def test_truncated_file_is_refused(cut):
    data = _tiff([_ifd(1), _ifd(5)])
    with pytest.raises(UnsafeTiff):
        _check(data[:cut])


def test_offset_past_end_is_refused():
    with pytest.raises(UnsafeTiff):
        _check(_tiff([_ifd(1)], first=10_000))


def test_too_many_entries_is_refused():
    data = bytearray(_tiff([_ifd(1)]))
    struct.pack_into("<H", data, 8, 60_000)
    with pytest.raises(UnsafeTiff):
        _check(bytes(data))


def test_too_many_ifds_is_refused():
    with pytest.raises(UnsafeTiff, match="IFDs"):
        _check(_tiff([_ifd(1)] * 300))


def test_compression_with_several_values_is_refused():
    with pytest.raises(UnsafeTiff):
        _check(_tiff([[(COMPRESSION, 3, [1, 34712, 1])]]))


@pytest.mark.parametrize("head,expected", [
    (b"II*\0", True), (b"MM\0*", True), (b"II+\0", True), (b"MM\0+", True),
    (b"\xff\xd8\xff\xe0", False), (b"\x89PNG", False), (b"II", False),
])
def test_is_tiff_by_magic(head, expected):
    assert is_tiff(head) is expected
