import { describe, expect, it } from "vitest";
import { compareStrings, toBcp47 } from "./format";

const sortIn = (locale: Parameters<typeof compareStrings>[0], items: string[]) =>
  [...items].sort((a, b) => compareStrings(locale, a, b));

describe("compareStrings", () => {
  const titles = ["Äiti", "Zebra", "Anna"];

  it("sorts Ä with A in German", () => {
    expect(sortIn("de", titles)).toEqual(["Äiti", "Anna", "Zebra"]);
  });

  it("sorts Ä after Z in Finnish (#106)", () => {
    expect(sortIn("fi", titles)).toEqual(["Anna", "Zebra", "Äiti"]);
  });

  it("compares numbers inside strings numerically", () => {
    expect(sortIn("en", ["Shooting 10", "Shooting 2"])).toEqual([
      "Shooting 2",
      "Shooting 10",
    ]);
  });

  it("ignores case and accents by default", () => {
    expect(compareStrings("en", "anna", "Anna")).toBe(0);
  });

  it("lets options override the defaults", () => {
    expect(compareStrings("en", "a", "A", { sensitivity: "case" })).not.toBe(0);
  });
});

describe("toBcp47", () => {
  it("maps app locales to BCP 47 tags", () => {
    expect(toBcp47("de")).toBe("de-DE");
  });
});
