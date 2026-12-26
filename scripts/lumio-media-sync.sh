#!/usr/bin/env bash
#
# lumio-media-sync.sh — spiegelt den Bild/Video-Bucket (lumio-prod) per
# rclone zu Backblaze B2 (anderer Provider). Läuft wöchentlich per Cron.
#
# rclone-Remotes vorher mit `rclone config` anlegen:
#   - "hetzner" -> Lumio-Bucket (S3, Endpoint fsn1.your-objectstorage.com)
#   - "b2"      -> Backblaze B2
# Siehe docs/BACKUP.md.
#
# Konfiguration: /etc/lumio-backup.env  (teilt sich die Datei mit lumio-backup.sh)
#
set -euo pipefail

CONFIG="${LUMIO_BACKUP_CONFIG:-/etc/lumio-backup.env}"
# shellcheck disable=SC1090
[[ -r "$CONFIG" ]] && source "$CONFIG"

SRC="${RCLONE_SRC:-hetzner:lumio-prod}"
DST="${RCLONE_DST:-b2:lumio-media-backup}"
BWLIMIT="${RCLONE_BWLIMIT:-50M}"

HC_URL="${MEDIA_HEALTHCHECK_URL:-}"
ping_hc() { [[ -n "$HC_URL" ]] && curl -fsS -m 10 --retry 3 "${HC_URL}${1:-}" >/dev/null 2>&1 || true; }

# Status-Datei für die Super-Admin-Ampel (gleiches Format wie das DB-Backup):
#   Zeile 1: letzter erfolgreicher Lauf (oder "never"), Zeile 2: Größe im Ziel
#   Zeile 3: target|<Ziel>|ok/failed|<dieser Lauf>|<letzter Erfolg>
STATUS_FILE="${MEDIA_STATUS_FILE:-/backup/lumio/media-status.txt}"
SYNC_OK=0
BYTES=""

on_exit() {
  local now first="never" result="failed"
  set +e
  now="$(date -u +%FT%TZ)"
  if [[ $SYNC_OK -eq 1 ]]; then
    first="$now"; result="ok"
  elif [[ -r "$STATUS_FILE" ]]; then
    first="$(sed -n '1p' "$STATUS_FILE")"
    BYTES="$(sed -n '2p' "$STATUS_FILE")"
  fi
  first="${first:-never}"
  mkdir -p "$(dirname "$STATUS_FILE")"
  printf '%s\n%s\ntarget|%s|%s|%s|%s\n' "$first" "$BYTES" "$DST" "$result" "$now" \
    "$([[ "$first" == "never" ]] || echo "$first")" > "${STATUS_FILE}.tmp"
  chmod 644 "${STATUS_FILE}.tmp"
  mv -f "${STATUS_FILE}.tmp" "$STATUS_FILE"
  if [[ $SYNC_OK -ne 1 ]]; then
    echo "[$now] MEDIA-SYNC FEHLGESCHLAGEN" >&2
    ping_hc /fail
    exit 1
  fi
  echo "[$now] Media-Sync fertig"
  ping_hc
}
trap on_exit EXIT

ping_hc /start
echo "[$(date -u +%FT%TZ)] Media-Sync ${SRC} -> ${DST}"

# sync = exakte Spiegelung: im SRC gelöschte Dateien verschwinden auch im DST.
# Bei B2 werden sie dort nur ausgeblendet und als alte Version weiter
# gespeichert UND berechnet, bis eine Lifecycle-Regel am Bucket sie ablaufen
# lässt. Diese Regel unbedingt setzen, siehe docs/BACKUP.md, Abschnitt 3.
rclone sync "$SRC" "$DST" \
  --bwlimit "$BWLIMIT" \
  --transfers 4 \
  --fast-list \
  --stats-one-line
SYNC_OK=1

# Die Größe ist best-effort — ein Fehler hier darf den erfolgreichen Sync
# nicht als fehlgeschlagen markieren.
BYTES="$(rclone size "$DST" --json 2>/dev/null | sed -n 's/.*"bytes":\([0-9]\+\).*/\1/p' || true)"
