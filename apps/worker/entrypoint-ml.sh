#!/bin/sh
# Lumio Worker — start of the ML image
#
# The worker runs as lumio (UID 10001) like in the standard image. The model
# cache is a volume, though, and volumes from versions that ran as root belong
# to root. So this script starts as root, hands the cache over once, and gives
# up root for good before tini and the worker start.
#
# Started with another user ("user:" in Compose), it only starts the worker.
set -eu

if [ "$(id -u)" != 0 ]; then
    # env: see the comment about tini and bash in the Dockerfile.
    exec /usr/bin/env /usr/bin/tini -- "$@"
fi

CACHE="${LUMIO_MODEL_CACHE:-/tmp/lumio_models}"
mkdir -p "$CACHE"
if [ "$(stat -c %u "$CACHE")" != "$(id -u lumio)" ]; then
    echo "[lumio-worker] handing the model cache $CACHE over to the user lumio"
    # -depth: the directory itself comes last, so an interrupted run starts over.
    find "$CACHE" -xdev -depth -exec chown -h lumio:lumio {} + ||
        echo "[lumio-worker] could not change the owner of $CACHE; new models cannot be stored there" >&2
fi

# Keep the groups added with group_add (render devices), except root's own.
GROUPS_KEPT=$(id -g lumio)
for gid in $(id -G); do
    [ "$gid" = 0 ] || GROUPS_KEPT="$GROUPS_KEPT,$gid"
done

exec setpriv --reuid=lumio --regid=lumio --groups="$GROUPS_KEPT" --bounding-set=-all \
    /usr/bin/env HOME=/home/lumio USER=lumio /usr/bin/tini -- "$@"
