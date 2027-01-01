"""
Lumio Worker — Stripe Webhook Processor

Verarbeitet Stripe-Webhook-Events asynchron. Der API-Endpoint
POST /billing/webhook:
  1. validiert die Stripe-Signatur (sync)
  2. legt einen stripe_webhook_events-Row an
  3. enqueued einen Job in lumio:jobs:stripe_webhook
  4. antwortet sofort 200 OK

Dieser Worker holt die Jobs aus dem Stream, lookups den Row in der DB,
und verarbeitet je nach Event-Type:

  - customer.subscription.created/updated/deleted
      -> billing_subscriptions upsert; an active subscription also lifts
         what billing had restricted (_reactivate)
  - invoice.paid
      -> lifts the restrictions
  - invoice.payment_failed
      -> logged; the status comes with customer.subscription.updated
  - checkout.session.completed
      -> Initial-Sign-up: Tenant <-> Customer mapping persisten

Print shop events come from the studios' connected accounts and carry the
account id in event["account"]; subscription events come from the platform
itself and carry none. The two groups are kept strictly apart:

  - payment_intent.succeeded / payment_intent.payment_failed
      -> print_orders + print_order_events
  - account.updated
      -> tenant_stripe_connect

On an error the handler's changes are rolled back and the event is stored as
'failed' with its errorMessage. retry_stripe_events sends failed and stuck
events again, a limited number of times.
"""
from __future__ import annotations

import json
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import psycopg
import structlog

from app import app
from db import get_conn

log = structlog.get_logger(__name__)

# Retries of a failed or stuck event, 5, 20, 45, 80 and 125 minutes after the
# one before. Stripe itself also gives up after three days.
MAX_EVENT_RETRIES = 5
MAX_EVENT_AGE_DAYS = 3

# Stripe subscription statuses that never change again.
ENDED_STATUSES = ("canceled", "incomplete_expired")
# Statuses in which nothing is paid; the studio becomes read-only when its
# period is over.
UNPAID_STATUSES = ("unpaid", "paused")
# Stripe moves the period on at a renewal even if the payment fails. A studio
# that never paid for the current period keeps access for at most this long
# after Stripe gave up, and never longer than the period itself.
PAYMENT_FAILED_GRACE_DAYS = 30
# Stripe keeps a subscription past_due while it retries the payment, and then
# ends it or marks it as unpaid. If it does neither, the studio becomes
# read-only after this time.
PAST_DUE_LIMIT_DAYS = 30

# Storage of one storage pack in GiB. The same as STORAGE_ADDON.gibPerUnit in
# apps/api/src/services/plans.ts (checked by plans.test.ts there).
STORAGE_PACK_GIB = 200


# =============================================================================
# Helpers
# =============================================================================
def _find_plan_by_stripe_price(
    conn: psycopg.Connection, price_id: str
) -> dict[str, Any] | None:
    row = conn.execute(
        'SELECT id, slug, "stripePriceIdMonthly", "stripePriceIdYearly" '
        'FROM billing_plans '
        'WHERE "stripePriceIdMonthly" = %s OR "stripePriceIdYearly" = %s '
        'LIMIT 1',
        (price_id, price_id),
    ).fetchone()
    return dict(row) if row else None


def _find_tenant_by_customer(
    conn: psycopg.Connection, customer_id: str
) -> str | None:
    row = conn.execute(
        'SELECT id FROM tenants WHERE "stripeCustomerId" = %s LIMIT 1',
        (customer_id,),
    ).fetchone()
    return str(row["id"]) if row else None


# Which task rebuilds the previews of a file, by files.kind: the same tasks
# consumer.py starts for the jobs of enqueueRegeneration in the API's
# services/billing-archive.ts. Files the studio has hidden are rebuilt as well
# and stay hidden (db.mark_file_ready).
_RENDITION_TASKS = {
    "video": "tasks.process_video.transcode",
    "raw": "tasks.process_raw.generate_raw_preview",
    "pdf": "tasks.process_pdf.generate_pdf_renditions",
}


def _log_event(
    conn: psycopg.Connection, tenant_id: Any, action: str, payload: dict[str, Any]
) -> None:
    """An entry in the audit log of the studio. In the caller's transaction,
    so a retried Stripe event does not leave two."""
    conn.execute(
        'INSERT INTO events ("tenantId", "actorType", "actorId", action, '
        '"targetType", "targetId", payload) '
        "VALUES (%s, 'system', 'billing', %s, 'tenant', %s, %s::jsonb)",
        (tenant_id, action, str(tenant_id), json.dumps(payload)),
    )


def _trigger(event: dict[str, Any]) -> str:
    """Who made Stripe do it: "request" for a request by a person (in Lumio,
    the Stripe portal or the dashboard), "automatic" for Stripe itself, such
    as a renewal or the end of a trial."""
    return "request" if (event.get("request") or {}).get("id") else "automatic"


def _reactivate(conn: psycopg.Connection, tenant_id: str) -> None:
    """The studio pays again: undoes everything billing did to it while it
    did not, and nothing else. A suspension by a super admin, a pending
    deletion and galleries the studio archived itself stay as they are.
    Same rules as liftBillingRestrictions in the API's
    services/billing-archive.ts. No-op for a studio without restrictions.

    The preview jobs are sent before the commit: if that fails, the archive
    flag stays and the whole step is repeated."""
    row = conn.execute(
        'SELECT "archivedSince" FROM billing_subscriptions '
        'WHERE "tenantId" = %s FOR UPDATE',
        (tenant_id,),
    ).fetchone()
    if not row:
        return
    conn.execute(
        'UPDATE billing_subscriptions '
        'SET "readOnlySince" = NULL, "archivedSince" = NULL, '
        '    "purgeScheduledFor" = NULL, "purgeDateAnnounced" = FALSE, '
        '    "archiveNoticeMailedAt" = NULL, '
        '    "purgeReminderMailedAt" = NULL, "reclaimGraceAt" = NULL, '
        '    "updatedAt" = NOW() '
        'WHERE "tenantId" = %s '
        '  AND ("readOnlySince" IS NOT NULL OR "archivedSince" IS NOT NULL)',
        (tenant_id,),
    )
    unsuspended = conn.execute(
        "UPDATE tenants SET status = 'active', "
        '"billingSuspendedAt" = NULL, "billingPurgeAt" = NULL, '
        '"billingPurgeNoticeMailedAt" = NULL, "billingPurgeFinalMailedAt" = NULL, '
        '"billingPurgeMailedTo" = DEFAULT, "updatedAt" = NOW() '
        "WHERE id = %s AND status = 'suspended' "
        'AND "billingSuspendedAt" IS NOT NULL RETURNING id',
        (tenant_id,),
    ).fetchall()
    conn.execute(
        'UPDATE tenants SET "stripeCancelFailedAt" = NULL, "stripeCancelError" = NULL '
        "WHERE id = %s AND status = 'active' AND \"stripeCancelFailedAt\" IS NOT NULL "
        # The error of a refund that is still owed stays.
        "AND \"deletionRefundState\" IS DISTINCT FROM 'pending'",
        (tenant_id,),
    )
    galleries = conn.execute(
        "UPDATE galleries SET status = 'live', "
        '"billingArchivedAt" = NULL, "updatedAt" = NOW() '
        "WHERE \"tenantId\" = %s AND status = 'archived' "
        'AND "billingArchivedAt" IS NOT NULL RETURNING id',
        (tenant_id,),
    ).fetchall()
    files = []
    if row["archivedSince"]:
        files = conn.execute(
            "SELECT f.id, f.kind FROM files f "
            'JOIN galleries g ON g.id = f."galleryId" '
            "WHERE g.\"tenantId\" = %s AND f.status IN ('ready', 'failed', 'hidden')",
            (tenant_id,),
        ).fetchall()
        for file in files:
            app.send_task(
                _RENDITION_TASKS.get(
                    file["kind"], "tasks.process_file.generate_renditions"
                ),
                args=[str(file["id"])],
            )
    if not (unsuspended or galleries or row["archivedSince"]):
        return
    details = {
        "unsuspended": bool(unsuspended),
        "galleriesRestored": len(galleries),
        "filesQueued": len(files),
    }
    _log_event(conn, tenant_id, "tenant.reactivated_by_billing", details)
    log.info("billing.tenant_reactivated", tenant_id=tenant_id, **details)


def _utc(timestamp: int) -> datetime:
    """A Stripe timestamp as stored in the database (naive UTC)."""
    return datetime.fromtimestamp(timestamp, tz=UTC).replace(tzinfo=None)


def _is_end(event: dict[str, Any]) -> bool:
    return (
        event["type"] == "customer.subscription.deleted"
        or event["data"]["object"]["status"] in ENDED_STATUSES
    )


def _past_due_too_long(stored: dict[str, Any], at: datetime) -> bool:
    since = stored["pastDueSince"]
    return stored["status"] == "past_due" and bool(
        stored["readOnlySince"]
        or (since and since <= at - timedelta(days=PAST_DUE_LIMIT_DAYS))
    )


def _ignore_reason(
    stored: dict[str, Any] | None, event: dict[str, Any]
) -> str | None:
    """Why a subscription event must not change the stored row, or None if it
    applies. `stored` is the studio's billing_subscriptions row.

    Stripe delivers events in any order, more than once, and for every
    subscription of the customer, so arrival says nothing. What counts is
    which subscription the event is about and when it was created."""
    sub = event["data"]["object"]
    status = sub["status"]
    at = _utc(event["created"])
    ended = _is_end(event)
    stored_id = stored["stripeSubscriptionId"] if stored else None
    state_at = stored["stripeStateAt"] if stored else None

    if stored and stored_id == sub["id"]:
        if ended:
            return None  # final, whenever it arrives
        if state_at is None:
            return None
        if stored["status"] in ENDED_STATUSES:
            return "subscription_ended"
        if at < state_at:
            return "older_state"
        if at == state_at:
            # Stripe's times are in seconds. Within one, only a change that
            # starts from the stored status is known to be the newer one.
            if event["type"] == "customer.subscription.created":
                return "older_state"
            before = (event["data"].get("previous_attributes") or {}).get("status", status)
            if stored["status"] not in (status, before):
                return "older_state"
        return None

    # Another subscription than the stored one, or the first.
    if ended or status == "incomplete":
        return "other_subscription_not_running"
    if not stored:
        return None
    paid = status in ("active", "trialing")
    if stored_id is None:
        # A free plan by the super admin only gives way to a paid one.
        return None if paid or not stored["comped"] else "free_plan"
    since = stored["stripeSubscriptionCreatedAt"] or stored["currentPeriodStart"]
    newer_subscription = since is None or _utc(sub["created"]) > since
    newer_state = state_at is None or at > state_at
    if stored["status"] in ENDED_STATUSES:
        return None if newer_subscription or newer_state else "older_state"
    if not paid:
        return "other_subscription_running"
    if newer_subscription:
        return None
    # An older one that is still paid counts once the stored one gives no access.
    if newer_state and (
        stored["status"] in UNPAID_STATUSES or _past_due_too_long(stored, at)
    ):
        return None
    return "other_subscription_running"


def _newer_event_processed(
    conn: psycopg.Connection, subscription_id: str, created: int
) -> bool:
    """Whether a newer event about this subscription, or its end, was
    processed already. For subscriptions whose state has no stored time to
    compare with."""
    row = conn.execute(
        """
        SELECT EXISTS (
          SELECT 1 FROM stripe_webhook_events
          WHERE status = 'processed'
            AND payload #>> '{data,object,id}' = %s
            AND (
              type = 'customer.subscription.deleted'
              OR (
                type LIKE 'customer.subscription.%%'
                AND "createdAt" > NOW() - make_interval(days => %s)
                AND (payload->>'created')::bigint > %s
              )
            )
        ) AS newer
        """,
        (subscription_id, MAX_EVENT_AGE_DAYS + 1, created),
    ).fetchone()
    return bool(row["newer"])


def _lock_subscription(
    conn: psycopg.Connection, tenant_id: str
) -> dict[str, Any] | None:
    """The studio's subscription row, locked until the event is handled."""
    query = (
        'SELECT "stripeSubscriptionId", status, comped, "stripeStateAt", '
        '       "stripeSubscriptionCreatedAt", "currentPeriodStart", '
        '       "currentPeriodEnd", "readOnlySince", "pastDueSince" '
        'FROM billing_subscriptions WHERE "tenantId" = %s FOR UPDATE'
    )
    row = conn.execute(query, (tenant_id,)).fetchone()
    if not row:
        # Nothing to lock yet: two first events must not both see no row.
        conn.execute("SELECT id FROM tenants WHERE id = %s FOR UPDATE", (tenant_id,))
        row = conn.execute(query, (tenant_id,)).fetchone()
    return row


def _is_foreign(
    stored: dict[str, Any] | None, tenant_id: str, sub: dict[str, Any]
) -> bool:
    """A subscription of the same Stripe customer that Lumio did not sell, or
    that names another studio."""
    if stored and stored["stripeSubscriptionId"] == sub["id"]:
        return False
    owner = (sub.get("metadata") or {}).get("lumio_tenant_id")
    if owner:
        return owner != tenant_id
    return not any(
        ((item.get("price") or {}).get("lookup_key") or "").startswith("plan_")
        for item in sub.get("items", {}).get("data", [])
    )


def _is_refunded(
    conn: psycopg.Connection, tenant_id: str, subscription_id: str
) -> bool:
    """Whether the API refunded this subscription, because the owner asked for
    the deletion of the studio soon after the checkout. It gives no access any
    more, whatever a late event says."""
    row = conn.execute(
        'SELECT %s = ANY("refundedSubscriptionIds") AS refunded '
        'FROM tenants WHERE id = %s',
        (subscription_id, tenant_id),
    ).fetchone()
    return bool(row and row["refunded"])


def _other_paid_subscription(
    conn: psycopg.Connection, tenant_id: str, subscription_id: str, at: int
) -> dict[str, Any] | None:
    """The newest event of another Lumio subscription of the studio that is
    still paid for at the time `at`, when the given one ends or gives no
    access any more. Usually None: a second one only exists if the studio went
    through the checkout twice."""
    rows = conn.execute(
        """
        SELECT DISTINCT ON (payload #>> '{data,object,id}') payload
        FROM stripe_webhook_events
        WHERE "tenantId" = %s
          AND status = 'processed'
          AND type LIKE 'customer.subscription.%%'
          AND payload #>> '{data,object,id}' <> %s
        ORDER BY payload #>> '{data,object,id}',
                 (type = 'customer.subscription.deleted') DESC,
                 (payload->>'created')::bigint DESC
        """,
        (tenant_id, subscription_id),
    ).fetchall()
    paid = []
    for row in rows:
        sub = row["payload"]["data"]["object"]
        ends = [
            item.get("current_period_end") or sub.get("current_period_end") or 0
            for item in sub.get("items", {}).get("data", [])
        ]
        if (
            not _is_end(row["payload"])
            and sub["status"] in ("active", "trialing")
            and not _is_foreign(None, tenant_id, sub)
            and not _is_refunded(conn, tenant_id, sub["id"])
            # A renewal would have sent an event: without one, it is over.
            and max(ends, default=0) + MAX_EVENT_AGE_DAYS * 86400 > at
        ):
            paid.append(row["payload"])
    return max(paid, key=lambda e: e["data"]["object"]["created"], default=None)


def _switch_to_paid_subscriptions(conn: psycopg.Connection) -> list[Any]:
    """Studios whose stored subscription is unpaid, or past_due for too long,
    while they pay for another one: that one takes over, which also lifts a
    lock. Returns these studios; the caller must not lock them, even if the
    switch failed."""
    rows = conn.execute(
        """
        SELECT "tenantId", "stripeSubscriptionId"
        FROM billing_subscriptions
        WHERE comped = FALSE
          AND "stripeSubscriptionId" IS NOT NULL
          AND (status = ANY(%s)
               OR (status = 'past_due'
                   AND ("readOnlySince" IS NOT NULL
                        OR "pastDueSince" < NOW() - make_interval(days => %s))))
        FOR UPDATE
        """,
        ([*UNPAID_STATUSES], PAST_DUE_LIMIT_DAYS),
    ).fetchall()
    paying = []
    now = int(datetime.now(UTC).timestamp())
    for row in rows:
        tenant_id = str(row["tenantId"])
        other = _other_paid_subscription(
            conn, tenant_id, row["stripeSubscriptionId"], now
        )
        if not other:
            continue
        paying.append(row["tenantId"])
        try:
            with conn.transaction():
                _sync_subscription(conn, tenant_id, None, other)
        except Exception:
            log.exception("billing.switch_subscription_failed", tenant_id=tenant_id)
    return paying


def _unpaid_period_end(
    period_end: datetime | None, at: datetime
) -> datetime:
    limit = at + timedelta(days=PAYMENT_FAILED_GRACE_DAYS)
    return min(period_end, limit) if period_end else limit


def _end_subscription(
    conn: psycopg.Connection,
    tenant_id: str,
    stored: dict[str, Any],
    event: dict[str, Any],
) -> None:
    """The stored subscription is over. A period that was paid for stays
    usable until its end; enforce_limits locks the studio after that."""
    sub = event["data"]["object"]
    at = _utc(event["created"])
    status = sub["status"] if sub["status"] in ENDED_STATUSES else "canceled"
    reason = (sub.get("cancellation_details") or {}).get("reason")
    period_end = stored["currentPeriodEnd"]
    if stored["status"] not in ENDED_STATUSES and (
        reason == "payment_failed"
        or status == "incomplete_expired"
        or stored["status"] in ("past_due", *UNPAID_STATUSES)
    ):
        period_end = _unpaid_period_end(period_end, at)
    conn.execute(
        'UPDATE billing_subscriptions '
        'SET status = %s, comped = FALSE, "currentPeriodEnd" = %s, '
        '    "pastDueSince" = NULL, '
        '    "stripeStateAt" = GREATEST("stripeStateAt", %s), "updatedAt" = NOW() '
        'WHERE "tenantId" = %s',
        (status, period_end, at, tenant_id),
    )
    if stored["status"] != status:
        _log_event(
            conn,
            tenant_id,
            "billing.subscription_ended",
            {
                "status": status,
                "previousStatus": stored["status"],
                "reason": reason,
                "accessUntil": period_end.isoformat() if period_end else None,
                "trigger": _trigger(event),
            },
        )
    log.info(
        "stripe.subscription_ended",
        tenant_id=tenant_id,
        subscription_id=sub["id"],
        status=status,
    )


def _sync_subscription(
    conn: psycopg.Connection,
    tenant_id: str,
    stored: dict[str, Any] | None,
    event: dict[str, Any],
) -> None:
    """Aus einem Stripe-Subscription-Object den billing_subscriptions-Row
    upserten. Items werden via price.lookup_key in Plan-Item vs Storage-
    Pack-Item aufgedröselt. The caller holds the lock on the row and has
    checked that the event applies."""
    sub = event["data"]["object"]
    items = sub.get("items", {}).get("data", [])
    plan_item = None
    storage_item = None
    for item in items:
        lookup_key = (item.get("price") or {}).get("lookup_key") or ""
        if lookup_key.startswith("plan_"):
            plan_item = item
        elif lookup_key.startswith("storage_pack_"):
            storage_item = item

    if not plan_item:
        keys = [(i.get("price") or {}).get("lookup_key") or "?" for i in items]
        raise RuntimeError(
            f"Subscription {sub['id']} hat kein Plan-Item — lookup_keys: {keys}"
        )

    price_id = plan_item["price"]["id"]
    plan = _find_plan_by_stripe_price(conn, price_id)
    if not plan:
        raise RuntimeError(
            f"Plan für Stripe-Price {price_id} nicht in DB — "
            f"Bootstrap-Script gelaufen?"
        )

    storage_addon_gib = 0
    if storage_item:
        storage_addon_gib = (storage_item.get("quantity") or 0) * STORAGE_PACK_GIB

    billing_interval = (
        "yearly" if price_id == plan["stripePriceIdYearly"] else "monthly"
    )

    # current_period_start / _end: in Stripe API 2025-08-27+ liegen
    # sie auf den SUBSCRIPTION ITEMS, nicht mehr auf der Subscription
    # selbst. Wir lesen primär vom Plan-Item, mit Fallback auf das
    # Subscription-Object (für ältere API-Versionen oder Edge-Cases).
    # Wenn beides fehlt: NULL — die Subscription ist dann wahrscheinlich
    # gerade erst created und Stripe schickt das Update später nach.
    def _period_ts(key: str) -> int | None:
        v = plan_item.get(key)
        if v:
            return v
        v = sub.get(key)
        if v:
            return v
        # Manchmal liegt's im trial-Window: current_period_end ist dann
        # leer, aber trial_end gibt Auskunft.
        if key == "current_period_end":
            return sub.get("trial_end")
        if key == "current_period_start":
            return sub.get("start_date") or sub.get("created")
        return None

    period_start_ts = _period_ts("current_period_start")
    period_end_ts = _period_ts("current_period_end")
    if not period_start_ts or not period_end_ts:
        raise RuntimeError(
            f"Subscription {sub['id']} hat keine current_period_*-Werte — "
            f"verfügbare Sub-Keys: {sorted(sub.keys())[:20]}, "
            f"Item-Keys: {sorted(plan_item.keys())[:20]}"
        )
    period_start = _utc(period_start_ts)
    period_end = _utc(period_end_ts)
    trial_end = _utc(sub["trial_end"]) if sub.get("trial_end") else None

    storage_item_id = storage_item["id"] if storage_item else None
    cancel_at_period_end = bool(sub.get("cancel_at_period_end"))
    status = sub["status"]
    if status in UNPAID_STATUSES:
        period_end = _unpaid_period_end(period_end, _utc(event["created"]))
        if (
            stored
            and stored["stripeSubscriptionId"] == sub["id"]
            and stored["status"] in UNPAID_STATUSES
            and stored["currentPeriodEnd"]
        ):
            # Still unpaid: another event does not extend the access.
            period_end = min(period_end, stored["currentPeriodEnd"])

    past_due_since = None
    if status == "past_due":
        past_due_since = _utc(event["created"])
        if (
            stored
            and stored["stripeSubscriptionId"] == sub["id"]
            and stored["status"] == "past_due"
            and stored["pastDueSince"]
        ):
            # Still past due: another event does not extend the access.
            past_due_since = stored["pastDueSince"]

    # For the audit log. Not `stored`: it can be None for a studio that has a row.
    before = conn.execute(
        'SELECT status, "billingInterval" AS interval, "cancelAtPeriodEnd", '
        '       "storageAddonGib", "stripeSubscriptionId" AS "subscriptionId", '
        '       "planId"::text AS "planId" '
        'FROM billing_subscriptions WHERE "tenantId" = %s',
        (tenant_id,),
    ).fetchone()
    conn.execute(
        '''
        INSERT INTO billing_subscriptions (
          "tenantId", "planId", status, "billingInterval",
          "stripeSubscriptionId", "stripePlanItemId",
          "stripeStorageAddonItemId", "storageAddonGib",
          "currentPeriodStart", "currentPeriodEnd",
          "cancelAtPeriodEnd", "trialEndsAt",
          "stripeSubscriptionCreatedAt", "stripeStateAt", "pastDueSince",
          "createdAt", "updatedAt"
        ) VALUES (
          %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW(), NOW()
        )
        ON CONFLICT ("tenantId") DO UPDATE SET
          "planId" = EXCLUDED."planId",
          status = EXCLUDED.status,
          comped = FALSE,
          "billingInterval" = EXCLUDED."billingInterval",
          "stripeSubscriptionId" = EXCLUDED."stripeSubscriptionId",
          "stripePlanItemId" = EXCLUDED."stripePlanItemId",
          "stripeStorageAddonItemId" = EXCLUDED."stripeStorageAddonItemId",
          "storageAddonGib" = EXCLUDED."storageAddonGib",
          "currentPeriodStart" = EXCLUDED."currentPeriodStart",
          "currentPeriodEnd" = EXCLUDED."currentPeriodEnd",
          "cancelAtPeriodEnd" = EXCLUDED."cancelAtPeriodEnd",
          "trialEndsAt" = EXCLUDED."trialEndsAt",
          "stripeSubscriptionCreatedAt" = EXCLUDED."stripeSubscriptionCreatedAt",
          "stripeStateAt" = EXCLUDED."stripeStateAt",
          "pastDueSince" = EXCLUDED."pastDueSince",
          "updatedAt" = NOW()
        ''',
        (
            tenant_id, plan["id"], status, billing_interval,
            sub["id"], plan_item["id"], storage_item_id,
            storage_addon_gib, period_start, period_end,
            cancel_at_period_end, trial_end,
            _utc(sub["created"]), _utc(event["created"]), past_due_since,
        ),
    )
    if status in ("active", "trialing"):
        _reactivate(conn, tenant_id)

    after = {
        "status": status,
        "interval": billing_interval,
        "cancelAtPeriodEnd": cancel_at_period_end,
        "storageAddonGib": storage_addon_gib,
        "subscriptionId": sub["id"],
        "planId": str(plan["id"]),
    }
    changed = (
        [key for key, value in after.items() if before[key] != value]
        if before
        else list(after)
    )
    if changed:
        _log_event(
            conn,
            tenant_id,
            "billing.subscription_updated",
            {
                "status": status,
                "previousStatus": before["status"] if before else None,
                "plan": plan["slug"],
                "interval": billing_interval,
                "cancelAtPeriodEnd": cancel_at_period_end,
                "periodEnd": period_end.isoformat(),
                "changed": [key.removesuffix("Id") for key in changed],
                "trigger": _trigger(event),
            },
        )

    log.info(
        "stripe.subscription_synced",
        tenant_id=tenant_id,
        subscription_id=sub["id"],
        status=status,
        plan_slug=plan["slug"],
        billing_interval=billing_interval,
        storage_addon_gib=storage_addon_gib,
    )


# =============================================================================
# Event-Handler
# =============================================================================
def _handle_subscription_event(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    sub = event["data"]["object"]
    customer_id = sub["customer"]
    tenant_id = _find_tenant_by_customer(conn, customer_id)
    if not tenant_id:
        log.warning(
            "stripe.subscription.no_tenant_for_customer",
            customer_id=customer_id,
            subscription_id=sub["id"],
        )
        return None

    stored = _lock_subscription(conn, tenant_id)
    if _is_foreign(stored, tenant_id, sub):
        reason = "foreign_subscription"
    elif not _is_end(event) and _is_refunded(conn, tenant_id, sub["id"]):
        reason = "refunded_subscription"
    else:
        reason = _ignore_reason(stored, event)
    if (
        reason is None
        and not _is_end(event)
        and not (
            stored
            and stored["stripeSubscriptionId"] == sub["id"]
            and stored["stripeStateAt"]
        )
        and _newer_event_processed(conn, sub["id"], event["created"])
    ):
        reason = "older_state"
    if reason:
        log.info(
            "stripe.subscription.event_ignored",
            tenant_id=tenant_id,
            subscription_id=sub["id"],
            type=event["type"],
            status=sub["status"],
            reason=reason,
        )
    elif _is_end(event):
        _end_subscription(conn, tenant_id, stored, event)
        other = _other_paid_subscription(conn, tenant_id, sub["id"], event["created"])
        if other:
            try:
                with conn.transaction():
                    _sync_subscription(conn, tenant_id, None, other)
            except Exception:
                # The end above must still be stored.
                log.exception(
                    "stripe.subscription.fallback_failed", tenant_id=tenant_id
                )
    else:
        _sync_subscription(conn, tenant_id, stored, event)
    return tenant_id


def _invoice_subscription_id(invoice: dict[str, Any]) -> str | None:
    """The subscription an invoice belongs to; None for a one-off invoice."""
    parent = invoice.get("parent") or {}
    details = parent.get("subscription_details") or {}
    # Older API versions have it on the invoice itself.
    return details.get("subscription") or invoice.get("subscription")


def _handle_invoice_paid(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    invoice = event["data"]["object"]
    customer_id = invoice.get("customer")
    if not customer_id:
        return None
    tenant_id = _find_tenant_by_customer(conn, customer_id)
    if not tenant_id:
        return None

    # The status follows with customer.subscription.updated; this only lifts
    # the lock a little earlier. Not for a payment from before the lock, and
    # not without a payment: a credit, for example from a plan change, settles
    # an invoice with amount_paid 0.
    stored = _lock_subscription(conn, tenant_id)
    pays_current = bool(
        (invoice.get("amount_paid") or 0) > 0
        and stored
        and stored["stripeSubscriptionId"]
        and stored["stripeSubscriptionId"] == _invoice_subscription_id(invoice)
    )
    if pays_current and stored["status"] == "past_due":
        # Or the next billing run would lock the studio again before the new
        # status is here.
        conn.execute(
            'UPDATE billing_subscriptions '
            'SET "pastDueSince" = GREATEST("pastDueSince", %s), "updatedAt" = NOW() '
            'WHERE "tenantId" = %s',
            (_utc(event["created"]), tenant_id),
        )
    if (
        pays_current
        and stored["status"] in ("past_due", "unpaid")
        and stored["readOnlySince"]
        and _utc(event["created"]) > stored["readOnlySince"]
    ):
        _reactivate(conn, tenant_id)
    if (invoice.get("amount_paid") or 0) > 0:
        _log_event(
            conn,
            tenant_id,
            "billing.payment_succeeded",
            {
                "amountCents": invoice["amount_paid"],
                "currency": invoice.get("currency"),
                "invoice": invoice.get("number") or invoice["id"],
                "billingReason": invoice.get("billing_reason"),
                "trigger": _trigger(event),
            },
        )
    log.info(
        "stripe.invoice_paid",
        tenant_id=tenant_id,
        invoice_id=invoice["id"],
        amount_paid=invoice.get("amount_paid"),
    )
    return tenant_id


def _handle_invoice_payment_failed(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    invoice = event["data"]["object"]
    customer_id = invoice.get("customer")
    if not customer_id:
        return None
    tenant_id = _find_tenant_by_customer(conn, customer_id)
    if not tenant_id:
        return None

    # Only logged: an invoice says nothing about the state of a subscription,
    # and Stripe sends customer.subscription.updated with the new status.
    _log_event(
        conn,
        tenant_id,
        "billing.payment_failed",
        {
            "amountCents": invoice.get("amount_due"),
            "currency": invoice.get("currency"),
            "invoice": invoice.get("number") or invoice["id"],
            "billingReason": invoice.get("billing_reason"),
            "attempt": invoice.get("attempt_count"),
            "trigger": _trigger(event),
        },
    )
    log.warning(
        "stripe.invoice_payment_failed",
        tenant_id=tenant_id,
        invoice_id=invoice["id"],
        amount_due=invoice.get("amount_due"),
    )
    # TODO E-Mail an Owner via mail-service (Sprint 2 Phase 2)
    return tenant_id


def _handle_checkout_completed(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    session = event["data"]["object"]
    customer_id = session.get("customer")
    tenant_id = (session.get("metadata") or {}).get("lumio_tenant_id")

    if not customer_id or not tenant_id:
        log.warning(
            "stripe.checkout.missing_metadata",
            customer_id=customer_id,
            tenant_id=tenant_id,
        )
        return None

    conn.execute(
        'UPDATE tenants SET "stripeCustomerId" = %s '
        'WHERE id = %s AND "stripeCustomerId" IS NULL',
        (customer_id, tenant_id),
    )
    log.info(
        "stripe.checkout_completed",
        tenant_id=tenant_id,
        customer_id=customer_id,
        session_id=session["id"],
    )
    return tenant_id


# =============================================================================
# Print-Shop-Handler
# =============================================================================
def _load_print_order(
    conn: psycopg.Connection, event: dict[str, Any]
) -> dict[str, Any] | None:
    """The order a PaymentIntent event belongs to, locked, or None when the
    event is not about a Lumio order. The metadata only says which order to
    look at; the connected account and the stored PaymentIntent decide
    whether the event may change it."""
    intent = event["data"]["object"]
    order_id = (intent.get("metadata") or {}).get("lumio_order_id")
    if not order_id:
        # The studio's own payments outside Lumio.
        log.info("stripe.print_payment.not_a_lumio_order", intent_id=intent.get("id"))
        return None
    order = conn.execute(
        'SELECT o.id, o.status, o."tenantId", o."stripePaymentIntentId", '
        '       o."stripeChargeId", o."totalCents", o.currency, '
        '       c."stripeConnectedAccountId" '
        'FROM print_orders o '
        'LEFT JOIN tenant_stripe_connect c ON c."tenantId" = o."tenantId" '
        'WHERE o.id = %s FOR UPDATE OF o',
        (order_id,),
    ).fetchone()
    if not order:
        log.warning("stripe.print_payment.order_not_found", order_id=order_id)
        return None
    if event["account"] != order["stripeConnectedAccountId"]:
        raise ValueError(f"account does not match order {order_id}")
    if intent["id"] != order["stripePaymentIntentId"]:
        raise ValueError(f"PaymentIntent does not match order {order_id}")
    return order


def _add_print_order_event(
    conn: psycopg.Connection, order_id: Any, event_type: str, data: dict[str, Any]
) -> None:
    conn.execute(
        'INSERT INTO print_order_events ("printOrderId", "eventType", actor, data) '
        "VALUES (%s, %s, 'system', %s::jsonb)",
        (order_id, event_type, json.dumps(data)),
    )


def _handle_print_payment_succeeded(
    conn: psycopg.Connection,
    event: dict[str, Any],
    after_commit: list[Callable[[], Any]],
) -> str | None:
    """payment_intent.succeeded for a print order.

    A waiting order becomes 'paid'. An order that is no longer waiting keeps
    its status, but the charge is stored and a 'late_payment' event makes the
    money visible, so the studio can refund it. The API has the same rules in
    services/print/payment-reconcile.ts for events that never arrive.

    Mails: the worker has no mail templates. The API's print mail sweeper
    looks for both kinds of orders every 30 seconds.
    """
    order = _load_print_order(conn, event)
    if not order:
        return None
    intent = event["data"]["object"]
    order_id = str(order["id"])
    tenant_id = str(order["tenantId"])
    if (
        intent.get("amount_received") != order["totalCents"]
        or str(intent.get("currency")).upper() != order["currency"].upper()
    ):
        raise ValueError(f"amount or currency does not match order {order_id}")
    charge_id = intent["latest_charge"]
    if order["stripeChargeId"] == charge_id:
        log.info("stripe.print_payment.already_recorded", order_id=order_id)
        return tenant_id

    now = datetime.now(UTC)
    data = {
        "stripePaymentIntentId": intent["id"],
        "chargeId": charge_id,
        "trigger": "webhook",
    }
    if order["status"] == "pending_payment":
        conn.execute(
            "UPDATE print_orders SET status = 'paid', "
            '"paidAt" = %s, "stripeChargeId" = %s, "updatedAt" = %s '
            'WHERE id = %s',
            (now, charge_id, now, order_id),
        )
        _add_print_order_event(conn, order_id, "mark_paid", data)
        # Cropped print files, as transitionOrder() does for a manual mark_paid.
        after_commit.append(
            lambda: app.send_task(
                "tasks.render_print_item.render_order", args=[order_id]
            )
        )
        log.info("stripe.print_payment_succeeded", order_id=order_id, tenant_id=tenant_id)
    else:
        conn.execute(
            'UPDATE print_orders SET "stripeChargeId" = %s, "refundMethod" = NULL, '
            '"paidAt" = COALESCE("paidAt", %s), "updatedAt" = %s '
            'WHERE id = %s',
            (charge_id, now, now, order_id),
        )
        _add_print_order_event(
            conn, order_id, "late_payment", {**data, "orderStatus": order["status"]}
        )
        log.warning(
            "stripe.print_payment.late",
            order_id=order_id,
            tenant_id=tenant_id,
            status=order["status"],
        )
    return tenant_id


def _handle_print_payment_failed(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    """payment_intent.payment_failed: one attempt was declined. The intent
    stays payable and the customer can try again on the same form, so the
    order keeps waiting; given-up orders expire in the API's sweeper."""
    order = _load_print_order(conn, event)
    if not order:
        return None
    if order["status"] == "pending_payment":
        intent = event["data"]["object"]
        error = intent.get("last_payment_error") or {}
        _add_print_order_event(
            conn,
            order["id"],
            "payment_failed",
            {"reason": error.get("decline_code") or error.get("code")},
        )
        log.info("stripe.print_payment_failed", order_id=str(order["id"]))
    return str(order["tenantId"])


def _handle_stripe_account_updated(
    conn: psycopg.Connection, event: dict[str, Any]
) -> str | None:
    """account.updated fuer einen Connected-Account. Synct
    charges_enabled, payouts_enabled, details_submitted in
    tenant_stripe_connect.
    """
    account = event["data"]["object"]
    account_id = account.get("id")
    if not account_id:
        return None
    if event["account"] != account_id:
        raise ValueError("account does not match the account in the event")

    # Lookup Tenant
    row = conn.execute(
        'SELECT "tenantId", "detailsSubmitted" FROM tenant_stripe_connect '
        'WHERE "stripeConnectedAccountId" = %s',
        (account_id,),
    ).fetchone()
    if not row:
        log.info(
            "stripe.account_updated.unknown_account",
            account_id=account_id,
        )
        return None

    tenant_id = str(row["tenantId"])
    details_submitted = bool(account.get("details_submitted"))
    charges_enabled = bool(account.get("charges_enabled"))
    payouts_enabled = bool(account.get("payouts_enabled"))
    just_onboarded = (not row["detailsSubmitted"]) and details_submitted

    now = datetime.now(UTC)
    conn.execute(
        'UPDATE tenant_stripe_connect '
        'SET "detailsSubmitted" = %s, "chargesEnabled" = %s, '
        '    "payoutsEnabled" = %s, "lastWebhookSyncAt" = %s, '
        '    "onboardedAt" = COALESCE("onboardedAt", %s), '
        '    "updatedAt" = %s '
        'WHERE "stripeConnectedAccountId" = %s',
        (
            details_submitted,
            charges_enabled,
            payouts_enabled,
            now,
            now if just_onboarded else None,
            now,
            account_id,
        ),
    )
    log.info(
        "stripe.account_updated.synced",
        tenant_id=tenant_id,
        account_id=account_id,
        details_submitted=details_submitted,
        charges_enabled=charges_enabled,
        payouts_enabled=payouts_enabled,
    )
    return tenant_id


# =============================================================================
# Main Task
# =============================================================================
def _dispatch_event(
    conn: psycopg.Connection,
    event_type: str,
    event: dict[str, Any],
    after_commit: list[Callable[[], Any]],
) -> str | None:
    """Runs the handler for an event and returns the tenant it belongs to.

    event["account"] is set by Stripe on every event of a connected account.
    Studios control the objects (and their metadata) on their own account, so
    those events only reach the print shop handlers, and the subscription
    handlers only see events of the platform itself."""
    if event.get("account"):
        if event_type == "payment_intent.succeeded":
            return _handle_print_payment_succeeded(conn, event, after_commit)
        if event_type == "payment_intent.payment_failed":
            return _handle_print_payment_failed(conn, event)
        if event_type == "account.updated":
            return _handle_stripe_account_updated(conn, event)
    else:
        if event_type.startswith("customer.subscription."):
            return _handle_subscription_event(conn, event)
        if event_type == "invoice.paid":
            return _handle_invoice_paid(conn, event)
        if event_type == "invoice.payment_failed":
            return _handle_invoice_payment_failed(conn, event)
        if event_type == "checkout.session.completed":
            return _handle_checkout_completed(conn, event)
    # Ignorable: payment_method.attached etc. Trotzdem auf processed
    # setzen damit der Row nicht hängt.
    log.info(
        "stripe.webhook.ignored_event_type",
        event_id=event.get("id"),
        type=event_type,
        connected_account=bool(event.get("account")),
    )
    return None


def _is_superseded(
    conn: psycopg.Connection, event_type: str, event: dict[str, Any]
) -> bool:
    """Whether a newer event about the same connected account has been applied
    already.

    Checked for retries only: they run minutes to hours late, and an old
    account state must not overwrite a newer one. Subscription events compare
    their time with the stored state (_ignore_reason). Payments are facts,
    not states, and are never skipped."""
    if event_type != "account.updated":
        return False
    row = conn.execute(
        """
        SELECT EXISTS (
          SELECT 1 FROM stripe_webhook_events
          WHERE status = 'processed'
            AND "createdAt" > NOW() - make_interval(days => %s)
            AND type = 'account.updated'
            AND payload->>'account' = %s
            AND (payload->>'created')::bigint > %s
        ) AS superseded
        """,
        (MAX_EVENT_AGE_DAYS + 1, event.get("account"), event["created"]),
    ).fetchone()
    return bool(row["superseded"])


@app.task(name="tasks.billing.process_stripe_event")
def process_stripe_event(event_id: str) -> dict:
    """Verarbeitet einen Stripe-Webhook-Event. event_id ist die Stripe-
    Event-ID. Wir lookups die zugehörige Row in stripe_webhook_events,
    schalten je nach event.type um, und setzen den Status am Ende auf
    'processed' oder 'failed'."""
    log.info("stripe.webhook.processing", event_id=event_id)
    after_commit: list[Callable[[], Any]] = []

    with get_conn() as conn:
        # Locked, so a retry never runs beside the original job.
        row = conn.execute(
            'SELECT id, type, payload, status, attempts '
            'FROM stripe_webhook_events '
            'WHERE "stripeEventId" = %s FOR UPDATE',
            (event_id,),
        ).fetchone()

        if not row:
            log.error("stripe.webhook.event_not_found", event_id=event_id)
            return {"status": "missing", "event_id": event_id}

        if row["status"] != "received":
            log.info(
                "stripe.webhook.already_processed",
                event_id=event_id,
                status=row["status"],
            )
            return {"status": "skipped", "event_id": event_id}

        payload = row["payload"]
        if isinstance(payload, str):
            payload = json.loads(payload)

        event_type = row["type"]
        tenant_id: str | None = None
        try:
            # Savepoint: an error, also one from the database, undoes only
            # the handler's work, and the outcome can still be stored.
            with conn.transaction():
                if row["attempts"] > 0 and _is_superseded(conn, event_type, payload):
                    log.info(
                        "stripe.webhook.superseded", event_id=event_id, type=event_type
                    )
                else:
                    tenant_id = _dispatch_event(conn, event_type, payload, after_commit)
        except Exception as e:
            err_msg = f"{type(e).__name__}: {e}"
            log.error(
                "stripe.webhook.processing_failed",
                event_id=event_id,
                type=event_type,
                attempts=row["attempts"],
                error=err_msg,
            )
            conn.execute(
                'UPDATE stripe_webhook_events '
                'SET status = %s, "errorMessage" = %s, "processedAt" = NOW() '
                'WHERE id = %s',
                ("failed", err_msg[:1000], row["id"]),
            )
            return {
                "status": "failed",
                "event_id": event_id,
                "type": event_type,
                "error": err_msg,
            }

        conn.execute(
            'UPDATE stripe_webhook_events '
            'SET status = %s, "tenantId" = %s, "errorMessage" = NULL, '
            '"processedAt" = NOW() '
            'WHERE id = %s',
            ("processed", tenant_id, row["id"]),
        )

    for action in after_commit:
        try:
            action()
        except Exception:
            log.exception("stripe.webhook.after_commit_failed", event_id=event_id)
    return {
        "status": "processed",
        "event_id": event_id,
        "type": event_type,
        "tenant_id": tenant_id,
    }


@app.task(name="tasks.billing.retry_stripe_events")
def retry_stripe_events() -> dict[str, int]:
    """Sends events again that failed, or that stayed 'received' because the
    job got lost. Triggered by the consumer once a minute; bounded by
    MAX_EVENT_RETRIES and MAX_EVENT_AGE_DAYS, with growing pauses."""
    with get_conn() as conn:
        rows = conn.execute(
            """
            UPDATE stripe_webhook_events
            SET status = 'received', attempts = attempts + 1, "lastAttemptAt" = NOW()
            WHERE id IN (
              SELECT id FROM stripe_webhook_events
              WHERE status IN ('received', 'failed')
                AND "createdAt" > NOW() - make_interval(days => %s)
                AND attempts < %s
                AND COALESCE("lastAttemptAt", "createdAt")
                    < NOW() - (attempts + 1) * (attempts + 1) * INTERVAL '5 minutes'
              ORDER BY "createdAt"
              LIMIT 100
              FOR UPDATE SKIP LOCKED
            )
            RETURNING "stripeEventId"
            """,
            (MAX_EVENT_AGE_DAYS, MAX_EVENT_RETRIES),
        ).fetchall()
    for row in rows:
        app.send_task(
            "tasks.billing.process_stripe_event", args=[row["stripeEventId"]]
        )
    if rows:
        log.info("stripe.webhook.retry_queued", count=len(rows))
    return {"queued": len(rows)}


# =============================================================================
# Periodische Stubs (Sprint 2 Phase 2)
# =============================================================================
@app.task(name="tasks.billing.update_tenant_usage")
def update_tenant_usage(tenant_id: str | None = None) -> dict:
    """Aggregiert Speicher-Bytes pro Tenant in billing_subscriptions."""
    log.info("billing.update_tenant_usage", tenant_id=tenant_id)
    return {"status": "stub", "tenant_id": tenant_id}


@app.task(name="tasks.billing.enforce_limits")
def enforce_limits() -> dict:
    """Trial-Lifecycle-Job + Storage-Limit-Enforcement.

    Wird stündlich von Celery Beat aufgerufen.

    Logik:
      0. Studios whose stored subscription is unpaid, or past_due for too
         long, but that pay for another one -> that one takes over

      1. Tenants mit billing_subscriptions.status='trialing' AND
         trialEndsAt < NOW() AND NO stripeSubscriptionId
         -> readOnlySince=NOW() (hart, kein Grace)
         (Wenn stripeSubscriptionId gesetzt ist, hat der User die
          Karte hinterlegt — Stripe macht den Lifecycle dann selbst,
          past_due-Webhook kommt eh.)

      1c. Subscriptions that Stripe has left past_due for more than
         PAST_DUE_LIMIT_DAYS -> readOnlySince=NOW()

      2. Tenants mit readOnlySince < NOW() - 30 days
         -> Galerien archivieren (status='archived', billingArchivedAt)
         (Customer-URLs zeigen dann 'Galerie nicht verfügbar')

      3. Tenants mit readOnlySince < NOW() - 30 days
         -> tenant.status='suspended', billingSuspendedAt
         (Customer-Subdomain antwortet 404, no studio login
         except for the owner, who only reaches the billing page.)
         90 days later the API deletes it (services/suspension-purge.ts).

      4. Studios that pay but still carry restrictions from before
         -> _reactivate

      Steps 2 and 3 skip studios waiting for their deletion: their galleries
      are offline anyway, and the owner may still take the studio back.

    Idempotent. Wird häufig laufen aber tut nur etwas wenn Schwellen
    überschritten sind.
    """
    counts = {"to_readonly": 0, "to_archived": 0, "to_suspended": 0, "reactivated": 0}

    with get_conn() as conn:
        # 0) Never lock a studio that pays for another subscription.
        paying = _switch_to_paid_subscriptions(conn)

        # 1) Trial abgelaufen ohne Subscription → read-only
        result = conn.execute(
            '''
            UPDATE billing_subscriptions
            SET "readOnlySince" = NOW(), "updatedAt" = NOW()
            WHERE status = %s
              AND "trialEndsAt" IS NOT NULL
              AND "trialEndsAt" < NOW()
              AND "stripeSubscriptionId" IS NULL
              AND "readOnlySince" IS NULL
            RETURNING "tenantId"
            ''',
            ("trialing",),
        ).fetchall()
        counts["to_readonly"] = len(result)
        for row in result:
            log.warning(
                "billing.trial_expired_readonly",
                tenant_id=str(row["tenantId"]),
            )
            _log_event(conn, row["tenantId"], "billing.read_only", {"reason": "trial_expired"})

        # 1b) Stripe-Abo beendet (gekündigt/unbezahlt/pausiert) und Periode vorbei
        #     → read-only. Deckt die Fälle ab, die NICHT über den kartenlosen
        #     Trial laufen: gekündigte Trials MIT Karte, abgewanderte Zahler,
        #     ausgelaufene Zahlungsversuche. Bisher setzte KEIN Webhook-Handler
        #     readOnlySince (deleted/past_due schrieben nur den status),
        #     sodass diese Accounts nie gesperrt/archiviert/suspendiert wurden.
        #     Idempotent + selbstheilend — holt bestehende canceled-Accounts
        #     beim nächsten Lauf nach. comped-Accounts (Gratis-Partner) bleiben
        #     unberührt; wer cancelAtPeriodEnd hat, behält Zugriff bis zum
        #     Periodenende (currentPeriodEnd-Guard).
        result = conn.execute(
            '''
            UPDATE billing_subscriptions
            SET "readOnlySince" = NOW(), "updatedAt" = NOW()
            WHERE status = ANY(%s)
              AND comped = FALSE
              AND ("currentPeriodEnd" IS NULL OR "currentPeriodEnd" < NOW())
              AND "readOnlySince" IS NULL
              AND NOT "tenantId" = ANY(%s)
            RETURNING "tenantId"
            ''',
            ([*ENDED_STATUSES, *UNPAID_STATUSES], paying),
        ).fetchall()
        counts["to_readonly"] += len(result)
        for row in result:
            log.warning(
                "billing.subscription_ended_readonly",
                tenant_id=str(row["tenantId"]),
            )
            _log_event(
                conn, row["tenantId"], "billing.read_only", {"reason": "subscription_ended"}
            )

        # 1c) Past due for too long. pastDueSince is set and cleared with the
        # status; where it is not (an older worker, or the API, changed the
        # status), the time starts now.
        conn.execute(
            '''
            UPDATE billing_subscriptions
            SET "pastDueSince" = CASE WHEN status = 'past_due' THEN NOW() END
            WHERE (status = 'past_due') = ("pastDueSince" IS NULL)
            '''
        )
        result = conn.execute(
            '''
            UPDATE billing_subscriptions
            SET "readOnlySince" = NOW(), "updatedAt" = NOW()
            WHERE status = 'past_due'
              AND comped = FALSE
              AND "pastDueSince" < NOW() - make_interval(days => %s)
              AND "readOnlySince" IS NULL
              AND NOT "tenantId" = ANY(%s)
            RETURNING "tenantId"
            ''',
            (PAST_DUE_LIMIT_DAYS, paying),
        ).fetchall()
        counts["to_readonly"] += len(result)
        for row in result:
            log.warning("billing.past_due_readonly", tenant_id=str(row["tenantId"]))
            _log_event(conn, row["tenantId"], "billing.read_only", {"reason": "past_due"})

        # 2) + 3) Read-only > 30 days. The subscription rows are locked first,
        # so a payment being recorded right now is waited for and wins.
        due = [
            row["tenantId"]
            for row in conn.execute(
                '''
                SELECT bs."tenantId"
                FROM billing_subscriptions bs
                JOIN tenants t ON t.id = bs."tenantId"
                WHERE bs."readOnlySince" < NOW() - INTERVAL '30 days'
                  AND t.status <> 'pending_deletion'
                  AND NOT bs."tenantId" = ANY(%s)
                FOR UPDATE OF bs
                ''',
                (paying,),
            ).fetchall()
        ]

        # Wir lockern das auf: nur ACTIVE Galerien (nicht schon archived/draft)
        result = conn.execute(
            '''
            UPDATE galleries
            SET status = 'archived', "billingArchivedAt" = NOW(), "updatedAt" = NOW()
            WHERE "tenantId" = ANY(%s) AND status = 'live'
            RETURNING id
            ''',
            (due,),
        ).fetchall()
        counts["to_archived"] = len(result)

        result = conn.execute(
            '''
            UPDATE tenants
            SET status = 'suspended', "billingSuspendedAt" = NOW(),
                "billingPurgeAt" = NULL, "billingPurgeNoticeMailedAt" = NULL,
                "billingPurgeFinalMailedAt" = NULL, "billingPurgeMailedTo" = DEFAULT,
                "updatedAt" = NOW()
            WHERE id = ANY(%s) AND status = 'active'
            RETURNING id
            ''',
            (due,),
        ).fetchall()
        counts["to_suspended"] = len(result)
        for row in result:
            log.warning(
                "billing.tenant_suspended_inactive",
                tenant_id=str(row["id"]),
            )
            _log_event(conn, row["id"], "billing.suspended", {"reason": "read_only_30_days"})

        # 4) Paying, but still restricted: reactivated before all of this was
        # undone together, or a step of it failed.
        restricted = conn.execute(
            '''
            SELECT bs."tenantId"
            FROM billing_subscriptions bs
            JOIN tenants t ON t.id = bs."tenantId"
            WHERE bs."readOnlySince" IS NULL
              AND bs.status IN ('active', 'trialing')
              AND (bs."archivedSince" IS NOT NULL
                   OR (t.status = 'suspended' AND t."billingSuspendedAt" IS NOT NULL))
            '''
        ).fetchall()
        for row in restricted:
            tenant_id = str(row["tenantId"])
            try:
                with conn.transaction():
                    _reactivate(conn, tenant_id)
                counts["reactivated"] += 1
            except Exception:
                log.exception("billing.reactivation_failed", tenant_id=tenant_id)

    log.info("billing.enforce_limits", **counts)
    return {"status": "ok", **counts}


@app.task(name="tasks.billing.reset_monthly_bandwidth")
def reset_monthly_bandwidth() -> dict:
    log.info("billing.reset_monthly_bandwidth")
    return {"status": "stub"}
