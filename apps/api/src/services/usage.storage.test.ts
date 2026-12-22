import { expect, it, vi } from "vitest";

const queries = vi.hoisted(() => [] as string[]);
vi.mock("../db.js", () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray) => {
      queries.push(strings.join("?"));
      return [{ sum: 7n }];
    },
  },
}));

import { computeStorageBytes } from "./usage.js";

it("does not charge files the studio has rejected: their objects are deleted", async () => {
  expect(await computeStorageBytes("t1")).toEqual({ originalsBytes: 7n, renditionsBytes: 7n });
  expect(queries).toHaveLength(2);
  for (const sql of queries) {
    // Except while the upload is still open: it may store an object yet.
    expect(sql).toMatch(
      /AND \(f\."publicVisibility" <> 'rejected' OR f\.status = 'uploading'\)/
    );
  }
});
