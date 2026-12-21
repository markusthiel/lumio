"""
Lumio Worker — TIFF compression guard

libvips' TIFF reader hands JPEG 2000 compressed tiles (Compression 33003,
33004, 33005, 34712) straight to OpenJPEG. It does that inside tiffload,
not through the jp2kload operation, so blocking loaders in imaging.vips()
and VIPS_BLOCK_UNTRUSTED do not stop it. A "photo.jpg" that is really
such a TIFF would reach a decoder libvips marks as untrusted.

check_tiff() walks every IFD, including SubIFDs, with a small bounded
parser and refuses any compression outside ALLOWED_COMPRESSIONS. A TIFF
it cannot walk within its limits is refused too. Detection is by content
(magic bytes), never by file name.
"""
from __future__ import annotations

import struct
from typing import BinaryIO

# Compressions libtiff decodes itself and that real-world photo and scan
# TIFFs use:
#   1 none, 2/3/4 CCITT (bilevel scanner output), 5 LZW, 7 JPEG,
#   8 and 32946 Deflate, 32773 PackBits.
# Left out on purpose: 6 (old-style JPEG, obsolete since 1995 and libtiff's
# most bug-prone codec), JPEG 2000 (33003/33004/33005/34712, decoded by
# OpenJPEG outside the loader block), and codecs no photo tool the product
# targets writes by default (JBIG 34661, LZMA 34925, ZSTD 50000, WebP 50001,
# LERC 34887, ...).
ALLOWED_COMPRESSIONS = frozenset({1, 2, 3, 4, 5, 7, 8, 32773, 32946})

MAX_IFDS = 256
MAX_ENTRIES = 4096

_COMPRESSION = 259
_SUBIFDS = 330

# TIFF field types that can hold IFD offsets / compression values, with
# their size in bytes and struct code.
_TYPES = {
    3: (2, "H"),   # SHORT
    4: (4, "I"),   # LONG
    13: (4, "I"),  # IFD
    16: (8, "Q"),  # LONG8 (BigTIFF)
    18: (8, "Q"),  # IFD8 (BigTIFF)
}


class UnsafeTiff(ValueError):
    """The TIFF uses a compression the worker does not decode, or it could
    not be walked within the parser's limits."""


def is_tiff(head: bytes) -> bool:
    return head[:4] in (b"II*\0", b"MM\0*", b"II+\0", b"MM\0+")


def _read(f: BinaryIO, offset: int, size: int) -> bytes:
    f.seek(offset)
    data = f.read(size)
    if len(data) != size:
        raise UnsafeTiff("truncated TIFF")
    return data


def check_tiff(f: BinaryIO) -> None:
    """Raises UnsafeTiff unless every IFD and SubIFD of the TIFF in `f`
    (a seekable binary file) uses an allowed compression. Returns quietly
    for content that is not TIFF."""
    f.seek(0)
    head = f.read(16)
    if not is_tiff(head):
        return
    order = "<" if head[:2] == b"II" else ">"
    big = head[2:4] in (b"+\0", b"\0+")
    if big:
        if len(head) < 16:
            raise UnsafeTiff("truncated TIFF")
        offset_size, zero, first = struct.unpack(order + "HHQ", head[4:16])
        if offset_size != 8 or zero != 0:
            raise UnsafeTiff("bad BigTIFF header")
        off_code, count_fmt, entry_size = "Q", "Q", 20
    else:
        if len(head) < 8:
            raise UnsafeTiff("truncated TIFF")
        first = struct.unpack(order + "I", head[4:8])[0]
        off_code, count_fmt, entry_size = "I", "H", 12
    off_size = struct.calcsize(off_code)
    count_size = struct.calcsize(count_fmt)

    pending = [first]
    seen: set[int] = set()
    while pending:
        offset = pending.pop()
        if offset == 0:
            continue
        if offset in seen:
            raise UnsafeTiff("IFD cycle")
        seen.add(offset)
        if len(seen) > MAX_IFDS:
            raise UnsafeTiff("too many IFDs")

        count = struct.unpack(order + count_fmt, _read(f, offset, count_size))[0]
        if count > MAX_ENTRIES:
            raise UnsafeTiff("too many IFD entries")
        table = _read(f, offset + count_size, count * entry_size + off_size)

        for i in range(count):
            entry = table[i * entry_size:(i + 1) * entry_size]
            tag, typ = struct.unpack(order + "HH", entry[:4])
            if tag not in (_COMPRESSION, _SUBIFDS):
                continue
            n = struct.unpack(order + ("Q" if big else "I"), entry[4:4 + off_size])[0]
            value_field = entry[4 + off_size:]
            if typ not in _TYPES:
                raise UnsafeTiff(f"unexpected type {typ} for tag {tag}")
            size, code = _TYPES[typ]
            if n > MAX_IFDS:
                raise UnsafeTiff(f"too many values for tag {tag}")
            total = size * n
            if total <= off_size:
                raw = value_field[:total]
            else:
                where = struct.unpack(order + off_code, value_field)[0]
                raw = _read(f, where, total)
            values = struct.unpack(order + code * n, raw)
            if tag == _COMPRESSION:
                if n != 1:
                    raise UnsafeTiff("compression with several values")
                if values[0] not in ALLOWED_COMPRESSIONS:
                    raise UnsafeTiff(f"TIFF compression {values[0]} not allowed")
            else:
                pending.extend(values)

        pending.append(struct.unpack(order + off_code, table[count * entry_size:])[0])
