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
                   archiveNoticeMailedAt=ago(days=300), purgeReminderMailedAt=ago(days=30),
                   reclaimGraceAt=ago(days=3))
    studio.sub_event("updated", sub_id="sub_2", created=NOW)
    sub = studio.sub
    assert sub["reclaimGraceAt"] is None
    assert [sub[k] for k in ("archivedSince", "purgeScheduledFor",
                             "archiveNoticeMailedAt", "purgeReminderMailedAt")] == [None] * 4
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
