/**
 * Lumio API — all files across galleries (#103)
 *
 *   GET  /files          — one page of matching files, sortable
 *   GET  /files/ids      — ids of all matching files (up to 10 000), for
 *                          "select all results" before a bulk action
 *   POST /files/bulk-tags — add and/or remove tags on files of several
 *                          galleries at once
 *
 * Filters (all optional, combined with AND):
 *   q       words to look for; every word must match. "*" is a wildcard
 *           inside a word ("*_air_*"). Where it is searched: see `in`.
 *   in      "filename", "tags" or both (default): a word matches the
 *           filename, a tag name on the file, or either.
 *   tags    tag ids, comma-separated; the file must carry every one of
 *           them (a parent tag also matches its sub-tags, as everywhere).
 *   from/to upload date range, ISO dates, inclusive.
 *   kind    image | raw | video | other
 *   folder  folder id or "none": only galleries directly in that folder
 *   gallery gallery id
 *
 * Only files of galleries the user may see (galleryAccessWhere), only
 * uploaded ones (processing or ready), never another studio's.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { galleryFilesWhere } from "../lib/gallery-files.js";
import { prisma } from "../db.js";
import { galleryAccessWhere } from "../lib/gallery-access.js";
import { presignGet } from "../services/storage.js";
import { expandTagIds } from "../services/tag-tree.js";
import { logEvent } from "../services/audit.js";

const uuidList = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []))
  .pipe(z.array(z.string().uuid()).max(20));

const dateParam = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional();

export const fileQuerySchema = z.object({
  q: z.string().max(200).optional(),
  in: z.enum(["filename", "tags", "both"]).default("both"),
  tags: uuidList,
  from: dateParam,
  to: dateParam,
  kind: z.enum(["image", "raw", "video", "other"]).optional(),
  folder: z.union([z.literal("none"), z.string().uuid()]).optional(),
  gallery: z.string().uuid().optional(),
  sort: z.enum(["uploaded", "filename", "size", "gallery", "taken"]).default("uploaded"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export type FileQuery = z.infer<typeof fileQuerySchema>;

/**
 * One search word as Prisma string conditions. Without "*": contained
 * anywhere. With "*": the pieces between the stars must all occur; a word
 * that does not start (end) with "*" must also start (end) with its first
 * (last) piece. Order between the pieces is not enforced — good enough
 * for file names like "4711_air_001.jpg" and much cheaper than a regex.
 */
export function wordConditions(word: string): Prisma.StringFilter[] {
  if (!word.includes("*")) return [{ contains: word, mode: "insensitive" }];
  const pieces = word.split("*");
  const out: Prisma.StringFilter[] = [];
  pieces.forEach((p, i) => {
    if (!p) return;
    if (i === 0) out.push({ startsWith: p, mode: "insensitive" });
    else if (i === pieces.length - 1) out.push({ endsWith: p, mode: "insensitive" });
    else out.push({ contains: p, mode: "insensitive" });
  });
  return out;
}

export async function buildFileWhere(
  req: FastifyRequest,
  query: FileQuery
): Promise<Prisma.FileWhereInput> {
  const s = req.requireAuth();
  const and: Prisma.FileWhereInput[] = [];

  const words = (query.q ?? "")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w && w !== "*")
    .slice(0, 10);
  for (const word of words) {
    const conds = wordConditions(word);
    const byName: Prisma.FileWhereInput = {
      AND: conds.map((c) => ({ originalFilename: c })),
    };
    const byTag: Prisma.FileWhereInput = {
      tags: { some: { tag: { AND: conds.map((c) => ({ name: c })) } } },
    };
    and.push(
      query.in === "filename" ? byName : query.in === "tags" ? byTag : { OR: [byName, byTag] }
    );
  }

  if (query.tags.length) {
    const expansion = await expandTagIds(req.tenantId, query.tags);
    for (const id of query.tags) {
      and.push({ tags: { some: { tagId: { in: expansion.get(id) ?? [id] } } } });
    }
  }
  if (query.from) and.push({ createdAt: { gte: new Date(`${query.from}T00:00:00.000Z`) } });
  if (query.to) and.push({ createdAt: { lte: new Date(`${query.to}T23:59:59.999Z`) } });
  if (query.kind) and.push({ kind: query.kind });
  // Galerie-Filter: auch Sammelgalerien (#104) – deren Dateien sind Verweise.
  if (query.gallery) and.push(galleryFilesWhere(query.gallery));

  return {
    status: { in: ["processing", "ready"] },
    gallery: {
      tenantId: req.tenantId,
      ...galleryAccessWhere(s),

      ...(query.folder === "none"
        ? { folderId: null }
        : query.folder
          ? { folderId: query.folder }
          : {}),
    },
    ...(and.length ? { AND: and } : {}),
  };
}

/**
 * Presigned URLs for one row: thumbnail for the table, web/preview for the
 * single view (#104), and for videos the mp4 rendition or — studio only,
 * authenticated — the original, as in the gallery detail view.
 */
async function viewUrls(f: {
  kind: string;
  storageKey: string;
  renditions: { kind: string; storageKey: string }[];
}) {
  const key = (k: string) => f.renditions.find((r) => r.kind === k)?.storageKey;
  const sign = (k: string | undefined) => (k ? presignGet({ key: k }) : Promise.resolve(null));
  const [thumbUrl, webUrl, videoUrl] = await Promise.all([
    sign(key("thumb")),
    sign(key("web") ?? key("preview")),
    f.kind === "video" ? sign(key("video_mp4") ?? f.storageKey) : Promise.resolve(null),
  ]);
  return { thumbUrl, webUrl, videoUrl };
}

function orderBy(query: FileQuery): Prisma.FileOrderByWithRelationInput[] {
  const dir = query.dir;
  // Stable tie-breaker so paging never repeats or skips a file.
  const tail: Prisma.FileOrderByWithRelationInput = { id: "asc" };
  switch (query.sort) {
    case "filename":
      return [{ originalFilename: dir }, tail];
    case "size":
      return [{ sizeBytes: dir }, tail];
    case "gallery":
      return [{ gallery: { title: dir } }, { originalFilename: "asc" }, tail];
    case "taken":
      return [{ takenAt: { sort: dir, nulls: "last" } }, tail];
    default:
      return [{ createdAt: dir }, tail];
  }
}

const IDS_MAX = 10_000;

const bulkTagsSchema = z
  .object({
    fileIds: z.array(z.string().uuid()).min(1).max(IDS_MAX),
    add: z.array(z.string().uuid()).max(20).default([]),
    remove: z.array(z.string().uuid()).max(20).default([]),
  })
  .refine((b) => b.add.length + b.remove.length > 0, {
    message: "add or remove required",
  });

export async function registerFileBrowseRoutes(app: FastifyInstance) {
  app.get("/files", async (req, reply) => {
    const parsed = fileQuerySchema.safeParse(req.query);
    if (!parsed.success) return reply.status(400).send({ error: "bad_query" });
    const query = parsed.data;
    const where = await buildFileWhere(req, query);

    const [total, rows] = await Promise.all([
      prisma.file.count({ where }),
      prisma.file.findMany({
        where,
        orderBy: orderBy(query),
        skip: query.offset,
        take: query.limit,
        select: {
          id: true,
          originalFilename: true,
          kind: true,
          mimeType: true,
          sizeBytes: true,
          width: true,
          height: true,
          takenAt: true,
          createdAt: true,
          status: true,
          publicVisibility: true,
          gallery: { select: { id: true, title: true, slug: true, folderId: true, status: true } },
          tags: { select: { tag: { select: { id: true, name: true, color: true } } } },
          storageKey: true,
          renditions: {
            where: { kind: { in: ["thumb", "web", "preview", "video_mp4"] }, page: 0 },
            select: { kind: true, storageKey: true },
          },
        },
      }),
    ]);

    const files = await Promise.all(
      rows.map(async (f) => ({
        id: f.id,
        filename: f.originalFilename,
        kind: f.kind,
        mimeType: f.mimeType,
        sizeBytes: Number(f.sizeBytes),
        width: f.width,
        height: f.height,
        takenAt: f.takenAt,
        uploadedAt: f.createdAt,
        status: f.status,
        hidden: f.publicVisibility !== "visible",
        gallery: f.gallery,
        tags: f.tags.map((t) => t.tag),
        ...(await viewUrls(f)),
      }))
    );
    return { total, offset: query.offset, limit: query.limit, files };
  });

  app.get("/files/ids", async (req, reply) => {
    const parsed = fileQuerySchema.safeParse(req.query);
    if (!parsed.success) return reply.status(400).send({ error: "bad_query" });
    const where = await buildFileWhere(req, parsed.data);
    const rows = await prisma.file.findMany({
      where,
      orderBy: orderBy(parsed.data),
      take: IDS_MAX + 1,
      select: { id: true },
    });
    return {
      ids: rows.slice(0, IDS_MAX).map((r) => r.id),
      truncated: rows.length > IDS_MAX,
    };
  });

  app.post("/files/bulk-tags", async (req, reply) => {
    const s = req.requireAuth();
    const parsed = bulkTagsSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: "bad_request" });
    const { fileIds, add, remove } = parsed.data;

    const tagIds = [...new Set([...add, ...remove])];
    const tags = await prisma.tag.count({
      where: { id: { in: tagIds }, tenantId: req.tenantId },
    });
    if (tags !== tagIds.length) return reply.status(400).send({ error: "tag_not_found" });

    // Only files the user may change; others are left out silently, the
    // answer says how many were touched.
    const files = await prisma.file.findMany({
      where: {
        id: { in: [...new Set(fileIds)] },
        gallery: { tenantId: req.tenantId, ...galleryAccessWhere(s) },
      },
      select: { id: true },
    });
    const ids = files.map((f) => f.id);
    if (ids.length === 0) return { files: 0, added: 0, removed: 0 };

    const result = await prisma.$transaction(async (tx) => {
      let added = 0;
      let removed = 0;
      if (add.length) {
        const r = await tx.fileTag.createMany({
          data: ids.flatMap((fileId) => add.map((tagId) => ({ fileId, tagId }))),
          skipDuplicates: true,
        });
        added = r.count;
      }
      if (remove.length) {
        const r = await tx.fileTag.deleteMany({
          where: { fileId: { in: ids }, tagId: { in: remove } },
        });
        removed = r.count;
      }
      return { added, removed };
    });

    await logEvent({
      tenantId: req.tenantId,
      actorType: "user",
      actorId: s.user.id,
      action: "files.bulk_tags",
      targetType: "file",
      ipAddress: req.ip,
      payload: { files: ids.length, add, remove, ...result },
    });
    return { files: ids.length, ...result };
  });
}
