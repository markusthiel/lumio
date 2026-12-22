// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnlockForm } from "@/components/gallery/UnlockForm";
import { CustomerPortal } from "@/components/customer/CustomerPortal";
import { PublicPageView } from "@/components/landing/PublicPageView";
import { api, ApiError, type PublicGalleryMeta, type PublicLandingPage } from "@/lib/api";

/**
 * Pages with a studio branding also load the studio's custom CSS. CSS can
 * match on attributes, and React copies the value of a controlled input into
 * its `value` attribute. Secrets typed on these pages (passwords, the
 * customer's e-mail address) must therefore only live in the DOM property.
 */

const LOCKED_PAGE = {
  page: { slug: "page", title: "Page", locked: true, header: null, branding: null },
  galleries: [],
} as unknown as PublicLandingPage;

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The shell around portal and page loads the legal links.
  vi.spyOn(api, "getAppMeta").mockRejectedValue(new Error("not needed"));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(el: ReactElement) {
  await act(async () => root.render(el));
}

/** Types like a user: sets the property past React's tracker, then fires input. */
async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit() {
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

function field(selector: string): HTMLInputElement {
  const input = host.querySelector<HTMLInputElement>(selector);
  expect(input).not.toBeNull();
  return input!;
}

describe("secret inputs on branded pages", () => {
  it("gallery password", async () => {
    const unlock = vi
      .spyOn(api, "unlockGallery")
      .mockRejectedValue(new ApiError("invalid_password", 401, "invalid_password"));
    await render(
      createElement(UnlockForm, {
        slug: "wedding",
        meta: { title: "Wedding", requiresPassword: true } as PublicGalleryMeta,
        onUnlocked: () => {},
      })
    );
    const input = field("input[type=password]");
    await type(input, "s3cret");
    expect(input.getAttribute("value")).toBeNull();
    expect(host.innerHTML).not.toContain("s3cret");

    await submit();
    expect(unlock).toHaveBeenCalledWith("wedding", { password: "s3cret", token: undefined });
    // Still there after a refused attempt, and still not in the markup.
    expect(field("input[type=password]").value).toBe("s3cret");
    expect(host.innerHTML).not.toContain("s3cret");
  });

  it("page password", async () => {
    const unlock = vi
      .spyOn(api, "unlockPage")
      .mockRejectedValue(new ApiError("invalid_password", 401, "invalid_password"));
    await render(createElement(PublicPageView, { slug: "page", initial: LOCKED_PAGE }));
    const input = field("input[type=password]");
    await type(input, "s3cret");
    expect(input.getAttribute("value")).toBeNull();
    expect(host.innerHTML).not.toContain("s3cret");

    await submit();
    expect(unlock).toHaveBeenCalledWith("page", "s3cret");
    expect(host.innerHTML).not.toContain("s3cret");
  });

  it("customer e-mail address", async () => {
    vi.spyOn(api, "customerPortalMe").mockRejectedValue(new ApiError("unauthorized", 401));
    vi.spyOn(api, "customerPortalInfo").mockResolvedValue({
      studioName: "Studio",
      branding: null,
      faviconUrl: null,
    } as Awaited<ReturnType<typeof api.customerPortalInfo>>);
    const login = vi.spyOn(api, "customerPortalLogin").mockRejectedValue(new Error("offline"));
    await render(createElement(CustomerPortal));
    const input = field("input[type=email]");
    await type(input, "anna@example.com");
    expect(input.getAttribute("value")).toBeNull();
    expect(host.innerHTML).not.toContain("anna@");

    await submit();
    expect(login).toHaveBeenCalledWith("anna@example.com");
    expect(host.innerHTML).not.toContain("anna@");
  });
});
