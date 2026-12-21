"""
Lumio Worker — ZIP-Hilfen

Zwei Zwecke: sichere Eintragsnamen (``safe_entry_name``) und die
ZIP64-Entscheidung pro Archiv-Eintrag (``prepare_entry``).

Hintergrund. Wir schreiben Einträge gestreamt (``zf.open(zinfo, "w")``),
damit ein 4-GB-Video nicht erst komplett in den Speicher muss. Pythons
``zipfile`` entscheidet aber schon BEIM ÖFFNEN des Eintrags, ob es die
32-Bit- oder die ZIP64-Felder schreibt, und zwar anhand von
``zinfo.file_size``:

    zip64 = force_zip64 or (zinfo.file_size * 1.05 > ZIP64_LIMIT)

Bei einem frisch gebauten ``ZipInfo`` ist ``file_size`` 0 — also fällt der
Eintrag auf 32 Bit zurück. Beim Schließen zählt ``zipfile`` nach, was
tatsächlich durchgelaufen ist, und wirft ab 2 GiB (ZIP64_LIMIT = 2^31-1):

    RuntimeError: File size too large, try using force_zip64

``allowZip64=True`` auf der ``ZipFile`` hilft dagegen NICHT — das erlaubt
ZIP64 nur, es aktiviert es nicht pro Eintrag.

Der Fehler fällt erst, nachdem die Datei komplett aus S3 gezogen und in
die Tempdatei geschrieben wurde. Bei einem 3,5-GB-Video heißt das: einige
Minuten Arbeit, dann Abbruch.

Auch das Aufteilen in mehrere Teil-ZIPs rettet hier nichts: eine einzelne
Datei landet immer ganz in einem Teil, egal wie klein der Cap gesetzt ist.

Deshalb: bekannte Größe in ``zinfo.file_size`` eintragen und ab 1 GiB
(oder bei unbekannter Größe) ZIP64 erzwingen. Kleine Einträge bleiben
bewusst 32-bittig, damit reine Foto-Archive auch für betagte Entpacker
maximal kompatibel bleiben.
"""
from __future__ import annotations

import re
import unicodedata
import zipfile

# ---------------------------------------------------------------------------
# Entry names
# ---------------------------------------------------------------------------
# File names are user input (studio uploads, plug-ins and upload-link
# guests). zipfile.ZipInfo keeps "../", leading "/", backslashes, drive
# letters and control characters as they are, so a stored name like
# "../../.bashrc" became an entry that extracts outside the target folder.
# Every entry name built from a stored name goes through safe_entry_name().
# The API cleans names with the same rules at upload init
# (apps/api/src/lib/filename.ts); this is the second line of defence for
# names stored before that and for names from other sources (S3 keys).

#: Longest entry name in UTF-8 bytes. File systems allow 255 per path
#: component; the rest leaves room for de-duplication suffixes.
MAX_ENTRY_NAME_BYTES = 200

_FALLBACK_NAME = "file"
_MAX_EXT_CHARS = 16

# C0/C1 control characters, DEL, line/paragraph separators, BOM/zero-width
# no-break space and bidi controls (U+202E turns "photo<RLO>gpj.exe" into
# "photoexe.jpg" on screen).
_INVISIBLE = re.compile(
    "[\x00-\x1f\x7f-\x9f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]"
)
# Spaces trimmed at the ends. Spelled out (not \s / str.strip) so the API's
# lib/filename.ts trims exactly the same characters.
_SPACES = "[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]"
_LEADING_SPACES = re.compile(f"^{_SPACES}+")
_TRAILING_SPACES_DOTS = re.compile(f"(?:{_SPACES}|\\.)+$")
_ONLY_SPACES = re.compile(f"^{_SPACES}*$")
# Not allowed in Windows file names; ":" also selects an NTFS stream.
_WINDOWS_INVALID = re.compile(r'[<>:"|?*]')
_WINDOWS_RESERVED = re.compile(
    "^(con|prn|aux|nul|conin\\$|conout\\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$",
    re.IGNORECASE,
)


def _split_ext(name: str) -> tuple[str, str]:
    """Extension of up to _MAX_EXT_CHARS code points, else none."""
    dot = name.rfind(".")
    if 0 < dot and len(name) - dot <= _MAX_EXT_CHARS:
        return name[:dot], name[dot:]
    return name, ""


def _truncate_utf8(text: str, max_bytes: int) -> str:
    """Cut to at most max_bytes of UTF-8 on a code point boundary; if the
    cut would separate a base character from its combining marks, drop
    the whole sequence."""
    cut = text.encode("utf-8")[:max_bytes].decode("utf-8", errors="ignore")
    while cut and len(cut) < len(text) and unicodedata.category(text[len(cut)]).startswith("M"):
        cut = cut[:-1]
    return cut


def _trim(text: str) -> str:
    return _TRAILING_SPACES_DOTS.sub("", _LEADING_SPACES.sub("", text))


def safe_entry_name(name: str | None) -> str:
    """One safe path component for a ZIP entry, derived from ``name``.

    Keeps the base name only (both separators), drops control, BOM and
    bidi characters, replaces characters Windows refuses, trims leading
    spaces and trailing dots/spaces, maps empty/"."/".." to "file",
    prefixes Windows device names and trims long names while keeping the
    extension. The Unicode form is left as it is (no normalisation): the
    Lightroom plug-in matches stored names byte for byte and macOS names
    may be NFD. Idempotent: a second pass returns the same name.
    """
    text = _INVISIBLE.sub("", name or "")
    parts = [p for p in re.split(r"[\\/]", text) if not _ONLY_SPACES.match(p)]
    text = parts[-1] if parts else ""
    text = _trim(_WINDOWS_INVALID.sub("_", text))
    if not text:
        return _FALLBACK_NAME

    stem, ext = _split_ext(text)
    budget = MAX_ENTRY_NAME_BYTES - len(ext.encode("utf-8"))
    stem = _trim(_truncate_utf8(_trim(stem), budget)) or _FALLBACK_NAME
    if _WINDOWS_RESERVED.match(stem.split(".", 1)[0]):
        stem = "_" + stem
    return stem + ext


#: Ab dieser bekannten Einzeldateigröße wird ZIP64 erzwungen. Die harte
#: Grenze liegt bei 2 GiB; 1 GiB lässt Luft, falls die in der DB
#: hinterlegte Größe leicht danebenliegt.
ZIP64_FORCE_THRESHOLD_BYTES = 1024 * 1024 * 1024


def prepare_entry(zinfo: zipfile.ZipInfo, size_bytes: int | None) -> bool:
    """Setzt die bekannte Größe am Eintrag und liefert ``force_zip64``.

    ``size_bytes`` darf ``None`` oder 0 sein (Größe unbekannt) — dann wird
    ZIP64 erzwungen, weil wir nicht wissen, was kommt.

    Rückgabe direkt an ``zf.open(zinfo, "w", force_zip64=...)`` durchreichen.
    """
    try:
        declared = int(size_bytes or 0)
    except (TypeError, ValueError):
        declared = 0
    if declared > 0:
        # zipfile überschreibt das beim Schließen mit der real geschriebenen
        # Menge; hier zählt nur, dass die Entscheidung oben stimmt.
        zinfo.file_size = declared
        return declared >= ZIP64_FORCE_THRESHOLD_BYTES
    return True
