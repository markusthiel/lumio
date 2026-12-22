import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config.mjs";

// The app does not use next/image, so the public /_next/image endpoint has no
// purpose. It must stay off, and no remote host may be allowed as a source.
describe("next.config images", () => {
  it("keeps the image optimizer disabled", () => {
    expect(nextConfig.images?.unoptimized).toBe(true);
  });

  it("allows no remote image hosts", () => {
    expect(nextConfig.images?.remotePatterns ?? []).toEqual([]);
    expect(nextConfig.images?.domains ?? []).toEqual([]);
  });
});
