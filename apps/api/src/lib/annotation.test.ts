import { describe, expect, it } from "vitest";

import { ANNOTATION_LIMITS, annotationSchema } from "./annotation.js";

/** What the drawing editor (components/annotation/AnnotationOverlay.tsx)
 *  sends must pass, anything else must not. */

const line = (n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [
    (Math.sin(i) + 1) / 2.0000001,
    (Math.cos(i) + 1) / 2.0000001,
  ]);
const freehand = (points: unknown) => ({ kind: "freehand", color: "red", points });
const arrow = { kind: "arrow", color: "green", from: [0, 0.25], to: [1, 0.75] };
const image = (...strokes: unknown[]) => ({ version: 1, strokes });
const ok = (v: unknown) => annotationSchema.safeParse(v).success;

describe("annotationSchema", () => {
  it("accepts what the editor produces, unchanged", () => {
    for (const a of [
      image(freehand(line(2)), arrow),
      { version: 2, t: 12.345678, strokes: [arrow] },
      // A video comment without a drawing: only the second.
      { version: 2, t: 0, strokes: [] },
    ]) {
      expect(annotationSchema.parse(a)).toEqual(a);
    }
  });

  it("accepts minutes of drawing without lifting the pen", () => {
    // The editor drops points closer than 0.003, so at the usual 60 pointer
    // events a second this is more than two minutes.
    const a = image(freehand(line(ANNOTATION_LIMITS.points)));
    expect(ok(a)).toBe(true);
    // ... and it fits into the request, with a full-length text.
    const body = JSON.stringify({ body: "€".repeat(5000), annotation: a });
    expect(Buffer.byteLength(body)).toBeLessThan(ANNOTATION_LIMITS.bodyBytes);
  });

  it("limits strokes, and points across all strokes", () => {
    const many = Array.from({ length: ANNOTATION_LIMITS.strokes }, () => arrow);
    expect(ok(image(...many))).toBe(true);
    expect(ok(image(...many, arrow))).toBe(false);
    const half = freehand(line(ANNOTATION_LIMITS.points / 2 + 1));
    expect(ok(image(half))).toBe(true);
    expect(ok(image(half, half))).toBe(false);
  });

  it.each([
    ["other version", { version: 3, strokes: [] }],
    ["video without a second", { version: 2, strokes: [] }],
    ["negative second", { version: 2, t: -1, strokes: [] }],
    ["unknown colour", image({ ...arrow, color: "blue" })],
    ["unknown tool", image({ ...arrow, kind: "text" })],
    ["one point", image(freehand([[0, 0]]))],
    ["point off the picture", image(freehand([[0, 0], [1.1, 0]]))],
    ["point with three values", image(freehand([[0, 0], [0, 0, 0]]))],
    ["infinite point", image(freehand([[0, 0], [Infinity, 0]]))],
    ["text as a number", image(freehand([[0, 0], ["1", 0]]))],
    ["no strokes", { version: 1 }],
    ["a list", []],
    ["a text", "x"],
  ])("refuses: %s", (_name, value) => {
    expect(ok(value)).toBe(false);
  });

  it("reports one problem for a long broken stroke, not one per point", () => {
    const broken = image(freehand(line(5000).map(() => ["x", "y"])));
    expect(annotationSchema.safeParse(broken).error!.issues.length).toBeLessThan(5);
  });

  it("drops fields nobody asked for", () => {
    const a = image({ ...arrow, author: "studio", group: "x", junk: "y".repeat(1000) });
    expect(annotationSchema.parse({ ...a, junk: 1 })).toEqual(image(arrow));
  });
});
