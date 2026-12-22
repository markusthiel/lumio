import Fastify from "fastify";
import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The webhook receives two Stripe endpoints with a signing secret each: the
 * platform's own events and those of the studios' connected accounts. It
 * must work without BILLING_ENABLED, because print payments exist on
 * self-hosted installations too.
 */
const config = vi.hoisted(() => ({
  BILLING_ENABLED: false,
  STRIPE_SECRET_KEY: "placeholder" as string | undefined,
  STRIPE_WEBHOOK_SECRET: "whsec_platform" as string | undefined,
  STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_connect" as string | undefined,
}));
const create = vi.hoisted(() => vi.fn());
const enqueue = vi.hoisted(() => vi.fn());
vi.mock("../config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../config.js")>();
  return { config: Object.assign(config, { ...real.config, ...config }) };
});
vi.mock("../db.js", () => ({ prisma: { stripeWebhookEvent: { create } } }));
vi.mock("../services/queue.js", () => ({
  enqueue,
  Queues: { STRIPE_WEBHOOK: "stripe" },
}));

import { registerStripeWebhookRoute } from "./billing.js";

const body = JSON.stringify({
  id: "evt_1",
  object: "event",
  type: "payment_intent.succeeded",
  account: "acct_1",
});

async function post(secret: string) {
  const app = Fastify();
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, raw, done) => {
    (req as { rawBody?: unknown }).rawBody = raw;
    done(null, JSON.parse(raw.toString()));
  });
  await registerStripeWebhookRoute(app);
  return app.inject({
    method: "POST",
    url: "/billing/webhook",
    headers: {
      "content-type": "application/json",
      "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload: body, secret }),
    },
    payload: body,
  });
}

beforeEach(() => {
  create.mockReset();
  enqueue.mockReset();
  config.STRIPE_SECRET_KEY = "placeholder";
  config.STRIPE_WEBHOOK_SECRET = "whsec_platform";
  config.STRIPE_CONNECT_WEBHOOK_SECRET = "whsec_connect";
});

describe("POST /billing/webhook", () => {
  it.each(["whsec_platform", "whsec_connect"])(
    "accepts an event signed with %s, with billing disabled",
    async (secret) => {
      const res = await post(secret);
      expect(res.statusCode).toBe(200);
      expect(create).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
    }
  );

  it("refuses any other signature", async () => {
    expect((await post("whsec_other")).statusCode).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it("works with the Connect secret alone, and never accepts an empty one", async () => {
    config.STRIPE_WEBHOOK_SECRET = "";
    expect((await post("whsec_connect")).statusCode).toBe(200);
    expect((await post("whsec_platform")).statusCode).toBe(400);
  });

  it("is unavailable without any secret", async () => {
    config.STRIPE_WEBHOOK_SECRET = undefined;
    config.STRIPE_CONNECT_WEBHOOK_SECRET = undefined;
    expect((await post("whsec_platform")).statusCode).toBe(503);
  });

  it("does not exist without a Stripe key", async () => {
    config.STRIPE_SECRET_KEY = undefined;
    expect((await post("whsec_platform")).statusCode).toBe(404);
  });
});
