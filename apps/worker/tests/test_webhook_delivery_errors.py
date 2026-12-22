"""webhook_deliveries.errorMessage holds a generic code. Whether a connection
was refused, timed out or failed in TLS stays in the worker's log, because the
studio can read the column.
"""
from __future__ import annotations

import os
import ssl

import pytest

os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")

import tasks.webhook_delivery as wd
from net_guard import BlockedTargetError


def _deliver(monkeypatch, outcome):
    def post(*_args, **_kwargs):
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    monkeypatch.setattr(wd, "post_public_https", post)
    return wd._deliver_http("https://hooks.example.com/", "k", {"event": "x"})


def test_success(monkeypatch):
    assert _deliver(monkeypatch, 204) == (True, 204, None)


@pytest.mark.parametrize(
    ("status", "code"),
    [(500, "webhook_http_error"), (404, "webhook_http_error"), (302, "webhook_redirect")],
)
def test_http_errors(monkeypatch, status, code):
    assert _deliver(monkeypatch, status) == (False, status, code)


@pytest.mark.parametrize(
    "err",
    [
        ConnectionRefusedError("[Errno 111] Connection refused"),
        TimeoutError("timed out"),
        ssl.SSLCertVerificationError("certificate verify failed"),
        wd.HTTPException("bad status line"),
    ],
)
def test_connection_errors_are_not_told_apart(monkeypatch, err):
    assert _deliver(monkeypatch, err) == (False, None, "webhook_unreachable")


def test_blocked_target_is_final(monkeypatch):
    assert _deliver(monkeypatch, BlockedTargetError("internal")) == (
        False,
        None,
        "webhook_url_not_allowed",
    )
    row = {
        "status": "pending", "active": True, "attempts": 0, "webhook_id": "w1",
        "event_type": "x", "url": "https://hooks.example.com/", "secret": "k",
        "payload": {"event": "x"},
    }
    dead = []
    monkeypatch.setattr(wd, "_load_delivery", lambda _id: row)
    monkeypatch.setattr(wd, "_mark_dead", lambda *a, **kw: dead.append(kw))
    monkeypatch.setattr(wd, "_schedule_retry", lambda *a, **kw: pytest.fail("retried"))
    assert wd.deliver.run("d1")["final"] is True
    assert dead == [{"http_status": None, "error_message": "webhook_url_not_allowed"}]


def test_inactive_webhook_gets_a_code(monkeypatch):
    dead = []
    monkeypatch.setattr(
        wd, "_load_delivery",
        lambda _id: {"status": "pending", "active": False, "webhook_id": "w1"},
    )
    monkeypatch.setattr(wd, "_mark_dead", lambda *a, **kw: dead.append(kw))
    wd.deliver.run("d1")
    assert dead == [{"http_status": None, "error_message": "webhook_inactive"}]
