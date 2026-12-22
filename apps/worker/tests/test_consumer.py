"""
Tests for the stream consumer's acknowledge logic (consumer._handle).

A handled message must be acknowledged AND deleted: XACK alone leaves the
entry in the stream for good, so the job streams grew with every upload.
A message whose dispatch fails must stay pending, so another consumer can
claim it.
"""
from __future__ import annotations

import json
import os
import sys
import types

import pytest

sys.modules.setdefault("pyvips", types.ModuleType("pyvips"))
sys.modules.setdefault("rawpy", types.ModuleType("rawpy"))
os.environ.setdefault("DATABASE_URL", "postgres://test:test@localhost/test")
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")

STREAM = "lumio:jobs:file_processing"


class FakeRedis:
    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def xack(self, stream, group, msg_id):
        self.calls.append(("xack", stream, group, msg_id))
        return 1

    def xdel(self, stream, msg_id):
        self.calls.append(("xdel", stream, msg_id))
        return 1


@pytest.fixture()
def dispatched(monkeypatch) -> list[dict]:
    """Replaces the Celery hand-off; collects what would have been sent."""
    import consumer
    sent: list[dict] = []
    monkeypatch.setattr(consumer, "_dispatch",
                        lambda stream, payload: sent.append(payload))
    return sent


def _job() -> dict:
    return {"payload": json.dumps({"type": "process_file", "fileId": "f1"})}


def test_handled_message_is_acked_and_deleted(dispatched):
    import consumer
    r = FakeRedis()
    consumer._handle(r, STREAM, "1-0", _job())
    assert dispatched == [{"type": "process_file", "fileId": "f1"}]
    assert r.calls == [
        ("xack", STREAM, consumer.CONSUMER_GROUP, "1-0"),
        ("xdel", STREAM, "1-0"),
    ]


def test_failed_dispatch_stays_pending(monkeypatch):
    import consumer

    def _boom(stream, payload):
        raise RuntimeError("broker down")
    monkeypatch.setattr(consumer, "_dispatch", _boom)
    r = FakeRedis()
    consumer._handle(r, STREAM, "2-0", _job())
    assert r.calls == []


@pytest.mark.parametrize("fields", [{}, {"payload": "{not json"}],
                         ids=["empty", "bad_json"])
def test_unusable_message_is_dropped(dispatched, fields):
    import consumer
    r = FakeRedis()
    consumer._handle(r, STREAM, "3-0", fields)
    assert dispatched == []
    assert [c[0] for c in r.calls] == ["xack", "xdel"]


def test_trigger_queues_a_watermark_sweep(monkeypatch):
    import consumer
    queued = []
    monkeypatch.setattr(consumer, "queue_sweep", lambda: queued.append(1))
    consumer._trigger_watermark_sweep()
    assert queued == [1]


def test_minute_sweep_also_retries_stripe_events(monkeypatch):
    import consumer

    sent = []
    monkeypatch.setattr(consumer.app, "send_task", lambda name, *a, **k: sent.append(name))

    consumer._trigger_webhook_sweep()

    assert sent == ["tasks.webhook_delivery.sweep", "tasks.billing.retry_stripe_events"]
def test_expired_zip_cleanup_is_dispatched(monkeypatch):
    import consumer
    sent: list[tuple] = []
    monkeypatch.setattr(consumer.app, "send_task",
                        lambda name, args=None: sent.append((name, args)))
    consumer._dispatch("lumio:jobs:cleanup",
                       {"type": "cleanup_expired_zips", "keepSeconds": 86400})
    assert sent == [("tasks.cleanup_storage.cleanup_expired_zips", [86400])]
