"""
Lumio Worker — keeping secrets away from decoders

The worker's environment holds the database URL, the S3 keys and the Redis
URL. Programs that parse uploads (raw_child.py, ffmpeg, exiftool, pdftoppm)
run as the same user, and Linux lets a process read /proc/<pid>/environ and
the memory of every other process of its user. A decoder taken over by a
crafted file could therefore get the secrets without having them in its own
environment. Two measures here close that:

- make_undumpable(): the worker's own processes opt out, the kernel then
  denies access to their environment and memory.
- tool_env(): external programs are started without the secrets. (An exec
  makes a process dumpable again, so the first measure cannot cover them.)

The Dockerfile does the rest. tini and the entrypoint's bash hold the same
environment and are hidden there. And a decoder can end the worker's
processes, so nothing it can write may be loaded when they start again:
code, home directory and settings belong to root.
"""
from __future__ import annotations

import ctypes
import os
import re
import sys

_PR_SET_DUMPABLE = 4

# By name, so a setting added later is covered as well. Everything else is
# kept: ffmpeg needs PATH and, for hardware encoding, driver variables.
_SECRET_NAME = re.compile(r"^S3_|_URL$|SECRET|PASS|TOKEN|KEY|CREDENTIAL|DSN")


def make_undumpable() -> None:
    """Denies other processes of the same user access to this one's
    environment and memory. Inherited by fork, reset by exec."""
    if sys.platform != "linux":
        return
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(_PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
        err = ctypes.get_errno()
        raise OSError(err, f"prctl(PR_SET_DUMPABLE): {os.strerror(err)}")


def tool_env() -> dict[str, str]:
    """The worker's environment without the secrets, for external programs."""
    return {k: v for k, v in os.environ.items() if not _SECRET_NAME.search(k.upper())}
