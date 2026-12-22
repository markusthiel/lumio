"""Which addresses a webhook delivery may reach, and that the connection uses
exactly the address that was checked. The address list is shared with the API
(apps/api/src/lib/ssrf-guard.test.ts), so the two rules cannot drift apart.
"""
from __future__ import annotations

import io
import json
import socket
import threading
import time
from pathlib import Path

import pytest

import net_guard
from net_guard import BlockedTargetError, _ip_is_blocked, post_public_https

VECTORS = json.loads(
    (Path(__file__).parent / "fixtures" / "outbound_addresses.json").read_text()
)
PUBLIC = "8.8.8.8"
PUBLIC_V6 = "2606:4700::1111"


@pytest.mark.parametrize("ip", VECTORS["allowed"])
def test_public_addresses_are_allowed(ip):
    assert _ip_is_blocked(ip) is False


@pytest.mark.parametrize("ip", VECTORS["blocked"])
def test_other_addresses_are_blocked(ip):
    assert _ip_is_blocked(ip) is True


class FakeSocket:
    """Records what is sent and answers with a fixed response."""

    def __init__(self, response: bytes):
        self.sent = b""
        self._response = response

    def sendall(self, data):
        self.sent += bytes(data)

    def settimeout(self, _timeout):
        pass

    def makefile(self, *_args, **_kwargs):
        return io.BytesIO(self._response)

    def close(self):
        pass


@pytest.fixture
def net(monkeypatch):
    """Replaces name lookup, connect and TLS; records how they are used."""

    class Net:
        def __init__(self):
            self.addresses = [PUBLIC]
            self.unreachable: set[str] = set()
            self.response = b"HTTP/1.1 204 No Content\r\n\r\n"
            self.lookups: list[str] = []
            self.connects: list[tuple[str, int]] = []
            self.tls_names: list[str] = []
            self.sock: FakeSocket | None = None

    state = Net()

    def getaddrinfo(host, port, *_args, **_kwargs):
        state.lookups.append(host)
        if not state.addresses:
            raise socket.gaierror("unknown host")
        return [(None, None, None, "", (ip, port)) for ip in state.addresses]

    def create_connection(address, timeout=None, *_args, **_kwargs):
        assert timeout
        state.connects.append(address)
        if address[0] in state.unreachable:
            raise ConnectionRefusedError("refused")
        state.sock = FakeSocket(state.response)
        return state.sock

    class Context:
        def wrap_socket(self, sock, server_hostname=None):
            state.tls_names.append(server_hostname)
            return sock

    monkeypatch.setattr(net_guard.socket, "getaddrinfo", getaddrinfo)
    monkeypatch.setattr(net_guard.socket, "create_connection", create_connection)
    monkeypatch.setattr(net_guard, "_tls_context", Context)
    return state


def post(url):
    return post_public_https(url, b"{}", {"X-Test": "1"}, timeout=5)


def test_connects_to_the_checked_address_with_the_original_name(net):
    assert post("https://hooks.example.com:8443/x?y=1") == 204
    assert net.lookups == ["hooks.example.com"]
    assert net.connects == [(PUBLIC, 8443)]
    assert net.tls_names == ["hooks.example.com"]
    head = net.sock.sent.decode()
    assert head.startswith("POST /x?y=1 HTTP/1.1\r\n")
    assert "\r\nHost: hooks.example.com:8443\r\n" in head
    assert "\r\nX-Test: 1\r\n" in head
    assert "\r\nContent-Length: 2\r\n" in head
    assert head.endswith("\r\n\r\n{}")


def test_default_port_is_not_part_of_the_host_header(net):
    post("https://hooks.example.com")
    head = net.sock.sent.decode()
    assert head.startswith("POST / HTTP/1.1\r\n")
    assert "\r\nHost: hooks.example.com\r\n" in head


def test_tries_the_next_checked_address(net):
    net.addresses = [PUBLIC_V6, PUBLIC]
    net.unreachable = {PUBLIC_V6}
    assert post("https://hooks.example.com/") == 204
    assert net.connects == [(PUBLIC_V6, 443), (PUBLIC, 443)]
    assert net.lookups == ["hooks.example.com"]


def test_reports_a_connection_error_when_no_address_answers(net):
    net.unreachable = {PUBLIC}
    with pytest.raises(OSError):
        post("https://hooks.example.com/")


def test_returns_a_redirect_instead_of_following_it(net):
    net.response = b"HTTP/1.1 302 Found\r\nLocation: https://127.0.0.1/\r\n\r\n"
    assert post("https://hooks.example.com/") == 302
    assert len(net.connects) == 1


@pytest.mark.parametrize(
    "addresses", [["100.64.0.1"], [PUBLIC, "172.18.0.2"], ["::ffff:7f00:1"], []]
)
def test_does_not_connect_to_a_blocked_or_unknown_host(net, addresses):
    net.addresses = addresses
    with pytest.raises(BlockedTargetError):
        post("https://hooks.example.com/")
    assert net.connects == []


@pytest.mark.parametrize(
    "url",
    [
        "http://hooks.example.com/",
        "https://localhost/",
        "https:///x",
        "https://user:pw@hooks.example.com/",
        "https://hooks.example.com:99999/",
        "https://[::1/",
    ],
)
def test_refuses_other_urls(net, url):
    with pytest.raises(BlockedTargetError):
        post(url)
    assert net.connects == []


@pytest.fixture
def slow_server(net, monkeypatch):
    """A server on this machine that sends one piece every 0.1 s."""
    listener = socket.create_server(("127.0.0.1", 0))
    stop = threading.Event()

    def start(first: bytes, piece: bytes):
        def serve():
            conn, _ = listener.accept()
            with conn:
                try:
                    conn.recv(65536)
                    conn.sendall(first)
                    while not stop.wait(0.1):
                        conn.sendall(piece)
                except OSError:
                    pass

        threading.Thread(target=serve, daemon=True).start()

    def connect(_address, timeout=None):
        sock = socket.socket()
        sock.settimeout(timeout)
        sock.connect(listener.getsockname())
        return sock

    monkeypatch.setattr(net_guard.socket, "create_connection", connect)
    yield start
    stop.set()
    listener.close()


@pytest.mark.parametrize(
    ("first", "piece"),
    [
        (b"HTTP/1.1 200 OK\r\n", b"X-Slow: 1\r\n"),
        (b"", b"H"),
        (b"", b"HTTP/1.1 100 Continue\r\n\r\n"),
    ],
)
def test_the_timeout_covers_the_whole_request(slow_server, first, piece):
    slow_server(first, piece)
    begin = time.monotonic()
    with pytest.raises(TimeoutError):
        post_public_https("https://hooks.example.com/", b"{}", {}, timeout=0.5)
    assert time.monotonic() - begin < 3


def test_many_unreachable_addresses_share_the_timeout(net, monkeypatch):
    net.addresses = ["8.8.8.8", "8.8.4.4", "1.1.1.1"]
    clock = [100.0]
    given = []

    def connect(_address, timeout=None):
        given.append(timeout)
        clock[0] += 4
        raise TimeoutError("timed out")

    monkeypatch.setattr(net_guard.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(net_guard.socket, "create_connection", connect)
    with pytest.raises(TimeoutError):
        post_public_https("https://hooks.example.com/", b"{}", {}, timeout=6)
    assert given == [6, 2]
