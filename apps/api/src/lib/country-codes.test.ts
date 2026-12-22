import { describe, expect, it } from "vitest";

import { unknownCountries } from "./country-codes.js";

describe("unknownCountries", () => {
  it("knows the ISO codes", () => {
    expect(unknownCountries(["DE", "AT", "CH", "GB", "US", "IT", "FI", "FR", "GR"])).toEqual([]);
  });
  // "EU" and "UK" look like codes, but no address has them.
  it("reports what no delivery address can have", () => {
    expect(unknownCountries(["DE", "EU", "UK", "GERMANY", "XX", ""])).toEqual([
      "EU", "UK", "GERMANY", "XX", "",
    ]);
  });
});
