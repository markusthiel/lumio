"""
Lumio Worker — how large an image may be

A file of a few kilobytes can declare hundreds of megapixels, and several
decoders hold the whole picture in memory. The size is therefore checked
from the header, before any pixel is decoded.
"""
from __future__ import annotations

# Same limit as for PSDs (psd.PSD_MAX_PIXELS): covers every camera sensor,
# stitched panoramas and large print files.
MAX_IMAGE_PIXELS = 250_000_000

# Decoded size at that limit for 16-bit RGBA, the largest common photo
# format. Bounds files with more channels or wider samples.
MAX_IMAGE_BYTES = MAX_IMAGE_PIXELS * 8


# For a file of known size: up to 32-bit float RGBA.
KNOWN_BYTES_PER_PIXEL = 16


class ImageTooLargeError(ValueError):
    """Decoding the image would need too much memory.

    Deterministic: retrying the file cannot succeed.
    """


def check_image_size(width: int, height: int, bands: int, sample_bytes: int,
                     known_pixels: int = 0) -> None:
    """`known_pixels` is the size at which this very file was processed
    before. It raises both limits up to that size, so that files from before
    the limits existed stay usable. Only for a size the worker measured, not
    for one a file merely declares."""
    allowed = max(MAX_IMAGE_PIXELS, known_pixels)
    allowed_bytes = max(MAX_IMAGE_BYTES, known_pixels * KNOWN_BYTES_PER_PIXEL)
    pixels = width * height
    if pixels > allowed or pixels * bands * sample_bytes > allowed_bytes:
        raise ImageTooLargeError(
            f"image too large: {width}x{height} pixels, {bands} channels of "
            f"{sample_bytes} bytes (limit {allowed // 1_000_000} MP, "
            f"{allowed_bytes // 1_000_000} MB decoded)"
        )
