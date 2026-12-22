#!/bin/bash
# Lumio Worker — Entrypoint
#
# Startet parallel:
#   1) Celery-Worker, die die eigentlichen Tasks ausführen (one per lane)
#   2) Stream-Consumer, der API-Jobs aus Redis pollt und an Celery weiterreicht
#
# Alle Prozesse teilen sich den Container. Stirbt einer, soll der Container
# stoppen (Docker startet ihn neu). Wir lösen das mit einem simplen wait + trap.
#
# Bash statt /bin/sh, weil `wait -n` bash-spezifisch ist. Auf Debian ist
# /bin/sh = dash, das die Option nicht kennt. bash ist im base-slim-Image
# vorinstalliert.

set -e

LOG_LEVEL="${LOG_LEVEL:-info}"
CONCURRENCY="${WORKER_CONCURRENCY:-4}"
# Slots der Fast-Lane (Bild-Renditions, Webhooks). Bewusst klein:
# die Jobs sind kurz; 2 Slots reichen, damit Uploads sichtbar fluessig
# verarbeitet werden, ohne der Heavy-Lane nennenswert CPU zu nehmen.
FAST_CONCURRENCY="${WORKER_FAST_CONCURRENCY:-2}"
# Slots of the ZIP lane (queue "io"). A ZIP of a large gallery takes a long
# time, so ZIPs never share slots with other jobs. They mostly wait for the
# storage and need little CPU.
ZIP_CONCURRENCY="${WORKER_ZIP_CONCURRENCY:-2}"

PIDS=()

shutdown() {
    echo "[lumio-worker] shutting down"
    for pid in "${PIDS[@]}"; do
        kill -TERM "$pid" 2>/dev/null || true
    done
    wait
}
trap shutdown TERM INT

start_zip_lane() {
    echo "[lumio-worker] starting celery zip lane (concurrency=$ZIP_CONCURRENCY, queues=io)"
    celery -A app worker \
        -n "zip@%h" \
        -l "$LOG_LEVEL" \
        -c "$ZIP_CONCURRENCY" \
        -Q "io" &
    PIDS+=($!)
}

if [ -n "${WORKER_QUEUES:-}" ]; then
    # Explizite Queue-Liste gesetzt (Multi-Node-Setups, z.B. reine
    # Celery-Nodes ohne CLIP mit "default,heavy,io"): EIN Worker-Prozess
    # with WORKER_CONCURRENCY slots. If "io" is listed next to other queues,
    # it moves to the ZIP lane, otherwise ZIPs could take all slots.
    WORKER_QUEUES="${WORKER_QUEUES// /}"
    OTHER_QUEUES=",$WORKER_QUEUES,"
    OTHER_QUEUES="${OTHER_QUEUES//,io,/,}"
    OTHER_QUEUES="${OTHER_QUEUES#,}"
    OTHER_QUEUES="${OTHER_QUEUES%,}"
    if [ -n "$OTHER_QUEUES" ] && [ "$OTHER_QUEUES" != "$WORKER_QUEUES" ]; then
        start_zip_lane
        WORKER_QUEUES="$OTHER_QUEUES"
    fi
    echo "[lumio-worker] starting celery (concurrency=$CONCURRENCY, queues=$WORKER_QUEUES) and stream consumer"
    celery -A app worker \
        -l "$LOG_LEVEL" \
        -c "$CONCURRENCY" \
        -Q "$WORKER_QUEUES" &
    PIDS+=($!)
else
    # Standard (Single-Node, Self-Hosting): DREI Lanes, damit langlaufende
    # Video-/RAW-/ML-Jobs die kurzen Bild-Renditions nicht aushungern.
    # Vorher teilten sich alle Queues die gleichen Slots — drei Video-
    # Transcodings + Auto-Tagging konnten die komplette Kapazitaet belegen,
    # und simple Thumbnails warteten minutenlang ("Wird verarbeitet...").
    # The same happened with two large ZIPs in the fast lane.
    echo "[lumio-worker] starting celery fast lane (concurrency=$FAST_CONCURRENCY, queues=default)"
    celery -A app worker \
        -n "fast@%h" \
        -l "$LOG_LEVEL" \
        -c "$FAST_CONCURRENCY" \
        -Q "default" &
    PIDS+=($!)

    start_zip_lane

    echo "[lumio-worker] starting celery heavy lane (concurrency=$CONCURRENCY, queues=heavy,ml)"
    celery -A app worker \
        -n "heavy@%h" \
        -l "$LOG_LEVEL" \
        -c "$CONCURRENCY" \
        -Q "heavy,ml" &
    PIDS+=($!)
fi

# Stream-Consumer im Hintergrund
python consumer.py &
PIDS+=($!)

# wait -n gibt zurueck, sobald EIN Prozess stirbt — dann alles beenden,
# damit Docker den Container sauber neu startet.
wait -n
echo "[lumio-worker] one of the processes died — exiting"
shutdown
exit 1
