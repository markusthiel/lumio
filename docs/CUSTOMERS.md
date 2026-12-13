**English** · [Deutsch](CUSTOMERS.de.md) · [Italiano](CUSTOMERS.it.md)

# Customer accounts

Customer accounts give your customers one place for everything you share with them. They sign in with a link sent by email, no password, and see the galleries, folders and pages you assigned to them or to their company. Galleries open without a link and without a password.

Customer accounts are an addition. Gallery links, personal shares and page passwords keep working exactly as before.

## Switching it on

*Studio → Customers*, switch **Customer accounts** on. It is off by default, so `/c` does not exist for studios that don't use it. Owners and admins manage customers.

Customers sign in at `/c` on your studio's public domain: in single mode the one domain of your instance, in SaaS mode your studio subdomain or custom domain. The address is shown on the customers page.

**Mail delivery:** sign-in links are sent by email. Without SMTP configured, inviting a customer shows you the link to pass on yourself (valid for 7 days, works once). Customers then can't request a new link on their own; send them a new one from the customers page.

## Customers and companies

- A **customer** is one person with an email address, optionally with a name.
- A **company** groups several customers, for example *Werk AG* with three contacts. What is assigned to the company, all its contacts see. Single contacts can additionally get things of their own.
- A customer belongs to exactly one studio. Somebody who is a customer of two studios has two accounts with the same email address.
- **Disable** signs a customer out everywhere at once; **Delete** removes the account, its sign-ins and assignments. Selections and comments stay with the gallery shares, they belong to the studio.
- Deleting a company keeps its contacts as individual customers.

## What you can assign

Click **Assign** at a customer or company.

| Tab | What the customer gets |
|---|---|
| **Galleries** | One gallery, with the selection of a share (personal access). Pick an existing share, or **New share for …** to create one named after the customer or company. |
| **Folders** | Everything in a folder and all its subfolders, including galleries filed there later. Choose the rights (download, selection, comments) when assigning. |
| **Pages** | A page. A password page opens without the password for signed-in customers it is assigned to. |

You can also assign from the other side: in a gallery's **Share** tab, every share has a **Customers** row (customers whose email address is on the share are suggested first), and the page editor has a **Customers with access** section.

### Shared or own selection

Selections, comments and "finish selection" belong to a share. A share assigned to a company means all its contacts work on one common selection, like a team share today. If every contact should select on their own, give each one a share of their own. When a customer has several shares for the same gallery, their own beats their company's, and a directly assigned share beats one that came through a folder.

### Folders

A folder grant is dynamic: the customer sees what is in the folder now and later. The first time they open a gallery from it, Lumio creates a share for them (or their company) with the rights chosen on the folder grant. From then on it behaves like any share; the Share tab marks it with the folder it came from. To change or remove it, change the folder grant at the customer.

The customer never sees what lies above the assigned folder. Folders without a published gallery are left out. If you move a gallery out of the folder, the customer loses access to it right away; the share and its selection stay in the studio.

Assigning folders is for owners and admins. Members can assign customers to the galleries they have access to.

## What the customer sees

After signing in, `/c` shows, in your branding:

- **Folders** as cards with the newest gallery's cover; inside, a breadcrumb, subfolders and galleries.
- **Galleries** as cards with cover, date, number of photos and the state of the selection: *Selection open*, *12 of 48 selected* or *Finished*.
- **Pages** as cards with the number of galleries.
- A search field from eight entries on.

A gallery opened from the portal shows a link back to where the customer came from.

## Sign-in and security

- The customer enters their email address and gets a link valid for **15 minutes** that works **once**. Invitations from the studio are valid for **7 days**.
- The link opens a page with a **Sign in** button; only the click redeems it. Mail scanners in companies open links in advance and would otherwise use them up.
- The answer to a link request is always the same, whether the address has an account or not. Requests are limited per IP address and per customer.
- A session lasts **30 days**. The customer cookie is httpOnly and only valid on your domain; a session of one studio never works on another studio's domain.
- A gallery opened through the portal stays open only while the customer is signed in and still has the share: taking it away, disabling the customer or signing out closes it on the next request.
- Sign-ins, failed links and changes go to the audit log (*Audit*). In SaaS mode, failed customer sign-ins also appear in the super admin's security overview.

**Stored data:** name, email address, company, last sign-in, and sessions (IP address, browser) until they expire. For SaaS customers this is covered by the data processing agreement.

## Plans (SaaS)

| Plan | Customer accounts | Companies |
|---|---|---|
| Self-hosted | yes | yes |
| Trial | yes | yes |
| Start, Solo | no | no |
| Studio | yes | no |
| Pro | yes | yes |

## API

All endpoints accept an API token (*Settings › API tokens*). Paths are relative to `https://<your-studio-domain>/api/v1`.

| Method | Path | Body | Purpose |
|---|---|---|---|
| `GET` / `PATCH` | `/customers/settings` | `{ "enabled" }` | Read or switch customer accounts |
| `GET` | `/customers` | – | Companies, customers and assignments |
| `POST` | `/customer-orgs` | `{ "name", "note"? }` | Create a company |
| `PATCH` / `DELETE` | `/customer-orgs/:id` | `{ "name"?, "note"? }` | Change or delete a company |
| `POST` | `/customers` | `{ "email", "name"?, "orgId"?, "invite"? }` | Create a customer, optionally invite right away |
| `PATCH` / `DELETE` | `/customers/:id` | `{ "name"?, "orgId"?, "status"? }` | Change, disable (`"status": "disabled"`) or delete |
| `POST` | `/customers/:id/invite` | – | Send a sign-in link (`{ "sent": false, "url" }` without SMTP) |
| `GET` | `/customer-grants?galleryId=…` / `?landingPageId=…` | – | Assignments of a gallery or page |
| `POST` | `/customer-grants` | see below | Assign |
| `PATCH` | `/customer-grants/:id` | `{ "canDownload"?, "canComment"?, "canSelect"? }` | Rights of a folder grant (for shares created from then on) |
| `DELETE` | `/customer-grants/:id` | – | Remove an assignment |

`POST /customer-grants` takes exactly one subject (`customerId` or `orgId`) and exactly one target: `galleryAccessId` (an existing share), `galleryId` (a new share for the customer), `folderId` (with optional `canDownload`, `canComment`, `canSelect`, all default `true`) or `landingPageId`. Assigning the same thing twice returns `409` with `error: "already_granted"`.

### Example: one folder per customer company

```bash
BASE=https://studio.example.com/api/v1
AUTH="Authorization: Bearer $LUMIO_TOKEN"
J='Content-Type: application/json'

org=$(curl -s -X POST "$BASE/customer-orgs" -H "$AUTH" -H "$J" \
  -d '{"name":"Meyer Travel"}' | jq -r '.org.id')

curl -s -X POST "$BASE/customers" -H "$AUTH" -H "$J" \
  -d "{\"email\":\"anna@meyer-travel.com\",\"name\":\"Anna\",\"orgId\":\"$org\",\"invite\":true}"

# The company's top folder (see docs/FOLDERS.md), view and download only.
curl -s -X POST "$BASE/customer-grants" -H "$AUTH" -H "$J" \
  -d "{\"orgId\":\"$org\",\"folderId\":\"<folder-id>\",\"canSelect\":false,\"canComment\":false}"
```
