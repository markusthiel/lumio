"""
Tests for tasks.billing.process_stripe_event without a database: the fake
connection returns dict rows, like db.get_conn() does, keeps the few tables
involved in memory and supports the savepoint the task runs its handler in.

- Print payments: a success marks the waiting order paid; one for an order
  that is no longer waiting is stored and made visible; a declined attempt
  leaves the order payable; an event that does not belong to the order
  (account, PaymentIntent, amount, currency) changes nothing.
- Events of connected accounts never reach the subscription handlers, and
  platform events never reach the print handlers.
- A handler error leaves the event 'failed' with its message and nothing
  else changed; stuck and failed events are retried a bounded number of times.
"""
from __future__ import annotations

import copy
import os
import sys
from contextlib import contextmanager
from datetime import datetime, timedelta

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")
os.environ.setdefault("DATABASE_URL", "postgresql://unused")

from tasks import billing

ACCOUNT = "acct_1"
SUBSCRIPTION = {
    "stripeSubscriptionId": "sub_1",
    "status": "unpaid",
    "comped": False,
    "stripeStateAt": None,
    "stripeSubscriptionCreatedAt": None,
    "currentPeriodStart": None,
    "currentPeriodEnd": None,
    "readOnlySince": datetime(1970, 1, 1),
    "pastDueSince": None,
    "archivedSince": None,
}


class Result:
    def __init__(self, rows=()):
        self.rows = list(rows)
        self.rowcount = len(self.rows)

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return self.rows


class FakeConn:
    def __init__(self) -> None:
        self.state = {
            "order": {
                "id": "o1",
                "status": "pending_payment",
                "tenantId": "t1",
                "stripePaymentIntentId": "pi_1",
                "stripeChargeId": None,
                "totalCents": 2500,
                "currency": "EUR",
                "stripeConnectedAccountId": ACCOUNT,
            },
            "order_events": [],
            "connect": {"tenantId": "t1", "detailsSubmitted": False},
            "event": None,
            "subscription_writes": [],
            "audit": [],
            "newer_event": False,
        }

    @contextmanager
    def transaction(self):
        saved = copy.deepcopy(self.state)
        try:
            yield
        except Exception:
            self.state = saved
            raise

    def execute(self, sql, params=()):
        s = self.state
        sql = " ".join(sql.split())
        if sql.startswith("SELECT id, type, payload"):
            return Result([s["event"]] if s["event"] else [])
        if "FROM billing_plans" in sql:
            return Result([{"id": "p1", "slug": "solo", "stripePriceIdYearly": None}])
        if sql.startswith("SELECT DISTINCT ON"):
            return Result([])
        if sql.startswith("SELECT EXISTS"):
            return Result([{"superseded": s["newer_event"], "newer": s["newer_event"]}])
        if "FROM print_orders" in sql:
            return Result([dict(s["order"])] if params[0] == "o1" else [])
        if sql.startswith("UPDATE print_orders SET status"):
            s["order"].update(status="paid", stripeChargeId=params[1])
            return Result([1])
        if sql.startswith("UPDATE print_orders"):
            s["order"].update(stripeChargeId=params[0], refundMethod=None)
            return Result([1])
        if sql.startswith("INSERT INTO print_order_events"):
            s["order_events"].append((params[1], params[2]))
            return Result([1])
        if "FROM tenant_stripe_connect" in sql:
            return Result([dict(s["connect"])])
        if sql.startswith("UPDATE tenant_stripe_connect"):
            s["connect"]["chargesEnabled"] = params[1]
            return Result([1])
        if any(t in sql for t in ("billing_subscriptions", "UPDATE tenants", "UPDATE galleries")):
            if sql.startswith("SELECT status,"):
                return Result([])  # as it was before, for the audit log
            if sql.startswith("SELECT"):
                return Result([dict(SUBSCRIPTION)])
            s["subscription_writes"].append(sql)
            return Result([])
        if sql.startswith("INSERT INTO events"):
            s["audit"].append(params[1])
            return Result([1])
        if "refundedSubscriptionIds" in sql:
            return Result([{"refunded": False}])
        if sql.startswith("SELECT id FROM tenants"):
            return Result([{"id": "t1"}])
        if sql.startswith("UPDATE stripe_webhook_events"):
            if '"errorMessage" = NULL' in sql:
                s["event"].update(status=params[0], tenantId=params[1])
            else:
                s["event"].update(status=params[0], errorMessage=params[1])
            return Result([1])
        raise AssertionError(f"unexpected statement: {sql}")


@pytest.fixture()
def conn(monkeypatch) -> FakeConn:
    fake = FakeConn()

    @contextmanager
    def get_conn():
        yield fake

    monkeypatch.setattr(billing, "get_conn", get_conn)
    return fake


@pytest.fixture()
def sent(monkeypatch) -> list[tuple]:
    calls: list[tuple] = []
    monkeypatch.setattr(
        billing.app, "send_task", lambda name, args=(): calls.append((name, list(args)))
    )
    return calls


def run(conn: FakeConn, event_type: str, obj: dict, account=ACCOUNT, attempts=0) -> dict:
    payload = {"id": "evt_1", "type": event_type, "created": 1, "data": {"object": obj}}
    if account:
        payload["account"] = account
    conn.state["event"] = {
        "id": "row1",
        "type": event_type,
        "payload": payload,
        "status": "received",
        "attempts": attempts,
    }
    return billing.process_stripe_event("evt_1")


def intent(**overrides) -> dict:
    return {
        "id": "pi_1",
        "amount": 2500,
        "amount_received": 2500,
        "currency": "eur",
        "latest_charge": "ch_1",
        "metadata": {"lumio_order_id": "o1", "lumio_tenant_id": "t1"},
        **overrides,
    }


def test_success_marks_the_waiting_order_paid(conn, sent):
    assert run(conn, "payment_intent.succeeded", intent())["status"] == "processed"
    order = conn.state["order"]
    assert (order["status"], order["stripeChargeId"]) == ("paid", "ch_1")
    assert conn.state["order_events"][0][0] == "mark_paid"
    assert conn.state["event"]["tenantId"] == "t1"
    # Cropped print files, as for an order the studio marks paid.
    assert sent == [("tasks.render_print_item.render_order", ["o1"])]


def test_declined_attempt_keeps_the_order_payable(conn, sent):
    failed = intent(last_payment_error={"code": "card_declined"}, latest_charge=None)
    assert run(conn, "payment_intent.payment_failed", failed)["status"] == "processed"
    assert conn.state["order"]["status"] == "pending_payment"
    kind, data = conn.state["order_events"][0]
    assert kind == "payment_failed"
    assert "card_declined" in data

    run(conn, "payment_intent.succeeded", intent())
    assert conn.state["order"]["status"] == "paid"


@pytest.mark.parametrize("status", ["cancelled", "paid", "refunded", "confirmed"])
def test_late_success_is_stored_and_visible(conn, sent, status):
    conn.state["order"]["status"] = status
    assert run(conn, "payment_intent.succeeded", intent())["status"] == "processed"
    assert conn.state["order"]["status"] == status
    assert conn.state["order"]["stripeChargeId"] == "ch_1"
    assert conn.state["order_events"][0][0] == "late_payment"
    assert sent == []


def test_repeated_success_changes_nothing(conn, sent):
    run(conn, "payment_intent.succeeded", intent())
    run(conn, "payment_intent.succeeded", intent())
    assert len(conn.state["order_events"]) == 1


@pytest.mark.parametrize(
    ("overrides", "account"),
    [
        ({}, "acct_other"),
        ({"id": "pi_other"}, ACCOUNT),
        ({"amount_received": 1}, ACCOUNT),
        ({"currency": "usd"}, ACCOUNT),
    ],
)
def test_payment_that_does_not_match_the_order_is_refused(conn, sent, overrides, account):
    result = run(conn, "payment_intent.succeeded", intent(**overrides), account=account)
    assert result["status"] == "failed"
    assert conn.state["event"]["status"] == "failed"
    assert "does not match" in conn.state["event"]["errorMessage"]
    assert conn.state["order"]["status"] == "pending_payment"
    assert conn.state["order_events"] == []


def test_print_payment_without_account_is_ignored(conn, sent):
    result = run(conn, "payment_intent.succeeded", intent(), account=None)
    assert result["status"] == "processed"
    assert conn.state["order"]["status"] == "pending_payment"


@pytest.mark.parametrize(
    ("event_type", "obj"),
    [
        (
            "customer.subscription.deleted",
            {"id": "sub_1", "customer": "cus_1", "status": "canceled"},
        ),
        (
            "invoice.paid",
            {"id": "in_1", "customer": "cus_1", "subscription": "sub_1", "amount_paid": 1900},
        ),
        (
            "checkout.session.completed",
            {"id": "cs_1", "customer": "cus_1", "metadata": {"lumio_tenant_id": "t1"}},
        ),
    ],
)
def test_connected_accounts_cannot_touch_subscriptions(conn, sent, event_type, obj):
    assert run(conn, event_type, obj)["status"] == "processed"
    assert conn.state["subscription_writes"] == []
    run(conn, event_type, obj, account=None)
    assert conn.state["subscription_writes"] != []


def test_failed_invoice_does_not_change_the_subscription(conn, sent):
    """The status comes with customer.subscription.updated; an invoice event
    that arrives late must not reopen an ended subscription."""
    invoice = {"id": "in_1", "customer": "cus_1", "subscription": "sub_1"}
    assert run(conn, "invoice.payment_failed", invoice, account=None)["tenant_id"] == "t1"
    assert conn.state["subscription_writes"] == []
    assert conn.state["audit"] == ["billing.payment_failed"]


def test_account_updated_syncs_the_connect_status(conn, sent):
    account = {"id": ACCOUNT, "charges_enabled": True, "details_submitted": True}
    assert run(conn, "account.updated", account)["tenant_id"] == "t1"
    assert conn.state["connect"]["chargesEnabled"] is True


def test_account_updated_must_come_from_that_account(conn, sent):
    account = {"id": ACCOUNT, "charges_enabled": True}
    result = run(conn, "account.updated", account, account="acct_other")
    assert result["status"] == "failed"
    assert "chargesEnabled" not in conn.state["connect"]


@pytest.mark.parametrize(
    ("what", "status"), [("updated", "active"), ("deleted", "canceled")]
)
def test_stripe_subscription_ends_the_free_plan_mark(conn, sent, what, status):
    """Otherwise a former free studio that cancels is never locked."""
    price = {"id": "price_1", "lookup_key": "plan_solo_monthly"}
    item = {"id": "si_1", "price": price, "current_period_start": 1, "current_period_end": 2}
    sub = {
        "id": "sub_1", "customer": "cus_1", "status": status, "created": 1,
        "items": {"data": [item]},
    }
    assert run(conn, f"customer.subscription.{what}", sub, account=None)["status"] == "processed"
    assert "comped = FALSE" in conn.state["subscription_writes"][0]


class LimitsConn:
    """Records the statements of enforce_limits. `due` are the studios that
    have been read-only for too long."""

    def __init__(self, due=()) -> None:
        self.due = [{"tenantId": t} for t in due]
        self.statements: list[tuple[str, tuple]] = []

    def execute(self, sql, params=()):
        sql = " ".join(sql.split())
        self.statements.append((sql, params))
        return Result(self.due if "FOR UPDATE OF bs" in sql else [])

    def find(self, start: str) -> list[tuple[str, tuple]]:
        return [s for s in self.statements if s[0].startswith(start)]


@pytest.fixture()
def limits(monkeypatch):
    fake = LimitsConn(due=["t1"])

    @contextmanager
    def get_conn():
        yield fake

    monkeypatch.setattr(billing, "get_conn", get_conn)
    billing.enforce_limits()
    return fake


def test_limits_lock_every_status_without_a_paid_subscription(limits):
    sql, params = limits.find("UPDATE billing_subscriptions")[1]
    assert "comped = FALSE" in sql
    assert '"currentPeriodEnd" < NOW()' in sql
    assert sorted(params[0]) == ["canceled", "incomplete_expired", "paused", "unpaid"]


def test_limits_wait_30_days_and_skip_pending_deletions(limits):
    (sql, _), = [s for s in limits.statements if "FOR UPDATE OF bs" in s[0]]
    assert """bs."readOnlySince" < NOW() - INTERVAL '30 days'""" in sql
    assert "t.status <> 'pending_deletion'" in sql


def test_limits_mark_what_billing_suspends_and_archives(limits):
    """Only what carries the mark is undone when the studio pays again."""
    (sql, params), = limits.find("UPDATE galleries")
    assert '"billingArchivedAt" = NOW()' in sql
    assert "status = 'live'" in sql
    assert params == (["t1"],)
    (sql, params), = limits.find("UPDATE tenants")
    assert '"billingSuspendedAt" = NOW()' in sql
    assert "status = 'active'" in sql
    assert params == (["t1"],)


@pytest.mark.parametrize(("left", "kept"), [(300, 30), (9, 9)])
def test_unpaid_period_counts_for_30_days_at_most(left, kept):
    at = datetime(2026, 1, 1)
    end = billing._unpaid_period_end(at + timedelta(days=left), at)
    assert end == at + timedelta(days=kept)


def test_retry_does_not_replay_state_a_newer_event_has_replaced(conn, sent):
    conn.state["newer_event"] = True
    account = {"id": ACCOUNT, "charges_enabled": True}
    run(conn, "account.updated", account, attempts=1)
    assert conn.state["event"]["status"] == "processed"
    assert "chargesEnabled" not in conn.state["connect"]
    # A payment is a fact, not a state: it is never skipped.
    run(conn, "payment_intent.succeeded", intent(), attempts=1)
    assert conn.state["order"]["status"] == "paid"


def test_retry_sweep_requeues_due_events(monkeypatch, sent):
    statements = []

    class SweepConn:
        def execute(self, sql, params=()):
            statements.append((" ".join(sql.split()), params))
            return Result([{"stripeEventId": "evt_1"}, {"stripeEventId": "evt_2"}])

    @contextmanager
    def get_conn():
        yield SweepConn()

    monkeypatch.setattr(billing, "get_conn", get_conn)
    assert billing.retry_stripe_events() == {"queued": 2}
    assert sent == [
        ("tasks.billing.process_stripe_event", ["evt_1"]),
        ("tasks.billing.process_stripe_event", ["evt_2"]),
    ]
    assert "attempts + 1" in statements[0][0]
    assert billing.MAX_EVENT_RETRIES in statements[0][1]
