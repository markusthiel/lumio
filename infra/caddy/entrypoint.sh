#!/bin/sh
# =============================================================================
# Lumio Caddy Entrypoint
# =============================================================================
# Das acmedns-Plugin liest seine Credentials-Datei bereits beim Caddy-START
# (Provision der TLS-Automation-Policy) — auch wenn der Wildcard-Block auf
# einer toten Adresse liegt und nie benutzt wird. Auf einem frischen Clone
# existiert infra/caddy/secrets/acmedns.json aber nicht (gitignored), und
# Caddy würde in einer Restart-Schleife hängen (ERR_CONNECTION_REFUSED).
#
# Deshalb: existiert die echte Datei, nutzen wir sie (Produktions-Setup mit
# Wildcard-TLS, unverändert). Fehlt sie, zeigen wir auf eine eingebackene
# Dummy-Datei — syntaktisch valide, inhaltlich unbenutzt, weil der
# Wildcard-Block ohne LUMIO_WILDCARD_HOST auf 127.0.0.2:9 tot ist. Wer die
# Wildcard aktiviert, ohne die echte Datei anzulegen, bekommt bei der
# DNS-Challenge eine klare Fehlermeldung statt eines Startabbruchs.
#
# ACMEDNS_CONFIG kann auch von außen gesetzt werden und gewinnt dann.
set -eu

if [ -z "${ACMEDNS_CONFIG:-}" ]; then
	if [ -f /etc/caddy/secrets/acmedns.json ]; then
		ACMEDNS_CONFIG=/etc/caddy/secrets/acmedns.json
	else
		ACMEDNS_CONFIG=/etc/caddy/acmedns-fallback.json
		echo "[lumio:caddy] Hinweis: keine secrets/acmedns.json gefunden — nutze Dummy-Fallback." \
			"Nur relevant, falls LUMIO_WILDCARD_HOST aktiviert werden soll (siehe docs/MULTI_TENANT.md)." >&2
	fi
fi
export ACMEDNS_CONFIG

# -----------------------------------------------------------------------------
# Docker gateway: whose forwarded visitor address the Caddyfile ignores
# -----------------------------------------------------------------------------
# On a network without IPv6, Docker hands IPv6 connections to Caddy from the
# address of the network's gateway. It is private and thus covered by
# LUMIO_TRUSTED_PROXIES=private_ranges, but the sender is a visitor, not a
# proxy. The address differs per host, so it is looked up here. Docker Desktop
# uses its own gateway for all visitors; the name below only exists there.
#
# LUMIO_TRUST_DOCKER_GATEWAY=true switches this off (proxy on the same host).
case "${LUMIO_TRUST_DOCKER_GATEWAY:-false}" in
	[Tt][Rr][Uu][Ee] | [Yy][Ee][Ss] | 1) TRUST_GATEWAY=1 ;;
	[Ff][Aa][Ll][Ss][Ee] | [Nn][Oo] | 0) TRUST_GATEWAY= ;;
	*)
		TRUST_GATEWAY=
		echo "[lumio:caddy] LUMIO_TRUST_DOCKER_GATEWAY: expected true or false," \
			"got \"$LUMIO_TRUST_DOCKER_GATEWAY\". Using false." >&2
		;;
esac
if [ -n "$TRUST_GATEWAY" ]; then
	# Matches no client.
	LUMIO_UNTRUSTED_GATEWAYS=255.255.255.255/32
else
	LUMIO_UNTRUSTED_GATEWAYS=$(
		{
			ip -4 route show default
			ip -6 route show default
		} 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "via") print $(i + 1) }' | sort -u | tr '\n' ' '
	)
	# Nothing found: believe no private address rather than the wrong one.
	[ -n "$LUMIO_UNTRUSTED_GATEWAYS" ] || LUMIO_UNTRUSTED_GATEWAYS=private_ranges
	DESKTOP_GATEWAY=$(timeout 3 getent ahostsv4 gateway.docker.internal 2>/dev/null | awk 'NR == 1 { print $1 }') || true
	LUMIO_UNTRUSTED_GATEWAYS="$LUMIO_UNTRUSTED_GATEWAYS $DESKTOP_GATEWAY"
fi
export LUMIO_UNTRUSTED_GATEWAYS

# Whether private addresses are trusted as a whole (private_ranges, the default,
# or any listed range with private addresses) or only single proxies, see
# @private_visitor in the Caddyfile. A range can contain visitors, too.
LUMIO_PRIVATE_PROXIES=255.255.255.255/32
for entry in ${LUMIO_TRUSTED_PROXIES:-private_ranges}; do
	case "$entry" in
		private_ranges | */[0-9]) LUMIO_PRIVATE_PROXIES=private_ranges ;;
		*/32 | */128)
			# One address, except that /32 is a whole network in IPv6.
			case "$entry" in [Ff][CcDd]*:*/32) LUMIO_PRIVATE_PROXIES=private_ranges ;; esac
			;;
		10.*/* | 127.*/* | 192.168.*/* | 172.1[6-9].*/* | 172.2[0-9].*/* | 172.3[01].*/* | [Ff][CcDd]*:*/*)
			LUMIO_PRIVATE_PROXIES=private_ranges
			;;
	esac
done
export LUMIO_PRIVATE_PROXIES

if [ "$#" -eq 0 ]; then
	set -- caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
fi
exec "$@"
