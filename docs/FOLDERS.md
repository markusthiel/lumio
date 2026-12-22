**English** · [Deutsch](FOLDERS.de.md) · [Italiano](FOLDERS.it.md)

# Folders

Folders put a tree on top of your galleries, for example *customer › country › city*. They are for the studio: customers don't see them, and gallery links stay the same. The exception is a folder you assign to a customer account, see [CUSTOMERS.md](CUSTOMERS.md).

## How folders work

- Folders belong to the studio. Everyone on the team sees the same tree.
- A gallery lives in at most one folder. Galleries without a folder stay at the top level.
- Folders can be nested up to 20 levels deep.
- **All galleries** still lists every gallery, flat, with its folder path under the title. **No folder** shows the galleries that aren't filed yet.
- Search always covers all folders.
- Deleting a folder deletes no galleries: its subfolders and galleries move up one level.
- Team members who only have access to some galleries don't see folders whose galleries all belong to others. Empty folders are visible to everyone.
- Owners and admins can move and delete any folder. Other team members can move or delete a folder only if they have access to every gallery in it and its subfolders, and they cannot delete a folder that is assigned to a customer. Everyone can rename folders.

## In the studio

- **Create a folder:** *New folder* above the gallery list, or *+ New folder* at the bottom of the tree in the navigation. Inside a folder, the button creates a subfolder.
- **File a gallery:** drag it onto a folder in the navigation or onto a subfolder card, or use *Move to folder …* in the gallery's menu.
- **Rename, move or delete a folder:** open it and use *Edit folder*.
- **New gallery in a folder:** open the folder and click *New gallery here*.

The tree appears in the navigation under *Galleries* as soon as there is at least one folder. The arrow next to *Galleries* collapses it. Studios without folders look exactly as before.

## All files

**All files** (sidebar, below Galleries) lists files across every gallery you can see. Search by file name and/or tag name; `*` is a wildcard (`4711*air*` finds `4711_air_001.jpg`, several words must all match). Filter by tags (a file needs all chosen tags; a parent tag includes its sub-tags), upload date, type and folder (galleries directly in it), and sort by any column. Select rows or **all matches** and add or remove a tag in one step, across galleries. Clicking a file opens a full-screen single view with zoom, tags and a link to its gallery. The ⌘K search links here via *Show all file matches*.

Under **Settings › Tags**, **Merge** moves all gallery and file assignments of one tag to another, re-parents its sub-tags, updates smart collections and then deletes it.

API: `GET /files` (`q`, `in=filename|tags|both`, `tags`, `from`, `to`, `kind`, `folder`, `gallery`, `sort`, `dir`, `offset`, `limit` ≤ 200), `GET /files/ids` (same filters, up to 10 000 ids), `POST /files/bulk-tags {fileIds, add, remove}`, `POST /tags/:id/merge {into}`.

## Collection galleries

A **collection gallery** is a gallery that references files from other galleries instead of holding its own. Nothing is copied and no extra storage is used. In **All files**, select files and choose **New collection gallery** (or **Add to collection gallery …**); the files keep the order of the list.

- It works like any gallery: link, password, expiry, share links and their rights, branding, downloads, watermark, customer portal, pages, folders.
- Customer selections and comments belong to the collection gallery and stay separate from the source gallery.
- You cannot upload into a collection gallery, and it has no chapters. **Remove from collection gallery** only drops the reference.
- Deleting a file or gallery at the source removes it from every collection gallery; the studio warns first. The source shows a hint where its files are used; collection galleries you have no access to are only counted, not named. Archiving or expiring the source does not affect the collection gallery.

API: `POST /galleries {"kind":"collection", …}`, `POST /galleries/:id/links {fileIds}`, `POST /galleries/:id/links/remove {fileIds}`; `POST /files/reorder` and `PUT /files/sort` also order collection galleries.

## API

Every studio endpoint also accepts an API token. Create one under **Settings › API tokens**; it has the same rights as your studio account. All paths are relative to `https://<your-studio-domain>/api/v1`.

| Method | Path | Body | Purpose |
|---|---|---|---|
| `GET` | `/folders` | – | All folders as a flat list (`id`, `parentId`, `name`, `galleryCount`, `totalGalleryCount`) |
| `POST` | `/folders` | `{ "name", "parentId"? }` | Create a folder. `parentId` omitted or `null` = top level |
| `PATCH` | `/folders/:id` | `{ "name"?, "parentId"? }` | Rename and/or move a folder |
| `DELETE` | `/folders/:id` | – | Delete a folder; its contents move up one level |
| `PUT` | `/folders/assign` | `{ "folderId", "galleryIds": [] }` | Put up to 1000 galleries into a folder (`folderId: null` = no folder) |
| `GET` | `/galleries?folder=<id>` | – | Galleries directly in a folder (`folder=none`: without a folder) |

Creating a folder whose name already exists under the same parent (case-insensitive) returns `409` with `error: "folder_name_taken"` and the existing folder's `folderId`. That makes scripts safe to run more than once. Other errors: `folder_not_found` (404), `folder_cycle` (moving a folder into itself or below itself), `folder_too_deep`, `folder_move_forbidden` and `folder_delete_forbidden` (403, the folder contains galleries you have no access to), `folder_assigned_to_customer` (403, only owners and admins can delete it).

`POST /galleries` and `PATCH /galleries/:id` also accept `folderId`.

### Example: build *customer › country › city* and file a gallery

```bash
BASE=https://studio.example.com/api/v1
AUTH="Authorization: Bearer $LUMIO_TOKEN"

# Create a folder, or reuse the existing one with the same name.
folder() {  # folder <name> [parentId]
  local parent=${2:+\"$2\"}
  local res=$(curl -s -X POST "$BASE/folders" -H "$AUTH" \
    -H 'Content-Type: application/json' \
    -d "{\"name\":\"$1\",\"parentId\":${parent:-null}}")
  echo "$res" | jq -r '.folder.id // .folderId'
}

customer=$(folder "Meyer Travel")
country=$(folder "France" "$customer")
city=$(folder "Paris" "$country")

# File galleries into the city folder.
curl -s -X PUT "$BASE/folders/assign" -H "$AUTH" \
  -H 'Content-Type: application/json' \
  -d "{\"folderId\":\"$city\",\"galleryIds\":[\"<gallery-id>\"]}"
```

Gallery IDs come from `GET /galleries` (field `id`).
