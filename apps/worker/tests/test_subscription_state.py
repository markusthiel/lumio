"""
Which Stripe subscription events change a studio (tasks.billing._ignore_reason).

Stripe delivers events in any order, repeats them, and sends them for every
subscription of a customer. The decision only depends on what is stored and on
the event, so it is tested here without a database; what applying an event
does to a studio is tested in test_subscription_lifecycle.py.
"""
from __future__ import annotations

import os
import sys
from datetime import UTC, datetime, timedelta

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("REDIS_URL", "redis://localhost:6379")
os.environ.setdefault("DATABASE_URL", "postgresql://unused")

from tasks import billing

T0 = datetime(2026, 12, 1, tzinfo=UTC)


def at(seconds: int) -> datetime:
    return T0 + timedelta(seconds=seconds)


def stored(status="active", sub_id: str | None = "sub_1", **kw) -> dict:
    return {
        "stripeSubscriptionId": sub_id,
        "status": status,
        "comped": False,
        "stripeStateAt": T0,
        "stripeSubscriptionCreatedAt": at(-1000),
        "currentPeriodStart": at(-500),
        "pastDueSince": None,
        "readOnlySince": None,
        **kw,
    }


def decide(
    row: dict | None,
    status: str,
    when: int = 10,
    kind: str = "updated",
    sub_id: str = "sub_1",
    created: int = -1000,
    previous: str | None = None,
) -> str | None:
    event = {
        "type": f"customer.subscription.{kind}",
        "created": int(at(when).timestamp()),
        "data": {
            "object": {
                "id": sub_id,
                "status": status,
                "created": int(at(created).timestamp()),
            },
            **({"previous_attributes": {"status": previous}} if previous else {}),
        },
    }
    # The database is naive UTC.
    row = row and {
        k: v.replace(tzinfo=None) if isinstance(v, datetime) else v
        for k, v in row.items()
    }
    return billing._ignore_reason(row, event)


APPLIED = None


# --- the stored subscription --------------------------------------------------
@pytest.mark.parametrize(
    "status", ["active", "trialing", "past_due", "unpaid", "paused", "canceled"]
)
def test_newer_state_applies(status):
    assert decide(stored(), status) is APPLIED


def test_older_state_is_ignored():
    assert decide(stored(), "past_due", when=-1) is not APPLIED


def test_state_without_a_known_time_applies():
    """Rows written before the time was stored."""
    assert decide(stored(stripeStateAt=None), "past_due", when=-1) is APPLIED


@pytest.mark.parametrize("ended", ["canceled", "incomplete_expired"])
def test_an_ended_subscription_stays_ended(ended):
    assert decide(stored(ended), "active", when=10) is not APPLIED
    assert decide(stored(ended), "active", when=0) is not APPLIED


def test_wrongly_ended_row_of_an_older_version_recovers():
    """Older versions wrote 'canceled' for the end of another subscription."""
    assert decide(stored("canceled", stripeStateAt=None), "active") is APPLIED


def test_a_late_end_still_ends_the_subscription():
    assert decide(stored(), "canceled", when=-5, kind="deleted") is APPLIED


# --- two events within the same second ----------------------------------------
def test_same_second_end_wins_in_either_order():
    assert decide(stored("active"), "canceled", when=0, kind="deleted") is APPLIED
    assert decide(stored("canceled"), "active", when=0) is not APPLIED


def test_same_second_change_applies_only_from_the_stored_status():
    # trialing -> active, delivered in order.
    assert decide(stored("trialing"), "active", when=0, previous="trialing") is APPLIED
    # active -> past_due arrived first; trialing -> active is older.
    assert decide(stored("past_due"), "active", when=0, previous="trialing") is not APPLIED


def test_same_second_created_never_overwrites_an_update():
    assert decide(stored("active"), "trialing", when=0, kind="created") is not APPLIED
    assert decide(stored("active"), "active", when=0, kind="created") is not APPLIED


def test_same_second_update_without_a_status_change_applies():
    assert decide(stored("active"), "active", when=0) is APPLIED


# --- other subscriptions of the customer --------------------------------------
def test_end_of_another_subscription_is_ignored():
    assert decide(stored(), "canceled", kind="deleted", sub_id="sub_0") is not APPLIED
    assert decide(stored(), "incomplete_expired", sub_id="sub_2", created=5) is not APPLIED


@pytest.mark.parametrize("row", [None, stored("trialing", None), stored("canceled")])
def test_first_and_next_subscription_are_adopted(row):
    assert decide(row, "active", sub_id="sub_2", created=5) is APPLIED


@pytest.mark.parametrize("status", ["incomplete", "incomplete_expired", "canceled"])
def test_a_subscription_that_never_started_is_not_adopted(status):
    assert decide(stored("trialing", None), status, sub_id="sub_2", created=5) is not APPLIED


def test_a_newer_subscription_replaces_a_running_one_only_when_it_is_paid():
    assert decide(stored(), "active", sub_id="sub_2", created=5) is APPLIED
    assert decide(stored(), "past_due", sub_id="sub_2", created=5) is not APPLIED


def test_an_older_subscription_does_not_replace_a_running_one():
    assert decide(stored(), "active", sub_id="sub_0", created=-2000) is not APPLIED


def test_an_older_paid_subscription_counts_when_the_stored_one_gives_no_access():
    for status in ("unpaid", "canceled"):
        row = stored(status)
        assert decide(row, "active", sub_id="sub_0", created=-2000) is APPLIED
        assert decide(row, "active", when=-1, sub_id="sub_0", created=-2000) is not APPLIED


def test_an_older_paid_subscription_replaces_one_past_due_for_too_long():
    def older(row, when=10):
        return decide(row, "active", when=when, sub_id="sub_0", created=-2000)

    limit = timedelta(days=billing.PAST_DUE_LIMIT_DAYS)
    assert older(stored("past_due", pastDueSince=at(10) - limit)) is APPLIED
    assert older(stored("past_due", pastDueSince=at(11) - limit)) is not APPLIED
    assert older(stored("past_due", pastDueSince=None)) is not APPLIED
    locked = stored("past_due", pastDueSince=T0, readOnlySince=T0)
    assert older(locked) is APPLIED
    assert older(locked, when=-1) is not APPLIED


def test_new_subscription_is_adopted_although_the_old_end_arrived_first():
    assert decide(stored("canceled"), "active", when=-1, sub_id="sub_2", created=-2) is APPLIED


def test_age_of_a_row_without_creation_time_is_taken_from_its_period():
    row = stored(stripeSubscriptionCreatedAt=None)
    assert decide(row, "active", sub_id="sub_2", created=-400) is APPLIED
    assert decide(row, "active", sub_id="sub_2", created=-600) is not APPLIED


def test_a_free_plan_is_only_replaced_by_a_paid_one():
    row = stored("active", None, comped=True, stripeStateAt=None)
    assert decide(row, "past_due", sub_id="sub_2", created=5) is not APPLIED
    assert decide(row, "active", sub_id="sub_2", created=5) is APPLIED
