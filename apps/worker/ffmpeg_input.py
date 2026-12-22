"""Input options for every ffmpeg/ffprobe call in the worker.

Uploaded videos are untrusted. Two ffmpeg features let a crafted file make
ffmpeg open more than the one input it was given:

- protocols: a playlist or reference inside the file can point at http://,
  rtmp://, concat:, ... and so turn the worker into an SSRF client against
  internal services;
- demuxers: an HLS playlist (m3u8), an ffconcat list or an image2 pattern
  is detected from the file content, whatever the extension, and makes
  ffmpeg read further files. With the file protocol allowed, a playlist
  uploaded as a "video" could pull arbitrary local files from the worker
  (secrets in /proc/self/environ, config, other tenants' temp files) into
  the rendered output.

So every input gets both a protocol whitelist and a demuxer whitelist, and
a limit on the frame size, because a decoder keeps many frames in memory.
Build ffmpeg/ffprobe inputs only through the helpers below; the test
tests/test_ffmpeg_input.py fails if a module passes "-i" itself.
"""
from __future__ import annotations

from os import PathLike
from urllib.parse import urlsplit

# Local inputs are plain files in the task's temp directory.
LOCAL_PROTOCOLS = "file"

# Demuxers for the video containers the API classifies as "video"
# (apps/api/src/services/filekind.ts: mp4 m4v mov avi mkv webm wmv flv mts
# m2ts, plus video/* MIME types such as 3gp, mpg, ogv, ts). None of them
# opens further inputs: the mov demuxer ignores external data references
# unless enable_drefs is set, which we never do. Playlist and list demuxers
# (hls, concat, image2, ...) are deliberately missing.
_UPLOADED_VIDEO_DEMUXERS = (
    "mov", "mp4", "m4a", "3gp", "3g2", "mj2",
    "matroska", "webm",
    "avi",
    "asf",        # wmv
    "flv",
    "mpegts",     # ts, mts, m2ts
    "mpeg",       # mpg, vob
    "mpegvideo",  # m2v (MPEG video elementary stream)
    "ogg",
    "mxf",
    "dv",
)
UPLOADED_VIDEO_FORMATS = ",".join(_UPLOADED_VIDEO_DEMUXERS)

# Largest frame ffmpeg decodes: covers 8K (7680x4320) and 8192x8192 VR.
MAX_VIDEO_PIXELS = 8192 * 8192

# Files the worker wrote itself (web MP4 rendition).
MP4_FORMATS = "mov,mp4,m4a,3gp,3g2,mj2"

# Images the worker wrote itself (sprite sheet, poster).
JPEG_FORMATS = "image2,jpeg_pipe,mjpeg"

_REMOTE_PROTOCOLS = {
    "https": "https,tls,tcp",
    "http": "http,tcp",
}


def local_input_args(path: str | PathLike[str], *,
                     formats: str = UPLOADED_VIDEO_FORMATS) -> list[str]:
    """Options plus "-i <path>" for a local file."""
    return [
        "-protocol_whitelist", LOCAL_PROTOCOLS,
        "-format_whitelist", formats,
        "-max_pixels", str(MAX_VIDEO_PIXELS),
        "-i", str(path),
    ]


def remote_input_args(url: str, *, formats: str) -> list[str]:
    """Options plus "-i <url>" for a presigned object-storage URL.

    Only the URL's own scheme (and the transports it needs) is allowed, so
    nothing inside the stream can redirect ffmpeg to another protocol.
    """
    scheme = urlsplit(url).scheme.lower()
    protocols = _REMOTE_PROTOCOLS.get(scheme)
    if protocols is None:
        raise ValueError(f"unsupported input URL scheme: {scheme!r}")
    return [
        "-protocol_whitelist", protocols,
        "-format_whitelist", formats,
        "-max_pixels", str(MAX_VIDEO_PIXELS),
        "-i", url,
    ]
