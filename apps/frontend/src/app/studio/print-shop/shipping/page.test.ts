// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import ShippingMethodsPage from "./page";
import { api } from "@/lib/api";
import { DialogProvider } from "@/components/ui/dialogs";

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api, "listShippingMethods").mockResolvedValue({ methods: [] });
  vi.spyOn(api, "listTenantPrintProviders").mockResolvedValue({
    providers: [{ providerKey: "manual_self_print", displayName: "Self", enabled: true }],
  } as unknown as Awaited<ReturnType<typeof api.listTenantPrintProviders>>);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("does not limit a new shipping method to any country unless the studio does", async () => {
  const create = vi
    .spyOn(api, "createShippingMethod")
    .mockResolvedValue({} as Awaited<ReturnType<typeof api.createShippingMethod>>);
  await act(async () =>
    root.render(createElement(DialogProvider, null, createElement(ShippingMethodsPage)))
  );
  await act(async () => host.querySelector("button")!.click());
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ countries: [] }));
});
