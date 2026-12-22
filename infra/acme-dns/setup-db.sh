#!/bin/sh
# =============================================================================
# Lumio — database for acme-dns (only for wildcard certificates)
# =============================================================================
# Creates the Postgres role and database acme-dns uses, with a random
# password, and writes the password to infra/acme-dns/config.local.cfg (created
# from the template config.cfg if it does not exist).
#
# On an installation that already uses acme-dns it only replaces the password;
# registered accounts and certificates are kept. Restart acme-dns afterwards.
# Can be run again at any time. See docs/WILDCARD.md.
set -eu

cd "$(dirname "$0")/../.."
CONFIG=infra/acme-dns/config.local.cfg

[ -f "$CONFIG" ] || cp infra/acme-dns/config.cfg "$CONFIG"
if ! grep -q '^connection = "postgres://acme_dns:[^@]*@' "$CONFIG"; then
    echo "$CONFIG has no line 'connection = \"postgres://acme_dns:...@...\"'." >&2
    echo "Copy the [database] section from infra/acme-dns/config.cfg and run this again." >&2
    exit 1
fi

[ -w "$CONFIG" ] || { echo "$CONFIG is not writable." >&2; exit 1; }

PASSWORD=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')

# Through stdin, so the password does not show up in the process list.
docker compose exec -T postgres \
    sh -c 'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<SQL
SELECT 'CREATE ROLE acme_dns LOGIN'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'acme_dns') \gexec
ALTER ROLE acme_dns PASSWORD '$PASSWORD';
SELECT 'CREATE DATABASE acme_dns OWNER acme_dns'
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'acme_dns') \gexec
REVOKE CONNECT, TEMPORARY ON DATABASE acme_dns FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE :"DBNAME" FROM PUBLIC;
SQL

# Written in place: the container has this very file mounted.
NEW=$(sed "s|^\(connection = \"postgres://acme_dns:\)[^@]*@|\1$PASSWORD@|" "$CONFIG")
printf '%s\n' "$NEW" > "$CONFIG"
chmod 600 "$CONFIG"

echo "Database access for acme-dns is set up, the password is in $CONFIG."
echo "If acme-dns is already running: docker compose --profile wildcard restart acme_dns"
