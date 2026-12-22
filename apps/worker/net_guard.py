"""
Lumio Worker — SSRF guard for outgoing webhook requests

Counterpart of apps/api/src/lib/ssrf-guard.ts. The worker makes the actual
(repeated) webhook POSTs and may run on a node inside the private network
with access to Redis and Postgres. Without this a studio owner could point a
webhook at internal targets.

  1) https only.
  2) Every address the host resolves to must be globally routable.
  3) The connection goes to exactly the addresses that were checked. There is
     no second lookup that could answer differently (DNS rebinding). Host
     header and TLS server name still come from the URL.
  4) Redirects are not followed.

The API applies the same rule. Both are tested against
tests/fixtures/outbound_addresses.json.
"""
from __future__ import annotations

import contextlib
import ipaddress
import socket
import ssl
import threading
import time
from http.client import HTTPException, HTTPSConnection
from urllib.parse import urlsplit


class BlockedTargetError(Exception):
    """The URL is not https, or its host has no or not only public addresses."""


# Written out instead of using ipaddress.is_global: its answer changes between
# Python versions, and it calls 6to4, site-local and multicast addresses global.
_BLOCKED = [
    ipaddress.ip_network(net)
    for net in (
        "0.0.0.0/8",  # "this" network
        "10.0.0.0/8",  # private
        "100.64.0.0/10",  # shared address space: CGNAT, Tailscale, Alibaba metadata
        "127.0.0.0/8",  # loopback
        "168.63.129.16/32",  # Azure platform services, despite the public range
        "169.254.0.0/16",  # link-local, cloud metadata
        "172.16.0.0/12",  # private
        "192.0.0.0/24",  # IETF protocol assignments, Oracle metadata
        "192.0.2.0/24",  # documentation
        "192.88.99.0/24",  # 6to4 relay
        "192.168.0.0/16",  # private
        "198.18.0.0/15",  # benchmarking
        "198.51.100.0/24",  # documentation
        "203.0.113.0/24",  # documentation
        "224.0.0.0/4",  # multicast
        "240.0.0.0/4",  # reserved, broadcast
        "2001::/23",  # IETF protocol assignments, Teredo
        "2001:db8::/32",  # documentation
        "2002::/16",  # 6to4, embeds an IPv4 address
        "3fff::/20",  # documentation
    )
]
# Only this range is handed out for global unicast. Everything outside it is
# blocked: loopback, NAT64, unique local, link-local, multicast, ...
_GLOBAL_UNICAST_V6 = ipaddress.ip_network("2000::/3")


def _ip_is_blocked(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return True
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip not in _GLOBAL_UNICAST_V6:
            return True
    return any(ip in net for net in _BLOCKED)


def _resolve_public(host: str, port: int) -> list[str]:
    """The host's addresses. Raises if one of them is not public, because a
    host could mix a public and an internal one."""
    try:
        infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except (OSError, UnicodeError) as err:
        raise BlockedTargetError("host did not resolve") from err
    addresses = list(dict.fromkeys(info[4][0] for info in infos))
    if not addresses or any(_ip_is_blocked(ip) for ip in addresses):
        raise BlockedTargetError("host has a blocked address")
    return addresses


def _tls_context() -> ssl.SSLContext:
    return ssl.create_default_context()


class _CheckedHTTPSConnection(HTTPSConnection):
    """Connects to the given addresses instead of looking the host up."""

    def __init__(self, host: str, port: int, addresses: list[str], deadline: float):
        super().__init__(host, port)
        self._addresses = addresses
        self._deadline = deadline
        self._watchdog: threading.Timer | None = None

    def _remaining(self) -> float:
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("deadline exceeded")
        return remaining

    def connect(self) -> None:
        error: OSError | None = None
        for address in self._addresses:
            try:
                sock = socket.create_connection((address, self.port), self._remaining())
                break
            except OSError as err:
                error = err
        else:
            raise error or OSError("no address")
        try:
            # Python applies this to the TLS handshake as a whole.
            sock.settimeout(self._remaining())
            self.sock = _tls_context().wrap_socket(sock, server_hostname=self.host)
        except BaseException:
            sock.close()
            raise
        # From here on the socket timeout only limits a single read.
        self._watchdog = threading.Timer(self._remaining(), self._abort)
        self._watchdog.daemon = True
        self._watchdog.start()

    def _abort(self) -> None:
        """Runs in the watchdog's thread and ends a read that is waiting."""
        if (sock := self.sock) is not None:
            with contextlib.suppress(OSError):
                socket.socket.shutdown(sock, socket.SHUT_RDWR)

    def stop_watchdog(self) -> None:
        if self._watchdog is not None:
            self._watchdog.cancel()


def post_public_https(
    url: str, body: bytes, headers: dict[str, str], *, timeout: float
) -> int:
    """POSTs to a public https target and returns the HTTP status. The
    response body is discarded, a redirect is returned like any other status.
    timeout covers the whole request, not each step: a server that keeps
    sending a little would otherwise hold the worker for as long as it likes.

    Raises BlockedTargetError if the target is not allowed, otherwise OSError
    or http.client.HTTPException if the request fails."""
    deadline = time.monotonic() + timeout
    try:
        parts = urlsplit(url)
        host, port = parts.hostname, parts.port or 443
    except ValueError as err:
        raise BlockedTargetError("invalid url") from err
    if parts.scheme != "https" or not host or "@" in parts.netloc:
        raise BlockedTargetError("not a plain https url")
    if host == "localhost" or host.endswith(".localhost"):
        raise BlockedTargetError("localhost")

    path = parts.path or "/"
    if parts.query:
        path = f"{path}?{parts.query}"
    conn = _CheckedHTTPSConnection(host, port, _resolve_public(host, port), deadline)
    try:
        conn.request("POST", path, body=body, headers=headers)
        status = conn.getresponse().status
    except (OSError, HTTPException) as err:
        if time.monotonic() >= deadline:
            raise TimeoutError("deadline exceeded") from err
        raise
    finally:
        conn.stop_watchdog()
        conn.close()
    # A response cut off by the watchdog can look complete.
    if time.monotonic() >= deadline:
        raise TimeoutError("deadline exceeded")
    return status
