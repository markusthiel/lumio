"""
Lumio Worker — EXIF metadata

Reads the capture timestamp (DateTimeOriginal) from the original file via
exiftool (installed in the worker image). Best-effort: on missing/broken
EXIF or an unsupported format this returns None -- processing must NEVER
fail because of it.

Also reads the ORIGINAL-file content hash (and byte size) the Lightroom
Publish-Service plug-in embeds into a custom XMP field of the uploaded
JPEG (see apps/lightroom-plugin/lumio.lrdevplugin/JpegXmp.lua), so
Selection-Import can match a photo back to the Lightroom catalog by
content when the filename alone isn't enough (renamed file, or several
masters sharing a basename). The size is a cheap pre-filter Selection-
Import checks (a plain file-size stat) before hashing a rename-recovery
candidate's full content. Only ever present for files published that
way -- absent for everything else (browser uploads, upload-links, older
plug-in versions).

Used by process_file (JPEG/PNG/HEIC/TIFF) and process_raw (CR2/NEF/
ARW/CR3/...). exiftool reads EXIF from practically every RAW container too;
for unsupported formats it simply returns nothing -> None.

Why exiftool instead of pyexiv2: exiftool is a pure Perl-tool dependency
(multi-arch, in every Debian repo for amd64 AND arm64), whereas pyexiv2
only ships a precompiled x86_64 wheel and so blocked ARM builds. exiftool
also covers more formats (including CR3). Functionally identical: we read
the exact same date tags in the same priority order.

The returned datetime is NAIVE (local camera time, no timezone). For
sorting within a gallery -- typically one shoot, one camera -- that is
consistent and sufficient; timezone normalization would be over-engineering.
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
from datetime import datetime

import structlog

from isolation import tool_env

log = structlog.get_logger(__name__)

# Preferred tags: capture > digitization > file modification date.
# exiftool names (EXIF group made explicit, so no other group with the same
# tag name slips in):
#   EXIF:DateTimeOriginal  == Exif.Photo.DateTimeOriginal
#   EXIF:CreateDate        == Exif.Photo.DateTimeDigitized
#   EXIF:ModifyDate        == Exif.Image.DateTime
_DATE_TAGS = (
    "DateTimeOriginal",
    "CreateDate",
    "ModifyDate",
)

# EXIF date format after exiftool normalization: "YYYY:MM:DD HH:MM:SS".
_EXIF_DT_FMT = "%Y:%m:%d %H:%M:%S"

# exiftool must not hang forever on a pathological file.
_EXIFTOOL_TIMEOUT_S = 30

# Custom XMP tags written by JpegXmp.lua (namespace "lumio", see there).
# Verified empirically: exiftool exposes an unregistered/custom XMP
# namespace's flat properties out of the box -- no .ExifTool_config needed
# -- and with only one tag of each name in play, "-j" flattens them to
# these bare keys (group-qualified: "XMP-lumio:OriginalMD5",
# "XMP-lumio:OriginalSize").
_ORIGINAL_MD5_TAG_KEY = "OriginalMD5"
_ORIGINAL_MD5_RE = re.compile(r"^[0-9a-f]{32}$")
_ORIGINAL_SIZE_TAG_KEY = "OriginalSize"


def _parse_exif_datetime(value: str) -> datetime | None:
    if not value:
        return None
    # Only accept "YYYY:MM:DD HH:MM:SS"; some cameras append
    # sub-seconds/timezone offsets that strptime doesn't like.
    v = value.strip()[:19]
    # Filter out placeholder/empty values ("0000:00:00 00:00:00").
    if v.startswith("0000") or len(v) < 19:
        return None
    try:
        return datetime.strptime(v, _EXIF_DT_FMT)
    except (ValueError, TypeError):
        return None


def _run_exiftool(src_path: str) -> dict | None:
    """Single exiftool invocation gathering everything this module can
    extract: the date tags for _taken_at_from_record() and the custom
    Lumio content-hash/size tags for _original_md5_from_record() and
    _original_size_from_record(). Returns the raw JSON record, or None on
    any failure (missing exiftool, timeout, bad JSON, unsupported format)
    -- every extractor below treats that as "nothing available", never as
    an error.
    """
    if shutil.which("exiftool") is None:
        log.warning("exif.exiftool_unavailable")
        return None

    # One exiftool call, JSON output, date tags normalized to the
    # canonical format. -j only returns keys for tags that actually exist,
    # so we can pick unambiguously in priority order (unlike -s3, where the
    # mapping would be ambiguous).
    cmd = [
        "exiftool",
        "-j",                       # JSON
        "-n",                       # no "pretty" conversions
        "-d", _EXIF_DT_FMT,         # date tags to YYYY:MM:DD HH:MM:SS
        "-EXIF:DateTimeOriginal",
        "-EXIF:CreateDate",
        "-EXIF:ModifyDate",
        "-XMP-lumio:OriginalMD5",
        "-XMP-lumio:OriginalSize",
        # Camera data for the studio metadata filter (#91).
        "-EXIF:Make",
        "-EXIF:Model",
        "-EXIF:LensModel",
        "-EXIF:FocalLength",
        "-EXIF:FocalLengthIn35mmFormat",
        # Keywords, e.g. from Lightroom (#99). Hierarchical keywords come
        # as "Parent|Child|Leaf" in lr:HierarchicalSubject.
        "-XMP-dc:Subject",
        "-XMP-lr:HierarchicalSubject",
        src_path,
    ]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            env=tool_env(),
            timeout=_EXIFTOOL_TIMEOUT_S,
            check=False,
        )
    except subprocess.TimeoutExpired:
        log.info("exif.exiftool_timeout", path=src_path)
        return None
    except Exception as err:  # pragma: no cover - defensive
        log.info("exif.exiftool_failed", err=str(err))
        return None

    if not proc.stdout.strip():
        return None

    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as err:
        log.info("exif.json_parse_failed", err=str(err))
        return None

    if not isinstance(data, list) or not data:
        return None
    record = data[0]
    return record if isinstance(record, dict) else None


def _taken_at_from_record(record: dict | None) -> datetime | None:
    if not record:
        return None
    for tag in _DATE_TAGS:
        raw = record.get(tag)
        if not raw:
            continue
        dt = _parse_exif_datetime(str(raw))
        if dt is not None:
            return dt
    return None


def _original_md5_from_record(record: dict | None) -> str | None:
    if not record:
        return None
    raw = record.get(_ORIGINAL_MD5_TAG_KEY)
    if not raw:
        return None
    value = str(raw).strip().lower()
    if not _ORIGINAL_MD5_RE.match(value):
        # Defensive: a stray/corrupt tag should never propagate as a
        # plausible-looking hash into exif.lumio.originalMd5.
        log.info("exif.original_md5_malformed", value=value[:64])
        return None
    return value


def _original_size_from_record(record: dict | None) -> int | None:
    if not record:
        return None
    raw = record.get(_ORIGINAL_SIZE_TAG_KEY)
    if raw is None:
        return None
    try:
        value = int(raw)
    except (TypeError, ValueError):
        log.info("exif.original_size_malformed", value=str(raw)[:64])
        return None
    if value <= 0:
        log.info("exif.original_size_malformed", value=value)
        return None
    return value


def extract_taken_at(src_path: str) -> datetime | None:
    """Capture timestamp from the original's EXIF data.

    Returns a naive datetime or None. Never throws -- every failure (no
    EXIF, broken EXIF, unknown format, exiftool missing) results in None
    plus a log entry.
    """
    return _taken_at_from_record(_run_exiftool(src_path))


def extract_original_md5(src_path: str) -> str | None:
    """MD5 of the ORIGINAL master file, as embedded by the Lightroom
    plug-in's Publish-Service into a custom XMP field of the uploaded
    JPEG. Only present for files published via that plug-in from this
    feature onward; None for everything else -- never throws.
    """
    return _original_md5_from_record(_run_exiftool(src_path))


def extract_original_size(src_path: str) -> int | None:
    """Byte size of the ORIGINAL master file, as embedded by the Lightroom
    plug-in's Publish-Service alongside extract_original_md5() (same custom
    XMP field, see JpegXmp.lua). Used as a cheap pre-filter by Selection-
    Import before hashing a rename-recovery candidate's full content. None
    for everything else -- never throws.
    """
    return _original_size_from_record(_run_exiftool(src_path))


def extract_metadata(src_path: str) -> tuple[datetime | None, str | None, int | None]:
    """Like calling extract_taken_at() and extract_original_md5() (plus the
    paired original file size, see _original_size_from_record) together,
    but with a SINGLE exiftool invocation. Use this at call sites that need
    more than one of these, so a file isn't run through exiftool twice.
    """
    record = _run_exiftool(src_path)
    return (
        _taken_at_from_record(record),
        _original_md5_from_record(record),
        _original_size_from_record(record),
    )


# ---------------------------------------------------------------------------
# Camera data (#91) and keywords (#99)
# ---------------------------------------------------------------------------

# Upper bounds so a broken or hostile file can't flood the tag table.
_MAX_KEYWORDS = 100
_MAX_KEYWORD_LEN = 100
_MAX_KEYWORD_DEPTH = 6


def _clean_str(value, max_len: int = 120) -> str | None:
    if value is None:
        return None
    v = " ".join(str(value).replace("\x00", " ").split())
    if not v:
        return None
    return v[:max_len]


def _camera_from_record(record: dict | None) -> dict:
    """Camera data as stored under files.exif->'camera'. Keys are only
    present when the file has the value:
      camera       "Canon EOS R5" (make prefix not doubled)
      lens         "RF24-70mm F2.8 L IS USM"
      focalLength  focal length in mm (float, as set on the lens)
      focalLength35  35-mm equivalent (int), when the camera writes it
    """
    if not record:
        return {}
    out: dict = {}
    make = _clean_str(record.get("Make"), 60)
    model = _clean_str(record.get("Model"), 80)
    if model and make:
        # Many cameras repeat the make in the model ("Canon EOS R5"), some
        # don't ("NIKON CORPORATION" + "NIKON Z 6_2"); Sony writes
        # "SONY" + "ILCE-7M4". Prefix the brand's first word only when the
        # model doesn't already start with it.
        brand = make.split()[0]
        if not model.lower().startswith(brand.lower()):
            model = f"{brand} {model}"
    camera = model or make
    if camera:
        out["camera"] = camera
    lens = _clean_str(record.get("LensModel"), 120)
    if lens and lens not in ("----", "0"):
        out["lens"] = lens
    try:
        fl = float(record.get("FocalLength"))
        if 0 < fl < 10000:
            out["focalLength"] = round(fl, 1)
    except (TypeError, ValueError):
        pass
    try:
        fl35 = round(float(record.get("FocalLengthIn35mmFormat")))
        if 0 < fl35 < 10000:
            out["focalLength35"] = fl35
    except (TypeError, ValueError):
        pass
    return out


def _as_list(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, list):
        return [str(v) for v in value if v is not None]
    return [str(value)]


def _keyword_paths_from_record(record: dict | None) -> list[list[str]]:
    """Keywords as paths, e.g. [["Orte", "Deutschland", "Berlin"],
    ["Hochzeit"]].

    lr:HierarchicalSubject ("Orte|Deutschland|Berlin") gives the structure.
    dc:Subject is the flat list Lightroom writes alongside -- usually the
    same names plus every parent level. A flat keyword only becomes its own
    path when it doesn't already appear in a hierarchical one, so
    "Deutschland" doesn't show up twice.
    """
    if not record:
        return []
    paths: list[list[str]] = []
    seen: set[tuple[str, ...]] = set()
    in_hierarchy: set[str] = set()

    def add(parts: list[str]) -> None:
        clean = [p for p in (_clean_str(x, _MAX_KEYWORD_LEN) for x in parts) if p]
        clean = clean[:_MAX_KEYWORD_DEPTH]
        if not clean:
            return
        key = tuple(p.casefold() for p in clean)
        if key in seen:
            return
        seen.add(key)
        paths.append(clean)

    for raw in _as_list(record.get("HierarchicalSubject")):
        parts = raw.split("|")
        add(parts)
        for p in parts:
            c = _clean_str(p, _MAX_KEYWORD_LEN)
            if c:
                in_hierarchy.add(c.casefold())
    for raw in _as_list(record.get("Subject")):
        # Some tools put several keywords into one string, separated by
        # comma or semicolon.
        for part in raw.replace(";", ",").split(","):
            c = _clean_str(part, _MAX_KEYWORD_LEN)
            if c and c.casefold() not in in_hierarchy:
                add([c])
    return paths[:_MAX_KEYWORDS]


class PhotoMeta:
    """Everything extract_all() reads from one exiftool call."""

    __slots__ = (
        "camera",
        "keyword_paths",
        "original_md5",
        "original_size",
        "taken_at",
    )

    def __init__(self, record: dict | None) -> None:
        self.taken_at = _taken_at_from_record(record)
        self.original_md5 = _original_md5_from_record(record)
        self.original_size = _original_size_from_record(record)
        self.camera = _camera_from_record(record)
        self.keyword_paths = _keyword_paths_from_record(record)


def extract_all(src_path: str) -> PhotoMeta:
    """Capture date, Lightroom-plugin hash/size, camera data and keywords
    from a SINGLE exiftool call. Never throws -- missing values stay
    None/empty."""
    return PhotoMeta(_run_exiftool(src_path))
