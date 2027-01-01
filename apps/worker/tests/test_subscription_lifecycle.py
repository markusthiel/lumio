"""
Subscription lifecycle (tasks.billing) against a real Postgres: what Stripe
events and the billing run do to a studio, its galleries and its deadlines.

Needs a database with the real schema, because the constraints and row locks
matter here: LUMIO_TEST_MIGRATED_DATABASE_URL, migrated with
`npx prisma migrate deploy` in apps/api. Skipped without it. No Stripe.
"""
from __future__ import annotations

import json
import os
import uuid
from datetime import UTC, datetime, timedelta

import psycopg
import pytest
from psycopg.rows import dict_row

URL = os.environ.get("LUMIO_TEST_MIGRATED_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="LUMIO_TEST_MIGRATED_DATABASE_URL not set")

os.environ.setdefault("REDIS_URL", "redis://localhost:6379")
os.environ.setdefault("DATABASE_URL", URL or "postgresql://unused")

NOW = datetime.now(UTC).replace(microsecond=0)


def ago(**kw) -> datetime:
    return NOW - timedelta(**kw)


def ahead(**kw) -> datetime:
    return NOW + timedelta(**kw)


class Studio:
    """One studio in the database, and the Stripe events about it."""

    def __init__(self, conn, billing, plan_id: str, price: str) -> None:
        self.conn = conn
        self.billing = billing
        self.price = price
        self.id = str(uuid.uuid4())
        self.customer = f"cus_{self.id[:8]}"
        self.sql(
            'INSERT INTO tenants (id, slug, name, "stripeCustomerId", "updatedAt") '
            "VALUES (%s, %s, 'Studio', %s, NOW())",
            self.id, self.id[:8], self.customer,
        )
        owner = self.sql(
            'INSERT INTO users ("tenantId", email, "passwordHash", "updatedAt") '
            "VALUES (%s, %s, 'x', NOW()) RETURNING id",
            self.id, f"{self.id[:8]}@example.test",
        )["id"]
        self.owner = owner
        self.sql(
            'INSERT INTO billing_subscriptions '
            '("tenantId", "planId", status, "billingInterval", "trialEndsAt", "updatedAt") '
            "VALUES (%s, %s, 'trialing', 'monthly', %s, NOW())",
            self.id, plan_id, ahead(days=14),
        )

    def sql(self, query: str, *params):
        cur = self.conn.execute(query, params)
        return cur.fetchone() if cur.description else None

    def set_sub(self, **fields) -> None:
        cols = ", ".join(f'"{k}" = %s' for k in fields)
        self.sql(
            f'UPDATE billing_subscriptions SET {cols} WHERE "tenantId" = %s',
            *fields.values(), self.id,
        )

    def set_status(self, status: str) -> None:
        self.sql("UPDATE tenants SET status = %s WHERE id = %s", status, self.id)

    @property
    def sub(self) -> dict:
        return self.sql('SELECT * FROM billing_subscriptions WHERE "tenantId" = %s', self.id)

    @property
    def tenant(self) -> dict:
        return self.sql("SELECT * FROM tenants WHERE id = %s", self.id)

    def add_gallery(self, status: str) -> str:
        return str(self.sql(
            'INSERT INTO galleries ("tenantId", "ownerId", slug, title, status, "updatedAt") '
            "VALUES (%s, %s, %s, 'G', %s, NOW()) RETURNING id",
            self.id, self.owner, uuid.uuid4().hex, status,
        )["id"])

    def add_file(self, gallery: str, kind: str, status: str = "ready") -> str:
        return str(self.sql(
            'INSERT INTO files ("galleryId", "originalFilename", "storageKey", "mimeType", '
            '"sizeBytes", kind, status, "updatedAt") '
            "VALUES (%s, 'f', 'k', 'x', 1, %s, %s, NOW()) RETURNING id",
            gallery, kind, status,
        )["id"])

    def gallery_status(self, gallery: str) -> str:
        return self.sql("SELECT status FROM galleries WHERE id = %s", gallery)["status"]

    def event(self, kind: str, obj: dict, at: datetime = NOW, previous: dict | None = None) -> dict:
        """Stores a Stripe event as the webhook route does, and processes it."""
        event_id = f"evt_{uuid.uuid4().hex}"
        data: dict = {"object": obj}
        if previous is not None:
            data["previous_attributes"] = previous
        payload = {"id": event_id, "type": kind, "created": int(at.timestamp()), "data": data}
        self.sql(
            'INSERT INTO stripe_webhook_events ("stripeEventId", type, payload) '
            "VALUES (%s, %s, %s::jsonb)",
            event_id, kind, json.dumps(payload),
        )
        return self.billing.process_stripe_event(event_id)

    def subscription(self, sub_id: str = "sub_1", status: str = "active", **kw) -> dict:
        created: datetime = kw.pop("created", ago(days=60))
        end: datetime = kw.pop("period_end", ahead(days=20))
        return {
            "id": f"{sub_id}_{self.id[:8]}",
            "customer": self.customer,
            "status": status,
            "created": int(created.timestamp()),
            "cancel_at_period_end": False,
            "metadata": {"lumio_tenant_id": self.id},
            "items": {"data": [{
                "id": "si_1",
                "price": {"id": self.price, "lookup_key": "plan_solo_monthly"},
                "current_period_start": int((end - timedelta(days=30)).timestamp()),
                "current_period_end": int(end.timestamp()),
            }]},
            **kw,
        }

    def invoice(self, sub_id: str = "sub_1", **kw) -> dict:
        details = {"subscription": self.subscription(sub_id)["id"]}
        return {
            "id": "in_1",
            "customer": self.customer,
            "parent": {"type": "subscription_details", "subscription_details": details},
            "amount_paid": 1900,
            **kw,
        }

    def sub_event(self, what: str, at: datetime = NOW, previous=None, **kw) -> dict:
        return self.event(
            f"customer.subscription.{what}", self.subscription(**kw), at, previous
        )


@pytest.fixture()
def billing(monkeypatch):
    import db
    from tasks import billing

    monkeypatch.setattr(db, "DATABASE_URL", URL)
    return billing


@pytest.fixture()
def sent(billing, monkeypatch) -> list[tuple]:
    calls: list[tuple] = []
    monkeypatch.setattr(
        billing.app, "send_task", lambda name, args=(): calls.append((name, list(args)))
    )
    return calls


@pytest.fixture()
def studio(billing, sent):
    with psycopg.connect(URL, row_factory=dict_row, autocommit=True) as conn:
        for table in ("tenants", "billing_plans", "stripe_webhook_events"):
            conn.execute(f"DELETE FROM {table}")
        price = f"price_{uuid.uuid4().hex}"
        plan_id = conn.execute(
            'INSERT INTO billing_plans (slug, name, "stripePriceIdMonthly", "updatedAt") '
            "VALUES ('solo', 'Solo', %s, NOW()) RETURNING id",
            (price,),
        ).fetchone()["id"]
        yield Studio(conn, billing, plan_id, price)


def lapse(studio: Studio, days: int) -> None:
    """The studio paid once, then stopped; read-only for `days` days."""
    studio.set_sub(
        status="canceled",
        stripeSubscriptionId=studio.subscription()["id"],
        readOnlySince=ago(days=days),
        currentPeriodEnd=ago(days=days),
        trialEndsAt=None,
    )


# --- the billing run and the way back ---------------------------------------
def test_new_subscription_undoes_exactly_what_billing_did(studio, sent):
    live, draft, archived = (studio.add_gallery(s) for s in ("live", "draft", "archived"))
    lapse(studio, 31)
    studio.billing.enforce_limits()
    assert studio.tenant["status"] == "suspended"
    assert studio.gallery_status(live) == "archived"

    studio.sub_event("updated", sub_id="sub_2", created=NOW)

    assert studio.tenant["status"] == "active"
    assert studio.tenant["billingSuspendedAt"] is None
    assert studio.sub["readOnlySince"] is None
    assert studio.gallery_status(live) == "live"
    assert studio.gallery_status(draft) == "draft"
    assert studio.gallery_status(archived) == "archived"
    assert sent == []  # no previews were dropped

    # And it stays that way.
    studio.billing.enforce_limits()
    assert studio.tenant["status"] == "active"
    assert studio.gallery_status(live) == "live"


def test_suspension_by_a_super_admin_survives_a_payment(studio):
    gallery = studio.add_gallery("live")
    lapse(studio, 31)
    studio.set_status("suspended")
    studio.billing.enforce_limits()
    studio.sub_event("updated", sub_id="sub_2", created=NOW)
    assert studio.tenant["status"] == "suspended"
    assert studio.sub["readOnlySince"] is None
    assert studio.gallery_status(gallery) == "live"


@pytest.mark.parametrize("status", ["archived", "pending_deletion"])
def test_payment_does_not_stop_an_archive_or_a_deletion(studio, status):
    lapse(studio, 5)
    studio.set_status(status)
    studio.sub_event("updated", sub_id="sub_2", created=NOW)
    assert studio.tenant["status"] == status


def test_reactivation_ends_the_archive_and_rebuilds_the_previews(studio, sent):
    gallery = studio.add_gallery("live")
    jobs = {
        kind: studio.add_file(gallery, kind) for kind in ("image", "raw", "video", "pdf")
    }
    hidden = studio.add_file(gallery, "image", "hidden")
    lapse(studio, 400)
    studio.set_sub(archivedSince=ago(days=300), purgeScheduledFor=ago(days=1),
                   purgeDateAnnounced=True,
                   archiveNoticeMailedAt=ago(days=300), purgeReminderMailedAt=ago(days=30),
                   reclaimGraceAt=ago(days=3))
    studio.sub_event("updated", sub_id="sub_2", created=NOW)
    sub = studio.sub
    assert sub["reclaimGraceAt"] is None
    assert [sub[k] for k in ("archivedSince", "purgeScheduledFor",
                             "archiveNoticeMailedAt", "purgeReminderMailedAt")] == [None] * 4
    assert sub["purgeDateAnnounced"] is False
    assert sorted(sent) == sorted([
        ("tasks.process_file.generate_renditions", [jobs["image"]]),
        ("tasks.process_file.generate_renditions", [hidden]),
        ("tasks.process_raw.generate_raw_preview", [jobs["raw"]]),
        ("tasks.process_video.transcode", [jobs["video"]]),
        ("tasks.process_pdf.generate_pdf_renditions", [jobs["pdf"]]),
    ])
    assert studio.sql(
        'SELECT 1 AS x FROM events WHERE "tenantId" = %s AND action = %s',
        studio.id, "tenant.reactivated_by_billing",
    )


def test_rebuilding_a_hidden_file_does_not_show_it(studio, billing):
    import db

    file_id = studio.add_file(studio.add_gallery("live"), "image", "hidden")

    def status():
        return studio.sql("SELECT status FROM files WHERE id = %s", file_id)["status"]

    db.mark_file_ready(file_id, 1, 1)
    assert status() == "hidden"
    db.mark_file_ready(file_id, 1, 1, original_md5="0" * 32)
    assert status() == "hidden"
    db.mark_file_failed(file_id, "boom")
    assert status() == "hidden"


def test_reactivation_is_retried_as_a_whole(studio, billing, monkeypatch):
    studio.add_file(studio.add_gallery("live"), "image")
    lapse(studio, 400)
    studio.set_sub(archivedSince=ago(days=300))

    def broken(*_a, **_k):
        raise ConnectionError("no broker")

    monkeypatch.setattr(billing.app, "send_task", broken)
    result = studio.sub_event("updated", sub_id="sub_2", created=NOW)
    # The archive flag still says that the previews have to be rebuilt.
    assert result["status"] == "failed"
    assert studio.sub["archivedSince"] is not None


def test_billing_run_repairs_a_paying_studio_left_restricted(studio, sent):
    """For studios that paid before reactivation was complete."""
    gallery = studio.add_gallery("archived")
    studio.add_file(gallery, "image")
    studio.set_sub(status="active", trialEndsAt=None, archivedSince=ago(days=10))
    studio.sql("UPDATE tenants SET status = 'suspended', \"billingSuspendedAt\" = NOW() "
               "WHERE id = %s", studio.id)
    studio.sql('UPDATE galleries SET "billingArchivedAt" = NOW() WHERE id = %s', gallery)
    studio.billing.enforce_limits()
    assert studio.tenant["status"] == "active"
    assert studio.sub["archivedSince"] is None
    assert studio.gallery_status(gallery) == "live"
    assert len(sent) == 1


def test_studio_waiting_for_its_deletion_is_not_archived_or_suspended(studio):
    gallery = studio.add_gallery("live")
    lapse(studio, 45)
    studio.set_status("pending_deletion")
    studio.billing.enforce_limits()
    assert studio.tenant["status"] == "pending_deletion"
    assert studio.gallery_status(gallery) == "live"


def test_nothing_is_suspended_before_30_days(studio):
    gallery = studio.add_gallery("live")
    lapse(studio, 29)
    studio.billing.enforce_limits()
    assert studio.tenant["status"] == "active"
    assert studio.gallery_status(gallery) == "live"


def test_billing_run_waits_for_a_reactivation_in_progress(studio, billing):
    """The run must not act on the state from before a payment that is just
    being written."""
    import threading

    gallery = studio.add_gallery("live")
    lapse(studio, 31)
    with psycopg.connect(URL, row_factory=dict_row) as other:
        other.execute(
            'UPDATE billing_subscriptions SET status = %s, "readOnlySince" = NULL '
            'WHERE "tenantId" = %s', ("active", studio.id),
        )
        run = threading.Thread(target=billing.enforce_limits)
        run.start()
        run.join(1)
        assert run.is_alive()
        other.commit()
        run.join(10)
    assert studio.tenant["status"] == "active"
    assert studio.gallery_status(gallery) == "live"


# --- events by state, not by arrival ------------------------------------------
def test_late_end_of_an_old_subscription_does_not_end_the_new_one(studio):
    studio.sub_event("updated", at=ago(minutes=30), sub_id="sub_1")
    studio.sub_event("created", at=ago(minutes=10), sub_id="sub_2", created=ago(minutes=10))
    studio.sub_event("deleted", at=ago(minutes=5), sub_id="sub_1", status="canceled")
    assert studio.sub["status"] == "active"
    assert studio.sub["stripeSubscriptionId"].startswith("sub_2")


def test_an_ended_subscription_is_not_adopted_by_a_late_event(studio):
    """The end can carry an older time than the late event: it is final."""
    studio.sub_event("created", at=ago(minutes=40), sub_id="sub_1")
    studio.sub_event("deleted", at=ago(minutes=9), sub_id="sub_2", status="canceled",
                     created=ago(minutes=30))
    studio.sub_event("updated", at=ago(minutes=8), sub_id="sub_2", created=ago(minutes=30))
    assert studio.sub["stripeSubscriptionId"].startswith("sub_1")


def refund(studio, sub_id: str) -> None:
    """What the API leaves behind after the refund of an early deletion."""
    studio.sql(
        'UPDATE tenants SET "refundedSubscriptionIds" = ARRAY[%s] WHERE id = %s',
        studio.subscription(sub_id)["id"], studio.id,
    )


@pytest.mark.parametrize("what", ["created", "updated"])
def test_late_events_do_not_bring_back_a_refunded_subscription(studio, what):
    """Bought and refunded before the first event was processed."""
    refund(studio, "sub_2")
    before = studio.sub["stripeSubscriptionId"]
    studio.sub_event(what, at=ago(minutes=5), sub_id="sub_2", created=ago(minutes=6))
    studio.sub_event("deleted", at=ago(minutes=4), sub_id="sub_2", status="canceled")
    assert studio.sub["stripeSubscriptionId"] == before


def test_no_fallback_to_a_refunded_subscription(studio):
    studio.sub_event("created", at=ago(minutes=40), sub_id="sub_1", created=ago(minutes=40))
    studio.sub_event("created", at=ago(minutes=30), sub_id="sub_2", created=ago(minutes=30))
    refund(studio, "sub_1")
    studio.sub_event("deleted", at=ago(minutes=5), sub_id="sub_2", status="canceled")
    assert studio.sub["status"] == "canceled"
    assert studio.sub["stripeSubscriptionId"].startswith("sub_2")


def test_the_end_of_a_refunded_subscription_is_still_stored(studio):
    studio.sub_event("created", at=ago(minutes=40), sub_id="sub_1", created=ago(minutes=40))
    refund(studio, "sub_1")
    studio.set_sub(currentPeriodEnd=ago(minutes=10), readOnlySince=ago(minutes=10))
    studio.sub_event("updated", at=ago(minutes=9), sub_id="sub_1", created=ago(minutes=40))
    assert studio.sub["readOnlySince"]
    studio.sub_event("deleted", at=ago(minutes=5), sub_id="sub_1", status="canceled")
    assert studio.sub["status"] == "canceled"
    assert studio.sub["readOnlySince"]
    assert studio.sub["currentPeriodEnd"] < ago(minutes=9).replace(tzinfo=None)


def test_end_of_the_newer_subscription_falls_back_to_one_that_still_pays(studio):
    gallery = studio.add_gallery("live")
    studio.sub_event("updated", at=ago(minutes=50), sub_id="sub_1")
    studio.sub_event("created", at=ago(minutes=40), sub_id="sub_2",
                     created=ago(minutes=40), period_end=ago(minutes=6))
    studio.sub_event("updated", at=ago(minutes=30), sub_id="sub_1")
    studio.sub_event("deleted", at=ago(minutes=5), sub_id="sub_2", status="canceled",
                     created=ago(minutes=40), period_end=ago(minutes=6))
    assert studio.sub["status"] == "active"
    assert studio.sub["stripeSubscriptionId"].startswith("sub_1")
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None
    assert studio.gallery_status(gallery) == "live"

    # The remaining one ends as well.
    studio.sub_event("deleted", at=ago(minutes=2), sub_id="sub_1", status="canceled")
    assert studio.sub["status"] == "canceled"


def test_no_fallback_to_a_subscription_that_no_longer_pays(studio):
    studio.sub_event("updated", at=ago(minutes=50), sub_id="sub_0")
    studio.sub_event("created", at=ago(minutes=40), sub_id="sub_1", created=ago(minutes=40))
    studio.sub_event("updated", at=ago(minutes=30), sub_id="sub_0", status="unpaid")
    foreign = studio.subscription(sub_id="sub_x", metadata={})
    foreign["items"]["data"][0]["price"] = {"id": "price_x", "lookup_key": "hosting"}
    studio.event("customer.subscription.created", foreign, at=ago(minutes=20))
    studio.sub_event("deleted", at=ago(minutes=5), sub_id="sub_1", status="canceled")
    assert studio.sub["status"] == "canceled"
    assert studio.sub["stripeSubscriptionId"].startswith("sub_1")


def test_failed_payment_after_the_end_does_not_reopen_the_subscription(studio):
    studio.sub_event("updated", at=ago(minutes=30))
    studio.sub_event("deleted", at=ago(minutes=10), status="canceled")
    studio.event("invoice.payment_failed", studio.invoice(), at=ago(minutes=5))
    assert studio.sub["status"] == "canceled"


def test_two_events_in_the_same_second_give_the_same_result_in_any_order(studio):
    active = {"what": "updated", "status": "active", "previous": {"status": "past_due"}}
    ended = {"what": "deleted", "status": "canceled"}
    for order in ([active, ended], [ended, active]):
        studio.set_sub(status="past_due", stripeSubscriptionId=studio.subscription()["id"],
                       stripeStateAt=ago(hours=1))
        for event in order:
            studio.sub_event(**event)
        assert studio.sub["status"] == "canceled"


def test_replayed_events_change_nothing(studio):
    gallery = studio.add_gallery("live")
    studio.sub_event("created", at=ago(minutes=30), status="trialing")
    studio.sub_event("updated", at=ago(minutes=20), status="active")
    before = studio.sub
    studio.sub_event("created", at=ago(minutes=30), status="trialing")
    studio.sub_event("updated", at=ago(minutes=20), status="active")
    after = studio.sub
    assert {**before, "updatedAt": 0} == {**after, "updatedAt": 0}
    assert studio.gallery_status(gallery) == "live"
    assert studio.sql(
        'SELECT COUNT(*) AS n FROM events WHERE "tenantId" = %s '
        "AND action = 'tenant.reactivated_by_billing'",
        studio.id,
    )["n"] == 0


def test_retry_of_an_event_older_than_what_an_older_version_applied(studio):
    """The row has no time yet, but the newer event is on record."""
    studio.sub_event("deleted", at=ago(minutes=5), status="canceled")
    studio.set_sub(status="canceled", stripeStateAt=None,
                   stripeSubscriptionId=studio.subscription()["id"])
    studio.sub_event("updated", at=ago(minutes=30))
    assert studio.sub["status"] == "canceled"


def test_foreign_subscriptions_of_the_customer_are_ignored(studio):
    foreign = studio.subscription(sub_id="sub_x", metadata={})
    foreign["items"]["data"][0]["price"] = {"id": "price_x", "lookup_key": "hosting"}
    assert studio.event("customer.subscription.created", foreign)["status"] == "processed"
    other = studio.subscription(sub_id="sub_y", metadata={"lumio_tenant_id": str(uuid.uuid4())})
    assert studio.event("customer.subscription.created", other)["status"] == "processed"
    assert studio.sub["stripeSubscriptionId"] is None
    assert studio.sub["status"] == "trialing"


def test_lumio_subscription_with_an_unknown_plan_is_an_error(studio):
    sub = studio.subscription()
    sub["items"]["data"][0]["price"]["id"] = "price_unknown"
    assert studio.event("customer.subscription.created", sub)["status"] == "failed"


def test_a_paid_subscription_ends_the_free_plan(studio):
    studio.set_sub(status="active", comped=True, trialEndsAt=None)
    studio.sub_event("created")
    assert studio.sub["comped"] is False
    studio.sub_event("deleted", status="canceled", at=ahead(seconds=5))
    studio.set_sub(currentPeriodEnd=ago(days=1))
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is not None


# --- how long a studio keeps access -------------------------------------------
def test_past_due_studio_keeps_access(studio):
    gallery = studio.add_gallery("live")
    studio.sub_event("updated", status="past_due", period_end=ago(days=1))
    studio.event("invoice.payment_failed", studio.invoice())
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None
    assert studio.tenant["status"] == "active"
    assert studio.gallery_status(gallery) == "live"


def past_due(studio, days: int) -> None:
    """The renewal failed `days` days ago and Stripe never ended the subscription."""
    studio.sub_event("updated", at=ago(days=days + 1), status="active")
    studio.sub_event("updated", at=ago(days=days), status="past_due",
                     previous={"status": "active"})


@pytest.mark.parametrize(("days", "locked"), [(29, False), (31, True)])
def test_past_due_ends_in_read_only_after_30_days(studio, days, locked):
    past_due(studio, days)
    assert studio.sub["pastDueSince"] == ago(days=days).replace(tzinfo=None)
    studio.billing.enforce_limits()
    assert (studio.sub["readOnlySince"] is not None) is locked
    assert studio.tenant["status"] == "active"  # its own 30 days start now


def test_repeated_past_due_events_do_not_restart_the_clock(studio):
    past_due(studio, 31)
    studio.sub_event("updated", at=ago(days=10), status="past_due")
    studio.sub_event("updated", status="past_due", cancel_at_period_end=True)
    assert studio.sub["pastDueSince"] == ago(days=31).replace(tzinfo=None)
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is not None


def test_events_out_of_order_do_not_restart_the_clock(studio):
    past_due(studio, 31)
    # Both older than the stored state: they neither leave past_due nor enter it again.
    studio.sub_event("updated", at=ago(days=32), status="active")
    studio.sub_event("updated", at=ago(days=33), status="past_due")
    assert studio.sub["status"] == "past_due"
    assert studio.sub["pastDueSince"] == ago(days=31).replace(tzinfo=None)


@pytest.mark.parametrize("status", ["active", "unpaid", "paused", "canceled"])
def test_the_clock_ends_with_past_due(studio, status):
    past_due(studio, 31)
    studio.sub_event("deleted" if status == "canceled" else "updated", at=ago(days=1),
                     status=status)
    assert studio.sub["status"] == status
    assert studio.sub["pastDueSince"] is None


def test_a_new_failure_after_a_payment_starts_a_new_clock(studio):
    past_due(studio, 40)
    studio.sub_event("updated", at=ago(days=20), status="active")
    studio.sub_event("updated", at=ago(days=5), status="past_due")
    assert studio.sub["pastDueSince"] == ago(days=5).replace(tzinfo=None)
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None


def test_payment_lifts_the_lock_of_a_past_due_studio_and_only_payment(studio):
    gallery = studio.add_gallery("live")
    past_due(studio, 65)
    studio.billing.enforce_limits()
    studio.set_sub(readOnlySince=ago(days=31))
    studio.billing.enforce_limits()
    assert studio.tenant["status"] == "suspended"

    studio.sub_event("updated", at=ago(days=1), status="past_due")
    assert studio.sub["readOnlySince"] is not None
    assert studio.tenant["status"] == "suspended"
    assert studio.gallery_status(gallery) == "archived"

    studio.sub_event("updated", status="active", previous={"status": "past_due"})
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None
    assert studio.tenant["status"] == "active"
    assert studio.gallery_status(gallery) == "live"


def test_paid_invoice_gives_a_past_due_studio_time_until_the_status_arrives(studio):
    """The billing run may come between invoice.paid and the new status."""
    past_due(studio, 40)
    studio.billing.enforce_limits()
    studio.set_sub(readOnlySince=ago(days=5))
    studio.event("invoice.paid", studio.invoice(), at=ago(days=50))  # an old one
    assert studio.sub["pastDueSince"] == ago(days=40).replace(tzinfo=None)
    # Settled without a payment, for example by the credit of a plan change.
    studio.event("invoice.paid", studio.invoice(amount_paid=0))
    assert studio.sub["pastDueSince"] == ago(days=40).replace(tzinfo=None)
    studio.event("invoice.paid", studio.invoice())
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None


def two_subscriptions(studio, days: int, status: str = "past_due") -> None:
    """The older A pays and has renewed; the stored, newer B stopped paying
    `days` days ago."""
    studio.sub_event("created", at=ago(days=days + 9), sub_id="sub_a", created=ago(days=300))
    studio.sub_event("created", at=ago(days=days + 5), sub_id="sub_b", created=ago(days=days + 5))
    studio.sub_event("updated", at=ago(days=days), sub_id="sub_b", status=status,
                     created=ago(days=days + 5), period_end=ago(days=days))
    studio.sub_event("updated", at=ago(days=days - 1), sub_id="sub_a", created=ago(days=300))


def test_short_past_due_does_not_bring_back_the_older_subscription(studio):
    two_subscriptions(studio, 29)
    studio.billing.enforce_limits()
    studio.sub_event("updated", sub_id="sub_a", created=ago(days=300))
    sub = studio.sub
    assert sub["stripeSubscriptionId"].startswith("sub_b")
    assert (sub["status"], sub["readOnlySince"]) == ("past_due", None)


@pytest.mark.parametrize("status", ["past_due", "unpaid", "paused"])
def test_studio_that_pays_for_an_older_subscription_is_never_locked(studio, status):
    gallery = studio.add_gallery("live")
    two_subscriptions(studio, 31)
    if status != "past_due":
        studio.sub_event("updated", at=ago(days=2), sub_id="sub_b", status=status,
                         created=ago(days=36), period_end=ago(days=31))
    studio.billing.enforce_limits()
    sub = studio.sub
    assert sub["stripeSubscriptionId"].startswith("sub_a")
    assert (sub["status"], sub["readOnlySince"], sub["pastDueSince"]) == ("active", None, None)

    # What B does without a payment no longer matters.
    studio.sub_event("updated", at=ago(days=1), sub_id="sub_b", status="past_due",
                     created=ago(days=36))
    studio.billing.enforce_limits()
    assert studio.sub["status"] == "active"
    assert studio.gallery_status(gallery) == "live"

    # A ends later: now nothing is paid any more.
    studio.sub_event("deleted", sub_id="sub_a", status="canceled", created=ago(days=300))
    studio.set_sub(currentPeriodEnd=ago(minutes=1))
    studio.billing.enforce_limits()
    assert studio.sub["status"] == "canceled"
    assert studio.sub["readOnlySince"] is not None


@pytest.mark.parametrize("last", ["canceled", "past_due", "expired"])
def test_past_due_studio_is_locked_if_the_older_subscription_no_longer_pays(studio, last):
    two_subscriptions(studio, 31)
    if last == "expired":  # no renewal, and no event either
        studio.sql(
            "UPDATE stripe_webhook_events SET payload = jsonb_set(payload, "
            "'{data,object,items,data,0,current_period_end}', to_jsonb(%s::bigint)) "
            "WHERE payload #>> '{data,object,id}' LIKE 'sub_a%%'",
            int(ago(days=4).timestamp()),
        )
    else:
        studio.sub_event("deleted" if last == "canceled" else "updated", at=ago(days=5),
                         sub_id="sub_a", status=last, created=ago(days=300))
    studio.billing.enforce_limits()
    assert studio.sub["stripeSubscriptionId"].startswith("sub_b")
    assert studio.sub["readOnlySince"] is not None


def locked_although_paid(studio, days: int) -> str:
    gallery = studio.add_gallery("live")
    two_subscriptions(studio, 70)
    studio.sql("UPDATE galleries SET status = 'archived', \"billingArchivedAt\" = NOW() "
               "WHERE id = %s", gallery)
    studio.sql("UPDATE tenants SET status = 'suspended', \"billingSuspendedAt\" = NOW() "
               "WHERE id = %s", studio.id)
    studio.set_sub(readOnlySince=ago(days=days))
    return gallery


@pytest.mark.parametrize("release", ["event", "run"])
def test_studio_locked_although_it_pays_is_released(studio, release):
    gallery = locked_although_paid(studio, 40)
    if release == "event":
        studio.sub_event("updated", sub_id="sub_a", created=ago(days=300))
    else:
        studio.billing.enforce_limits()
    assert studio.sub["stripeSubscriptionId"].startswith("sub_a")
    assert studio.sub["readOnlySince"] is None
    assert studio.tenant["status"] == "active"
    assert studio.gallery_status(gallery) == "live"


def test_paying_studio_is_not_locked_when_its_subscription_cannot_be_stored(
    studio, billing, monkeypatch
):
    two_subscriptions(studio, 31)

    def fail(*_args):
        raise RuntimeError("unknown plan")

    monkeypatch.setattr(billing, "_sync_subscription", fail)
    billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None
    studio.set_sub(readOnlySince=ago(days=31))
    billing.enforce_limits()
    assert studio.tenant["status"] == "active"


def test_billing_run_keeps_the_clock_in_step_with_the_status(studio):
    """An older worker, or the API, changed the status without the clock."""
    studio.set_sub(status="past_due", trialEndsAt=None)
    studio.billing.enforce_limits()
    assert studio.sub["pastDueSince"] is not None
    assert studio.sub["readOnlySince"] is None
    studio.set_sub(status="active", pastDueSince=ago(days=90))
    studio.billing.enforce_limits()
    assert studio.sub["pastDueSince"] is None
    assert studio.sub["readOnlySince"] is None


def test_free_plan_is_never_locked_for_being_past_due(studio):
    studio.set_sub(status="past_due", comped=True, pastDueSince=ago(days=90), trialEndsAt=None)
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None


def test_every_suspension_by_billing_starts_the_purge_from_zero(studio):
    old = ago(days=200)
    lapse(studio, 31)
    studio.sql(
        'UPDATE tenants SET "billingPurgeAt" = %s, "billingPurgeNoticeMailedAt" = %s, '
        '"billingPurgeFinalMailedAt" = %s, "billingPurgeMailedTo" = %s WHERE id = %s',
        old, old, old, ["x"], studio.id,
    )
    studio.billing.enforce_limits()
    assert studio.tenant["billingSuspendedAt"] is not None
    assert purge_fields(studio) == [None, None, None, []]


def test_payment_resets_the_purge(studio):
    lapse(studio, 31)
    studio.billing.enforce_limits()
    studio.sql(
        'UPDATE tenants SET "billingPurgeAt" = NOW(), "billingPurgeNoticeMailedAt" = NOW(), '
        '"billingPurgeFinalMailedAt" = NOW(), "billingPurgeMailedTo" = %s WHERE id = %s',
        ["x"], studio.id,
    )
    studio.sub_event("updated", sub_id="sub_2", created=NOW)
    assert studio.tenant["status"] == "active"
    assert purge_fields(studio) == [None, None, None, []]


def purge_fields(studio) -> list:
    return [studio.tenant[k] for k in ("billingPurgeAt", "billingPurgeNoticeMailedAt",
                                       "billingPurgeFinalMailedAt", "billingPurgeMailedTo")]


def test_cancelled_studio_keeps_the_period_it_paid_for(studio):
    end = ahead(days=300)
    studio.sub_event("updated", at=ago(minutes=5), period_end=end)
    studio.sub_event("deleted", status="canceled", period_end=end,
                     cancellation_details={"reason": "cancellation_requested"})
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None
    assert studio.sub["currentPeriodEnd"] == end.replace(tzinfo=None)


@pytest.mark.parametrize(("left", "kept"), [(300, 30), (9, 9)])
def test_unpaid_period_is_not_kept_in_full_but_never_cut_below_30_days(studio, left, kept):
    end = ahead(days=left)
    studio.sub_event("updated", at=ago(minutes=5), status="past_due", period_end=end)
    studio.sub_event("deleted", status="canceled", period_end=end,
                     cancellation_details={"reason": "payment_failed"})
    assert studio.sub["currentPeriodEnd"] == ahead(days=kept).replace(tzinfo=None)
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None


def test_repeated_unpaid_events_do_not_extend_the_access(studio):
    end = ahead(days=300)
    studio.sub_event("updated", at=ago(days=20), status="unpaid", period_end=end)
    studio.sub_event("updated", status="unpaid", period_end=end)
    assert studio.sub["currentPeriodEnd"] == ahead(days=10).replace(tzinfo=None)


@pytest.mark.parametrize("status", ["unpaid", "paused", "canceled", "incomplete_expired"])
def test_studio_without_a_running_subscription_becomes_read_only(studio, status):
    studio.set_sub(status=status, stripeSubscriptionId="sub_z",
                   currentPeriodEnd=ago(days=1), trialEndsAt=None)
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is not None


def test_recovered_studio_is_not_locked_again(studio):
    gallery = studio.add_gallery("live")
    studio.sub_event("updated", at=ago(days=40), status="unpaid", period_end=ago(days=35))
    studio.set_sub(readOnlySince=ago(days=31))
    studio.billing.enforce_limits()
    studio.sub_event("updated", status="active")
    studio.sub_event("updated", at=ago(days=1), status="unpaid", period_end=ago(days=35))
    studio.billing.enforce_limits()
    assert studio.sub["readOnlySince"] is None
    assert studio.tenant["status"] == "active"
    assert studio.gallery_status(gallery) == "live"


# --- invoices -----------------------------------------------------------------
@pytest.mark.parametrize(
    ("invoice", "at", "lifted"),
    [
        ({}, NOW, True),
        ({"parent": None, "subscription": "stored"}, NOW, True),  # older API versions
        ({"parent": None}, NOW, False),  # a one-off invoice
        ({"sub_id": "sub_9"}, NOW, False),
        ({}, ago(days=6), False),  # paid before the studio was locked
        # Settled without a payment, for example by the credit of a plan change.
        ({"amount_paid": 0}, NOW, False),
        ({"amount_paid": None}, NOW, False),
    ],
)
@pytest.mark.parametrize("status", ["past_due", "unpaid"])
def test_paid_invoice_lifts_the_lock_of_its_subscription(studio, status, invoice, at, lifted):
    studio.set_sub(status=status, stripeSubscriptionId=studio.subscription()["id"],
                   readOnlySince=ago(days=5), trialEndsAt=None)
    invoice = dict(invoice)
    sub_id = invoice.pop("sub_id", "sub_1")
    if invoice.get("subscription"):
        invoice["subscription"] = studio.subscription()["id"]
    studio.event("invoice.paid", studio.invoice(sub_id, **invoice), at=at)
    assert (studio.sub["readOnlySince"] is None) is lifted


@pytest.mark.parametrize("status", ["past_due", "unpaid"])
def test_invoice_without_a_payment_does_not_lift_a_suspension(studio, status):
    studio.set_sub(status=status, stripeSubscriptionId=studio.subscription()["id"],
                   readOnlySince=ago(days=31), trialEndsAt=None)
    studio.billing.enforce_limits()
    assert studio.tenant["status"] == "suspended"
    studio.event("invoice.paid", studio.invoice(amount_paid=0))
    assert studio.tenant["status"] == "suspended"
    assert studio.sub["readOnlySince"] is not None
    studio.event("invoice.paid", studio.invoice(amount_paid=1900))
    assert studio.tenant["status"] == "active"


@pytest.mark.parametrize("status", ["past_due", "unpaid"])
def test_scheduling_or_undoing_a_cancellation_does_not_lift_a_suspension(studio, status):
    gallery = studio.add_gallery("live")
    studio.set_sub(status=status, stripeSubscriptionId=studio.subscription()["id"],
                   readOnlySince=ago(days=31), trialEndsAt=None)
    studio.billing.enforce_limits()
    locked_since = studio.sub["readOnlySince"]
    for cancel in (True, False):
        studio.sub_event("updated", status=status, cancel_at_period_end=cancel,
                         previous={"cancel_at_period_end": not cancel})
        assert studio.sub["cancelAtPeriodEnd"] is cancel  # the event was applied
        studio.billing.enforce_limits()
        assert studio.tenant["status"] == "suspended"
        assert studio.sub["readOnlySince"] == locked_since
        assert studio.gallery_status(gallery) == "archived"


# --- the audit log -----------------------------------------------------------


def audit(studio: Studio) -> list[tuple[str, dict]]:
    rows = studio.conn.execute(
        'SELECT action, payload FROM events WHERE "tenantId" = %s ORDER BY "createdAt"',
        (studio.id,),
    ).fetchall()
    return [(row["action"], row["payload"]) for row in rows]


def test_payments_are_in_the_audit_log(studio):
    studio.sub_event("created", at=ago(minutes=30), status="trialing")
    studio.event("invoice.payment_failed", studio.invoice(), at=ago(minutes=20))
    studio.event("invoice.paid", {**studio.invoice(), "amount_paid": 9000}, at=ago(minutes=10))
    studio.event("invoice.paid", {**studio.invoice(), "amount_paid": 0}, at=ago(minutes=5))
    log = [(action, p) for action, p in audit(studio) if action.startswith("billing.payment")]
    assert [action for action, _ in log] == ["billing.payment_failed", "billing.payment_succeeded"]
    assert log[1][1]["amountCents"] == 9000
    assert log[1][1]["trigger"] == "automatic"


def test_only_changes_of_the_subscription_are_in_the_audit_log(studio):
    studio.sub_event("created", at=ago(minutes=30), status="trialing")
    studio.sub_event("updated", at=ago(minutes=20), status="active")
    studio.sub_event("updated", at=ago(minutes=10), status="active")
    studio.sub_event("deleted", at=ago(minutes=5), status="canceled")
    log = [(action, p["previousStatus"], p["status"]) for action, p in audit(studio)
           if action.startswith("billing.subscription")]
    assert log[-2:] == [
        ("billing.subscription_updated", "trialing", "active"),
        ("billing.subscription_ended", "active", "canceled"),
    ]


def test_locks_are_in_the_audit_log_once(studio):
    studio.set_sub(status="trialing", trialEndsAt=ago(days=1), stripeSubscriptionId=None)
    studio.billing.enforce_limits()
    studio.billing.enforce_limits()
    studio.set_sub(readOnlySince=ago(days=31))
    studio.billing.enforce_limits()
    studio.billing.enforce_limits()
    assert audit(studio) == [
        ("billing.read_only", {"reason": "trial_expired"}),
        ("billing.suspended", {"reason": "read_only_30_days"}),
    ]
