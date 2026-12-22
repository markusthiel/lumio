"""
Lumio Worker — RAW decoder process

Started by raw_decoder.decode_raw() as a script, once per file, with an
empty environment. The only place that uses rawpy/LibRaw. Must not import
any other worker module.

    raw_child.py <source> <output.jpg> <max pixels>

Writes the embedded preview or a demosaiced image as JPEG to the output
path and prints one JSON object: {"method", "width", "height"},
{"too_large"} or {"error"}.
"""
from __future__ import annotations

import json
import os
import resource
import sys

# Hard limits for this process.
#   AS      a 150 MP sensor (the largest on the market) needs about 2 GB
#   CPU     summed over all threads; raw_decoder.TIMEOUT_S bounds the wall time
#   FSIZE   the JPEG, see raw_decoder.MAX_JPEG_BYTES
#   CORE    a core dump would write the decoder's memory to disk
LIMITS = {
    "AS": 4 * 1024**3,
    "CPU": 1800,
    "FSIZE": 512 * 1024**2,
    "NOFILE": 64,
    "CORE": 0,
}

# What Python and rawpy raise when LIMITS["AS"] is reached.
OUT_OF_MEMORY = ("MemoryError", "LibRawUnsufficientMemoryError", "LibRawTooBigError")


def apply_limits() -> None:
    for name, value in LIMITS.items():
        if name == "AS" and sys.platform == "darwin":
            continue  # macOS (development only) refuses to set it
        limit = getattr(resource, f"RLIMIT_{name}")
        hard = resource.getrlimit(limit)[1]
        if hard != resource.RLIM_INFINITY:
            value = min(value, hard)
        resource.setrlimit(limit, (value, value))


def decode(src_path: str, out_jpeg: str, max_pixels: int) -> dict:
    # Every OpenMP/BLAS thread reserves address space for its stack.
    os.environ["OMP_NUM_THREADS"] = str(min(8, os.cpu_count() or 1))
    os.environ["OPENBLAS_NUM_THREADS"] = "1"
    import imageio.v3 as iio
    import rawpy

    with rawpy.imread(src_path) as raw:
        # The real sensor dimensions; the embedded preview is often smaller.
        result = {"width": int(raw.sizes.width), "height": int(raw.sizes.height)}

        # 1. Try the embedded preview
        try:
            thumb = raw.extract_thumb()
            if thumb.format == rawpy.ThumbFormat.JPEG:
                with open(out_jpeg, "wb") as f:
                    f.write(thumb.data)
                return {"method": "embedded_jpeg", **result}
            if thumb.format == rawpy.ThumbFormat.BITMAP:
                # ndarray -> JPEG via imageio
                iio.imwrite(out_jpeg, thumb.data, extension=".jpg", quality=92)
                return {"method": "embedded_bitmap", **result}
        except Exception:
            # No or an unsupported preview; some builds also throw other
            # exceptions here. The demosaic below decides.
            pass

        # 2. Full demosaic -- slow, but reliable. Holds the whole sensor
        # image in memory; the preview above does not, so a larger file with
        # a preview still works.
        sizes = raw.sizes
        if max(sizes.raw_width * sizes.raw_height, sizes.width * sizes.height) > max_pixels:
            return {"too_large": True}
        rgb = raw.postprocess(
            use_camera_wb=True,
            no_auto_bright=False,
            output_bps=8,
        )
        iio.imwrite(out_jpeg, rgb, extension=".jpg", quality=92)
        return {"method": "demosaic", **result}


def main() -> None:
    try:
        apply_limits()
        result = decode(sys.argv[1], sys.argv[2], int(sys.argv[3]))
    except Exception as err:
        if type(err).__name__ in OUT_OF_MEMORY:
            result = {"too_large": True}
        else:
            result = {"error": f"{type(err).__name__}: {err}"[:300]}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
