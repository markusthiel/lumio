import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { AUDIT_ROUTES, NOT_AUDITED, VISITOR_ACTIONS } from "./audit-routes.js";

/** All routes that change something, and whether the handler logs itself. */
function changingRoutes(): Map<string, boolean> {
  const dir = new URL("../routes/", import.meta.url);
  const routes = new Map<string, boolean>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const src = readFileSync(new URL(file, dir), "utf8");
    const starts = [...src.matchAll(/\bapp\.(get|post|put|patch|delete)(?=[<(])/g)];
    starts.forEach((m, i) => {
      if (m[1] === "get") return;
      const body = src.slice(m.index, starts[i + 1]?.index);
      const path = body.match(/\(\s*"(\/[^"]*)"/)?.[1];
      if (!path) throw new Error(`${file}: route without a path: ${body.slice(0, 80)}`);
      routes.set(`${m[1].toUpperCase()} ${path}`, /\blogEvent\(/.test(body));
    });
  }
  return routes;
}

describe("audit log coverage", () => {
  const routes = changingRoutes();

  it("covers every route that changes something", () => {
    const missing = [...routes]
      .filter(([route, logs]) => !logs && !AUDIT_ROUTES[route] && !NOT_AUDITED.has(route))
      .map(([route]) => route);
    expect(missing).toEqual([]);
  });

  it("deletes everything visitors do after a while", () => {
    const actions = Object.entries(AUDIT_ROUTES)
      .filter(([route]) => / \/[gu]\/:/.test(route))
      .map(([, rule]) => rule.action);
    expect(new Set(actions)).toEqual(new Set(VISITOR_ACTIONS));
  });

  it("names only routes that exist", () => {
    const unknown = [...Object.keys(AUDIT_ROUTES), ...NOT_AUDITED].filter((r) => !routes.has(r));
    expect(unknown).toEqual([]);
  });
});
