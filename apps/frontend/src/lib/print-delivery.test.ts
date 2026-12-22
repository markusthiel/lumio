import { describe, expect, it } from "vitest";

import { deliveryCountry, servesCountry } from "./print-delivery";

const form = () => ({
  shipToResidence: true,
  address: { countryCode: "DE" },
  shippingAddress: { countryCode: "US" },
});

describe("deliveryCountry", () => {
  it("is the home address until another delivery address is chosen", () => {
    expect(deliveryCountry(form())).toBe("DE");
    expect(deliveryCountry({ ...form(), shipToResidence: false })).toBe("US");
  });

  it("is unknown while the code is being typed", () => {
    expect(deliveryCountry({ ...form(), address: { countryCode: "D" } })).toBeNull();
  });
});

describe("servesCountry", () => {
  const method = { isPickup: false, countries: ["DE", "AT"] };

  it("follows the method's list; an empty list means all countries", () => {
    expect(servesCountry(method, "AT")).toBe(true);
    expect(servesCountry(method, "US")).toBe(false);
    expect(servesCountry({ ...method, countries: [] }, "US")).toBe(true);
  });

  it("does not object to pickup or an unknown country", () => {
    expect(servesCountry({ ...method, isPickup: true }, "US")).toBe(true);
    expect(servesCountry(method, null)).toBe(true);
  });
});
