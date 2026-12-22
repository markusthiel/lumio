import { describe, expect, it } from "vitest";
import { dictionaries, type Locale } from "./dict";

/**
 * The API answers 403 with these codes when a member moves a folder that
 * holds galleries they cannot access, or deletes a folder that is assigned
 * to a customer. useErrorText() maps the code to apiError.*, so every
 * language needs a text; otherwise the English API message shows.
 */
describe.each(["folderMoveForbidden", "folderAssignedToCustomer"])("apiError.%s", (key) => {
  it.each(Object.keys(dictionaries) as Locale[])("has a text in %s", (locale) => {
    const apiError = dictionaries[locale].apiError as Record<string, string>;
    expect(typeof apiError[key]).toBe("string");
    expect(apiError[key].length).toBeGreaterThan(10);
  });
});
