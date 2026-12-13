/**
 * Camera data of a file for the studio metadata filter (#91).
 *
 * The worker stores it under files.exif->'camera' (see
 * apps/worker/exif_meta.py, _camera_from_record). Here we only pick and
 * type-check the known keys — exif is a free JSON column, so nothing
 * unexpected reaches the client.
 */
export interface PhotoMeta {
  camera?: string;
  lens?: string;
  /** Focal length in mm as set on the lens. */
  focalLength?: number;
  /** 35-mm equivalent, when the camera writes it. */
  focalLength35?: number;
}

function str(v: unknown, max: number): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v < 10000
    ? v
    : undefined;
}

/** null when the file has no camera data (or wasn't read yet). */
export function photoMetaFromExif(exif: unknown): PhotoMeta | null {
  if (!exif || typeof exif !== "object") return null;
  const cam = (exif as Record<string, unknown>).camera;
  if (!cam || typeof cam !== "object") return null;
  const c = cam as Record<string, unknown>;
  const out: PhotoMeta = {};
  const camera = str(c.camera, 120);
  const lens = str(c.lens, 160);
  const fl = num(c.focalLength);
  const fl35 = num(c.focalLength35);
  if (camera) out.camera = camera;
  if (lens) out.lens = lens;
  if (fl !== undefined) out.focalLength = fl;
  if (fl35 !== undefined) out.focalLength35 = Math.round(fl35);
  return Object.keys(out).length > 0 ? out : null;
}
