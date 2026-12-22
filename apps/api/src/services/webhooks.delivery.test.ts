import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The test ping answers with a generic code. What the connection attempt ran
 * into (refused, timeout, TLS) stays in the log.
 */

const requestPublicHttps = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({ prisma: {} }));
vi.mock("./queue.js", () => ({ enqueue: vi.fn(), Queues: {} }));
vi.mock("../lib/ssrf-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ssrf-guard.js")>()),
  requestPublicHttps,
}));

import { BlockedTargetError } from "../lib/ssrf-guard.js";
import { publicDeliveryError, sendTestDelivery } from "./webhooks.js";

const send = () =>
  sendTestDelivery({ url: "https://hooks.example.com/x", secret: "k", webhookId: "w1" });

describe("sendTestDelivery", () => {
  beforeEach(() => {
    requestPublicHttps.mockReset();
  });

  it("reports success with the status", async () => {
    requestPublicHttps.mockResolvedValue(204);
    expect(await send()).toEqual({ ok: true, httpStatus: 204 });
    const [url, options] = requestPublicHttps.mock.calls[0];
    expect(url).toBe("https://hooks.example.com/x");
    expect(options.method).toBe("POST");
    expect(options.headers["X-Lumio-Signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(JSON.parse(options.body).event).toBe("test.ping");
  });

  it.each([
    [500, "webhook_http_error"],
    [404, "webhook_http_error"],
    [302, "webhook_redirect"],
  ])("maps HTTP %i to %s", async (status, code) => {
    requestPublicHttps.mockResolvedValue(status);
    expect(await send()).toEqual({ ok: false, httpStatus: status, errorMessage: code });
  });

  it("names a blocked target without the reason", async () => {
    requestPublicHttps.mockRejectedValue(new BlockedTargetError());
    expect(await send()).toEqual({ ok: false, errorMessage: "webhook_url_not_allowed" });
  });

  it.each([
    "connect ECONNREFUSED 203.0.113.7:443",
    "self-signed certificate",
    "The operation was aborted due to timeout",
  ])("answers the same for %s", async (message) => {
    requestPublicHttps.mockRejectedValue(new Error(message));
    expect(await send()).toEqual({ ok: false, errorMessage: "webhook_unreachable" });
  });
});

describe("publicDeliveryError", () => {
  it("passes known codes on", () => {
    expect(publicDeliveryError("webhook_redirect", 302)).toBe("webhook_redirect");
    expect(publicDeliveryError(null, 200)).toBeNull();
  });

  // Rows from older versions, and from worker nodes that still run one.
  it("replaces texts of older workers", () => {
    expect(
      publicDeliveryError("URLError: [Errno 111] Connection refused", null)
    ).toBe("webhook_unreachable");
    expect(publicDeliveryError("HTTP 500: Internal Server Error", 500)).toBe(
      "webhook_http_error"
    );
    expect(publicDeliveryError("webhook deactivated", null)).toBe("webhook_inactive");
    expect(publicDeliveryError("redirect not allowed (HTTP 302)", 302)).toBe(
      "webhook_redirect"
    );
    expect(
      publicDeliveryError("blocked: target host resolves to a blocked ip", 400)
    ).toBe("webhook_url_not_allowed");
  });
});
