"""
Lumio Worker — PSD-Flattening

libvips/pyvips hat keinen nativen PSD-Loader (nur über einen ImageMagick-
Build, der im Standard-Image bewusst fehlt). Damit Photoshop-Dateien
trotzdem als Galerie-Vorschau funktionieren, extrahieren wir hier das
zusammengeführte Composite — also das flachgerechnete Bild, das Photoshop
beim Speichern mit "Maximize Compatibility" ablegt — mit Pillow und
schreiben es als PNG-Zwischendatei. Diese durchläuft anschließend die
normale libvips-Rendition-Pipeline (thumb/preview/web).

Bewusst wird NUR das Composite gelesen, keine Einzel-Layer: für eine
Vorschau ist exakt das gewünscht. Das Original (.psd) bleibt unangetastet
in S3 und steht weiterhin als Download bereit.

Hinweis: Pillow liest klassische PSD (Signatur ``8BPS``, Version 1). Sehr
große PSB-Dateien (Version 2) werden nicht garantiert unterstützt; in dem
Fall schlägt die Verarbeitung kontrolliert fehl (File wird ``failed``).
"""
from __future__ import annotations

from image_limits import ImageTooLargeError

PSD_MAGIC = b"8BPS"  # gilt für .psd und .psb

# Largest composite we flatten, in pixels. Pillow holds the whole composite
# in memory and the conversion below makes copies, so the peak is roughly
# 10-12 bytes per pixel: about 3 GB at this limit. That covers stitched
# panoramas and large print files (200 MP and more) while a few-byte PSD
# that declares 60000 x 60000 pixels can no longer exhaust the worker's
# memory. Pillow's own guard (Image.MAX_IMAGE_PIXELS, ~89 MP warning,
# ~179 MP error) stays untouched for every other image the worker opens.
PSD_MAX_PIXELS = 250_000_000


class PsdTooLargeError(ImageTooLargeError):
    """The PSD declares a composite larger than PSD_MAX_PIXELS.

    Deterministic: retrying the file cannot succeed.
    """


def check_psd_dimensions(size: tuple[int, int]) -> None:
    width, height = size
    if width * height > PSD_MAX_PIXELS:
        raise PsdTooLargeError(
            f"PSD composite too large: {width}x{height} pixels "
            f"(limit {PSD_MAX_PIXELS // 1_000_000} MP)"
        )


def is_psd(path: str) -> bool:
    """True, wenn die Datei mit der PSD/PSB-Signatur beginnt.

    Magic-Byte-Sniff statt Extension, weil das robuster ist (falscher
    Dateiname, generischer Browser-MIME-Type).
    """
    try:
        with open(path, "rb") as fh:
            return fh.read(4) == PSD_MAGIC
    except OSError:
        return False


def flatten_psd_to_png(src_path: str, out_path: str) -> None:
    """Liest das Composite einer PSD und schreibt es als PNG nach out_path.

    Konvertiert CMYK/Graustufen/Palette nach RGB und rechnet Transparenz
    auf weißem Hintergrund flach, damit die nachgelagerten WebP/JPEG-
    Renditions deterministisch sind und keine schwarzen/transparenten
    Ränder zeigen.
    """
    from PIL import Image  # lazy: schwere optionale Abhängigkeit
    from PIL.PsdImagePlugin import PsdImageFile

    # Open with the PSD plugin directly instead of Image.open(): Image.open
    # applies Pillow's process-wide MAX_IMAGE_PIXELS guard, which would
    # reject legitimate composites above ~179 MP, and raising that global
    # (as this function used to do, without restoring it) disabled the
    # guard for every later image in the worker process. The plugin only
    # parses the header here; check_psd_dimensions() applies the PSD limit
    # before any pixel data is read.
    with PsdImageFile(src_path) as im:
        check_psd_dimensions(im.size)
        im.load()
        has_alpha = im.mode in ("RGBA", "LA") or (
            im.mode == "P" and "transparency" in im.info
        )
        if has_alpha:
            rgba = im.convert("RGBA")
            base = Image.new("RGB", rgba.size, (255, 255, 255))
            base.paste(rgba, mask=rgba.split()[-1])
            out = base
        elif im.mode == "RGB":
            out = im
        else:
            # CMYK, L, P (ohne Alpha), I, F → nach RGB
            out = im.convert("RGB")

        # compress_level=1: schnelle, verlustfreie Zwischendatei. Sie wird
        # ohnehin sofort von libvips wieder eingelesen und dann gelöscht.
        out.save(out_path, format="PNG", compress_level=1)
