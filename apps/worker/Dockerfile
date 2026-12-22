# =============================================================================
# Lumio Worker — Dockerfile
# =============================================================================
# Bringt die nativen Dependencies mit, die rawpy, pyvips und ffmpeg brauchen.
#
# Baut auf amd64 UND arm64 (alle System-Libs sind in beiden Debian-Repos,
# rawpy/pyvips haben aarch64-Wheels, EXIF läuft über exiftool). Self-Hoster
# auf ARM (Ampere/Graviton/Apple-Silicon-Docker) bauen einfach nativ mit.
#
# Bookworm explizit gepinnt statt nur python:3.12-slim: der :slim-Alias ist
# auf Debian Trixie gewechselt; mit explizitem Suite-Pin baut der Container
# deterministisch — beim nächsten Debian-Major (Forky) bewusst umstellen.

FROM python:3.12-slim-bookworm AS base

# VIPS_BLOCK_UNTRUSTED: libvips refuses its untrusted loaders (SVG, PDF,
# ImageMagick, JPEG 2000, JPEG XL, ...) in every process of the image. The
# worker code narrows this further, see ALLOWED_LOADERS in imaging.py.
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONPATH=/app \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    VIPS_BLOCK_UNTRUSTED=1

# Native Dependencies:
#   libvips42      — Image-Processing-Bibliothek (pyvips)
#   libraw-bin     — RAW-Decoding-Tools
#   libheif1       — HEIF/HEIC-Support
#   ffmpeg         — Video-Verarbeitung
#   libmagic1      — Mime-Type-Detection (python-magic)
#   exiftool       — EXIF/Aufnahmezeit-Reading (ersetzt pyexiv2, Multi-Arch)
#   libpq5         — Postgres-Client (psycopg)
RUN apt-get update && apt-get install -y --no-install-recommends \
        libvips42 \
        libvips-tools \
        libraw-bin \
        libheif1 \
        ffmpeg \
        libmagic1 \
        exiftool \
        poppler-utils \
        libpq5 \
        tini \
        ca-certificates \
        curl \
        procps \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Build-Dependencies separat installieren, damit das finale Image schlank bleibt
COPY requirements.txt ./
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential \
        libvips-dev \
        libraw-dev \
        libheif-dev \
        libpq-dev \
    && pip install --no-cache-dir -r requirements.txt \
    && apt-get purge -y --auto-remove build-essential libvips-dev libraw-dev libheif-dev libpq-dev \
    && rm -rf /var/lib/apt/lists/*

COPY . .
RUN chmod +x entrypoint.sh

# tini and the entrypoint's bash hold the container's environment (database
# URL, S3 keys). Without read permission on the program file the kernel runs
# them undumpable, so a decoder running as the same user cannot read that
# environment through /proc. The worker's Python processes do the same for
# themselves, see isolation.py.
RUN chmod 0711 /usr/bin/tini /bin/bash

# Run unprivileged. Everything the worker writes goes through Python's
# tempfile (TMPDIR, /tmp by default), so the code under /app stays
# root-owned and read-only. So does the home directory: several programs
# load code or settings from there (Python, exiftool, boto3), and a
# decoder taken over by a crafted file could leave something for them. A
# TMPDIR mounted from the host must be writable for UID 10001; hardware
# encoding through /dev/dri needs the host's render group (group_add, see
# docs/DEVELOPMENT.md, "Hardware video encoding"). NVIDIA device nodes are
# usable without it.
RUN useradd --system --uid 10001 --user-group --no-create-home \
        --home-dir /home/lumio --shell /usr/sbin/nologin lumio \
    && install -d -m 0755 /home/lumio
ENV PYTHONNOUSERSITE=1
USER lumio

# Default-Queue + Heavy + IO bedient + Stream-Consumer
#
# env starts tini a second time on purpose: the container runtime still holds
# capabilities when it starts the first program, so the file mode above only
# takes effect from the next one on. env replaces itself, tini stays PID 1.
ENTRYPOINT ["/usr/bin/env", "/usr/bin/tini", "--"]
CMD ["./entrypoint.sh"]
