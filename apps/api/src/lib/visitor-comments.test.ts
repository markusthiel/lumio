import { describe, expect, it } from "vitest";

import { visitorFilesWhere } from "./gallery-files.js";
import { visitorCommentWhere } from "./visitor-comments.js";

const G = "g1";
const F = "f1";
// Never a comment on a file the visitor cannot see.
const file = visitorFilesWhere(G);

describe("visitorCommentWhere", () => {
  it("limits a visitor without canSeeOthers to studio comments and their own", () => {
    expect(
      visitorCommentWhere({ galleryId: G, accessId: "a1", canSeeOthers: false }, F)
    ).toEqual({
      fileId: F,
      galleryId: G,
      file,
      OR: [{ authorIsStudio: true }, { accessId: "a1" }],
    });
  });

  it("limits an anonymous visitor to studio comments", () => {
    expect(
      visitorCommentWhere({ galleryId: G, accessId: null, canSeeOthers: false }, F)
    ).toEqual({ fileId: F, galleryId: G, file, OR: [{ authorIsStudio: true }] });
  });

  it("lets a visitor with canSeeOthers see every comment on the file in the gallery", () => {
    expect(
      visitorCommentWhere({ galleryId: G, accessId: "a1", canSeeOthers: true }, F)
    ).toEqual({ fileId: F, galleryId: G, file });
  });
});
