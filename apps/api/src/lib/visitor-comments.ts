import type { Prisma } from "@prisma/client";

import { visitorFilesWhere } from "./gallery-files.js";

/**
 * Which comments on a file a gallery visitor may see:
 *   - studio comments always
 *   - their own comments always (needs a personal access link)
 *   - other visitors' comments only with access.canSeeOthers
 *   - none on a file they cannot see (any more), e.g. one hidden since
 *
 * Both the visitor comment list and the parent check for visitor replies
 * use this builder, so a visitor can never reply to a comment they cannot
 * read.
 */
export function visitorCommentWhere(
  viewer: { galleryId: string; accessId: string | null; canSeeOthers: boolean },
  fileId: string
): Prisma.CommentWhereInput {
  const where: Prisma.CommentWhereInput = {
    fileId,
    // Only comments from this gallery (#104: a file can sit in several
    // collection galleries).
    galleryId: viewer.galleryId,
    file: visitorFilesWhere(viewer.galleryId),
  };
  if (!viewer.canSeeOthers) {
    where.OR = [
      { authorIsStudio: true },
      ...(viewer.accessId ? [{ accessId: viewer.accessId }] : []),
    ];
  }
  return where;
}
