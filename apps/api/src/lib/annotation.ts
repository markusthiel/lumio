/**
 * The drawing on a comment, as the editor in the frontend produces it
 * (components/annotation/AnnotationOverlay.tsx). It is stored as JSON and
 * handed to everybody who reads the comment, so nothing else may get in.
 * Applies to new comments only; stored ones are shown as they are.
 */
import { z } from "zod";

export const ANNOTATION_LIMITS = {
  /** Strokes in one comment. A detailed retouching note has a few dozen. */
  strokes: 200,
  /** Points of all freehand strokes together. The editor keeps no two points
   *  closer than 0.003 of the picture, so this is a line about 30 pictures
   *  long, or more than two minutes of drawing without a break. */
  points: 10_000,
  /** Request size of a comment: the points above in full precision (about
   *  44 bytes each) plus the text. */
  bodyBytes: 512 * 1024,
} as const;

/** Longest video position in seconds (one day). */
const MAX_VIDEO_SECONDS = 24 * 60 * 60;

type Point = [number, number];

/** Two finite numbers in [0..1], the position on the picture. */
function isPoint(p: unknown): p is Point {
  return (
    Array.isArray(p) &&
    p.length === 2 &&
    p.every((n) => typeof n === "number" && n >= 0 && n <= 1)
  );
}

const color = z.enum(["red", "yellow", "green"]);
const point = z.custom<Point>(isPoint, "invalid point");

const stroke = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("freehand"),
    color,
    // Checked as a whole: one message for a broken stroke, not one per point.
    points: z.custom<Point[]>(
      (v) => Array.isArray(v) && v.length >= 2 && v.every(isPoint),
      "invalid points"
    ),
  }),
  z.object({ kind: z.literal("arrow"), color, from: point, to: point }),
]);

const strokes = z
  .array(stroke)
  .max(ANNOTATION_LIMITS.strokes)
  .refine(
    (all) =>
      all.reduce((n, s) => n + (s.kind === "freehand" ? s.points.length : 0), 0) <=
      ANNOTATION_LIMITS.points,
    "too many points"
  );

export const annotationSchema = z.discriminatedUnion("version", [
  /** On a picture. */
  z.object({ version: z.literal(1), strokes }),
  /** On a video, at second `t`. */
  z.object({
    version: z.literal(2),
    strokes,
    t: z.number().min(0).max(MAX_VIDEO_SECONDS),
  }),
]);
