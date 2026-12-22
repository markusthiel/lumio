# =============================================================================
# Lumio Worker — ML-Variante mit CLIP-Auto-Tagging
# =============================================================================
#
# Erbt vom regulaeren Worker-Dockerfile und installiert zusaetzlich
# PyTorch + open_clip_torch. Bietet einen Container der CLIP-basiertes
# KI-Auto-Tagging machen kann.
#
# Build:
#   docker build -f apps/worker/Dockerfile.ml -t lumio-worker:ml .
#
# Oder via Compose-Override:
#   docker compose -f docker-compose.yml \
#                  -f docker-compose.prod.yml \
#                  -f docker-compose.ml.yml \
#                  build worker
#
# Image-Groesse: Standard-Worker ~1 GB, mit ML ~2.5 GB.
# Modell wird beim ERSTEN Job runtergeladen (~150 MB CLIP-ViT-B/32) und
# in /tmp/lumio_models/clip gecacht. Bei Container-Neustart erneuter
# Download — fuer Persistenz Volume mounten auf /tmp/lumio_models.

FROM python:3.12-slim-bookworm

# VIPS_BLOCK_UNTRUSTED: libvips refuses its untrusted loaders (SVG, PDF,
# ImageMagick, JPEG 2000, JPEG XL, ...) in every process of the image. The
# worker code narrows this further, see ALLOWED_LOADERS in imaging.py.
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONPATH=/app \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    VIPS_BLOCK_UNTRUSTED=1 \
    LUMIO_CLIP_ENABLED=1 \
    LUMIO_MODEL_CACHE=/tmp/lumio_models

# Native Dependencies — identisch zum Standard-Worker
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

# Standard-Requirements + ML-Requirements (PyTorch CPU-only)
#
# torch-Quelle ist architekturabhaengig (TARGETARCH wird von BuildKit
# automatisch gesetzt):
#   amd64 -> download.pytorch.org/whl/cpu  (schlanker CPU-only-Build ohne
#            CUDA-Ballast; dieser Index hat NUR x86_64-Wheels)
#   arm64 -> Default-PyPI  (torch/torchvision liefern dort aarch64-Wheels,
#            die ohnehin CPU-only sind — der cpu-Index hat kein aarch64)
ARG TARGETARCH
COPY apps/worker/requirements.txt apps/worker/requirements-ml.txt ./
RUN ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && pip install --upgrade pip \
    && pip install -r requirements.txt \
    && if [ "$ARCH" = "arm64" ]; then \
           pip install -r requirements-ml.txt; \
       else \
           pip install --extra-index-url https://download.pytorch.org/whl/cpu \
               -r requirements-ml.txt; \
       fi

# Same unprivileged user as in the standard image, with a home directory that
# belongs to root (see the comments there).
RUN useradd --system --uid 10001 --user-group --no-create-home \
        --home-dir /home/lumio --shell /usr/sbin/nologin lumio \
    && install -d -m 0755 /home/lumio
ENV PYTHONNOUSERSITE=1

# Modell-Cache-Verzeichnis. Wird beim ersten Job befuellt; via Volume
# mountbar fuer Persistenz ueber Container-Restarts. A new volume takes the
# owner over from here, an existing one is handled by entrypoint-ml.sh.
RUN install -d -o lumio -g lumio /tmp/lumio_models

COPY apps/worker /app

# Healthy while Celery runs. The pattern must match the command in entrypoint.sh.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ps aux | grep -v grep | grep -q "celery -A app worker" || exit 1

# WICHTIG: gleiches Startskript wie das Standard-Worker-Image. Das
# entrypoint.sh startet Celery UND den Stream-Consumer parallel.
# Wenn wir hier nur 'celery worker' starten wuerden, kaemen Stream-Jobs
# (z.B. Re-Tag-Galerie aus dem Studio) nie an — die Tasks waeren zwar
# registriert, aber kein Prozess wuerde sie aus Redis lesen.
RUN chmod +x /app/entrypoint.sh /app/entrypoint-ml.sh

# Hide the environment of tini and bash from decoders, as in the standard
# image (see the comment there).
RUN chmod 0711 /usr/bin/tini /bin/bash

# No USER line: entrypoint-ml.sh starts as root to hand an existing model
# cache over, then switches to lumio and starts tini and the command below.
ENTRYPOINT ["/app/entrypoint-ml.sh"]
CMD ["/app/entrypoint.sh"]
