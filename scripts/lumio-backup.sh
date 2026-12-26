#!/usr/bin/env bash
#
# lumio-backup.sh — Postgres-Backup für Lumio (Weg A: restic, Dual-Repo).
#
# Läuft auf dem HAUPTSERVER per Cron. Sichert die Postgres-DB + .env
# verschlüsselt in ZWEI restic-Repos:
#   1) Hetzner Object Storage (zweiter Bucket)
#   2) Backblaze B2 (anderer Provider → echtes 3-2-1, überlebt Hetzner-Ausfall)
#
# Schreibt nach jedem Lauf eine Status-Datei (auch bei Fehlern, mit Ergebnis je
# Ziel), die die Super-Admin-Backup-Ampel über BACKUP_STATUS_PATH liest und aus
# der Lumio bei Problemen eine Mail an die Super-Admins macht. Pingt außerdem
# optional einen Dead-Man's-Switch (healthchecks.io).
#
# Konfiguration: /etc/lumio-backup.env  (NICHT im Repo — siehe *.env.example)
# Doku:          docs/BACKUP.md
#
set -euo pipefail

CONFIG="${LUMIO_BACKUP_CONFIG:-/etc/lumio-backup.env}"
if [[ ! -r "$CONFIG" ]]; then
  echo "FEHLER: Config $CONFIG nicht lesbar." >&2
  exit 1
fi
# shellcheck disable=SC1090
source "$CONFIG"

: "${LUMIO_DIR:?LUMIO_DIR fehlt in der Config}"
: "${RESTIC_PASSWORD_FILE:?RESTIC_PASSWORD_FILE fehlt in der Config}"

# Jedes Ziel ist einzeln abschaltbar: Repo-Zeile leer lassen. Mindestens
# eines muss gesetzt sein.
HETZNER_RESTIC_REPO="${HETZNER_RESTIC_REPO:-}"
B2_RESTIC_REPO="${B2_RESTIC_REPO:-}"
TARGETS=()
if [[ -n "$HETZNER_RESTIC_REPO" ]]; then
  : "${HETZNER_S3_KEY:?HETZNER_S3_KEY fehlt}" "${HETZNER_S3_SECRET:?HETZNER_S3_SECRET fehlt}"
  TARGETS+=("Hetzner")
fi
if [[ -n "$B2_RESTIC_REPO" ]]; then
  # Nur das B2-Backend von restic braucht die Keys hier. Über rclone
  # (rclone:b2:...) kommen sie aus der rclone-Config.
  if [[ "$B2_RESTIC_REPO" == b2:* ]]; then
    : "${B2_KEY_ID:?B2_KEY_ID fehlt}" "${B2_APP_KEY:?B2_APP_KEY fehlt}"
  fi
  TARGETS+=("Backblaze B2")
fi
if [[ ${#TARGETS[@]} -eq 0 ]]; then
  echo "FEHLER: Kein Backup-Ziel gesetzt (HETZNER_RESTIC_REPO / B2_RESTIC_REPO)." >&2
  exit 1
fi

STATUS_FILE="${STATUS_FILE:-/backup/lumio/status.txt}"
PG_SERVICE="${PG_SERVICE:-postgres}"
PG_USER="${PG_USER:-lumio}"
PG_DB="${PG_DB:-lumio}"
RETENTION=(--keep-daily "${KEEP_DAILY:-7}" --keep-weekly "${KEEP_WEEKLY:-4}" --keep-monthly "${KEEP_MONTHLY:-6}")

HC_URL="${HEALTHCHECK_URL:-}"
ping_hc() {  # $1 = "" (Erfolg) | "/start" | "/fail"
  [[ -n "$HC_URL" ]] && curl -fsS -m 10 --retry 3 "${HC_URL}${1:-}" >/dev/null 2>&1 || true
}

# --- Status-Datei für die Super-Admin-Ampel ---------------------------------
#   Zeile 1: Zeitpunkt des letzten Laufs, bei dem ALLE Ziele geklappt haben
#            (oder "never")
#   Zeile 2: Größe des Dumps in Bytes
#   danach je Ziel: target|<Name>|ok/failed|<dieser Lauf>|<letzter Erfolg>
declare -A RESULT=()

last_success() {  # $1 = Ziel; leer, wenn es noch keinen Erfolg gab
  [[ -r "$STATUS_FILE" ]] || return 0
  if grep -q '^target|' "$STATUS_FILE"; then
    awk -F'|' -v n="$1" '$1=="target" && $2==n {print $5}' "$STATUS_FILE"
  else
    # Altes Format: Zeile 1 gab es nur, wenn alle Ziele geklappt haben.
    sed -n '1p' "$STATUS_FILE"
  fi
}

write_status() {
  local now all_ok=1 first="never" size="" lines="" name
  now="$(date -u +%FT%TZ)"
  if [[ -r "$STATUS_FILE" ]]; then
    first="$(sed -n '1p' "$STATUS_FILE")"
    size="$(sed -n '2p' "$STATUS_FILE")"
  fi
  for name in "${TARGETS[@]}"; do
    if [[ "${RESULT[$name]:-failed}" == "ok" ]]; then
      lines+="target|${name}|ok|${now}|${now}"$'\n'
    else
      all_ok=0
      lines+="target|${name}|failed|${now}|$(last_success "$name")"$'\n'
    fi
  done
  if [[ $all_ok -eq 1 ]]; then first="$now"; size="${DUMP_SIZE:-}"; fi
  mkdir -p "$(dirname "$STATUS_FILE")"
  printf '%s\n%s\n%s' "${first:-never}" "$size" "$lines" > "${STATUS_FILE}.tmp"
  chmod 644 "${STATUS_FILE}.tmp"
  mv -f "${STATUS_FILE}.tmp" "$STATUS_FILE"
}

# Läuft bei JEDEM Ende des Skripts, auch bei einem Abbruch mittendrin (z.B.
# pg_dump schlägt fehl): aufräumen, Status schreiben, Alarm auslösen. Ein
# ERR-Trap reicht dafür nicht, er greift nicht innerhalb von Funktionen.
WORKDIR=""
on_exit() {
  local code=$? name failed=()
  set +e
  [[ -n "$WORKDIR" ]] && rm -rf "$WORKDIR"
  for name in "${TARGETS[@]}"; do
    [[ "${RESULT[$name]:-failed}" == "ok" ]] || failed+=("$name")
  done
  write_status
  if [[ $code -ne 0 || ${#failed[@]} -gt 0 ]]; then
    echo "[$(date -u +%FT%TZ)] BACKUP FEHLGESCHLAGEN: ${failed[*]:-unbekannt}" >&2
    ping_hc /fail
    exit 1
  fi
  echo "[$(date -u +%FT%TZ)] Lumio-Backup fertig"
  ping_hc
}
trap on_exit EXIT

ping_hc /start
echo "[$(date -u +%FT%TZ)] Lumio-Backup startet"
WORKDIR="$(mktemp -d /tmp/lumio-dump.XXXXXX)"

# 1) Postgres-Dump (custom format, komprimiert)
cd "$LUMIO_DIR"
timeout --foreground --kill-after=60 "${RESTIC_TIMEOUT:-1h}" \
  docker compose exec -T "$PG_SERVICE" pg_dump -U "$PG_USER" "$PG_DB" -Fc -Z 9 > "$WORKDIR/lumio.dump"
DUMP_SIZE="$(stat -c%s "$WORKDIR/lumio.dump")"
echo "  Dump: ${DUMP_SIZE} Bytes"

# 2) .env mitsichern (Secrets + S3-Creds — für Restore unverzichtbar)
if [[ -r "$LUMIO_DIR/.env" ]]; then
  cp "$LUMIO_DIR/.env" "$WORKDIR/env.backup"
fi

# 3) In die restic-Repos sichern. RESTIC_REPOSITORY + Credentials werden
#    vor jedem Aufruf gesetzt; das Passwort ist für alle Repos gleich.
#    Ein ausgefallenes Ziel hält die anderen nicht auf.
export RESTIC_PASSWORD_FILE

# Zeitlimit je restic-Aufruf. Ein hängender Upload wartet sonst endlos: kein
# Fehler, kein Alarm, und das nächste Ziel kommt nie dran.
restic() {
  timeout --foreground --signal=INT --kill-after=60 "${RESTIC_TIMEOUT:-1h}" restic "$@"
  local code=$?
  if [[ $code -eq 124 || $code -eq 137 ]]; then
    echo "  FEHLER: restic $1 nach ${RESTIC_TIMEOUT:-1h} abgebrochen (Zeitlimit)" >&2
  fi
  return $code
}

backup_to() {  # $1 = Anzeigename
  echo "  -> restic backup ($1)"
  # Entfernt nur verwaiste Sperren, z.B. nach einem abgebrochenen Lauf.
  restic unlock --quiet || return 1
  restic backup "$WORKDIR" --tag scheduled --host lumio-prod --quiet || return 1
  # --group-by host,tags ist nötig: restic gruppiert sonst auch nach Pfad,
  # und der ist wegen mktemp bei jedem Lauf ein anderer. Jeder Snapshot wäre
  # dann seine eigene Gruppe und es würde nie etwas gelöscht.
  restic forget --host lumio-prod --tag scheduled --group-by host,tags \
    "${RETENTION[@]}" --prune --quiet || return 1
  # Wöchentliche Integritätsprüfung (montags, 5% der Daten lesen)
  if [[ "$(date +%u)" == "1" ]]; then
    if ! restic check --read-data-subset=5% --quiet; then
      echo "  WARNUNG: restic check ($1) meldete Probleme — manuell prüfen!" >&2
      return 1
    fi
  fi
}

run_target() {  # $1 = Anzeigename
  if backup_to "$1"; then
    RESULT["$1"]=ok
  else
    RESULT["$1"]=failed
    echo "  FEHLER: Ziel $1 fehlgeschlagen" >&2
  fi
}

# 3a) Hetzner Object Storage (S3-Backend)
if [[ -n "$HETZNER_RESTIC_REPO" ]]; then
  export AWS_ACCESS_KEY_ID="$HETZNER_S3_KEY" AWS_SECRET_ACCESS_KEY="$HETZNER_S3_SECRET"
  export RESTIC_REPOSITORY="$HETZNER_RESTIC_REPO"
  run_target "Hetzner"
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
fi

# 3b) Backblaze B2 (über rclone oder das B2-Backend von restic)
if [[ -n "$B2_RESTIC_REPO" ]]; then
  export B2_ACCOUNT_ID="${B2_KEY_ID:-}" B2_ACCOUNT_KEY="${B2_APP_KEY:-}"
  export RESTIC_REPOSITORY="$B2_RESTIC_REPO"
  run_target "Backblaze B2"
fi

# 4) Status-Datei, Meldung und Healthcheck-Ping: siehe on_exit.
