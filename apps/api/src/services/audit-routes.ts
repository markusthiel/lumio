/**
 * Lumio API — audit events for requests whose route does not log itself.
 *
 * Key: method and path without /api/v1. After a successful request the plugin
 * in plugins/audit.ts writes the event, unless the handler (or a service it
 * called) already wrote one with more details.
 *
 * Every route that changes something has to be here, in NOT_AUDITED, or call
 * logEvent(); audit-routes.test.ts checks that.
 */
export interface AuditRule {
  action: string;
  /** What the event is about, and the route parameter with its id. */
  target?: [type: string, param?: string];
  /** At most one event in 15 minutes per person and target: for things that
   *  happen per file or per click. */
  throttle?: boolean;
  /** The name of the new object may be stored. Not for folders, tags and the
   *  like: studios name them after their clients, and the log outlives them. */
  keepName?: boolean;
}

/**
 * What visitors of galleries and upload links do. Stored without their IP
 * address, and deleted after VISITOR_LOG_DAYS (services/sweeper.ts). Unlocks
 * are not among these: they are kept for the visit statistics.
 */
export const VISITOR_ACTIONS = [
  "comment.create",
  "selection.update",
  "gallery.download",
  "print_shop.order.placed",
  "file.upload",
];
export const VISITOR_LOG_DAYS = 90;

const gallery = (action: string, throttle = false): AuditRule => ({
  action,
  target: ["gallery", "id"],
  ...(throttle && { throttle }),
});
/** /g/:slug/…: the gallery and the visitor come from the visitor cookie. */
const visitor = (action: string, throttle = false): AuditRule => ({
  action,
  ...(throttle && { throttle }),
});
const on = (action: string, type: string, param?: string): AuditRule => ({
  action,
  target: param ? [type, param] : [type],
});

export const AUDIT_ROUTES: Record<string, AuditRule> = {
  // Account and security
  "POST /auth/totp/activate": on("auth.totp.enabled", "user"),
  "POST /auth/totp/disable": on("auth.totp.disabled", "user"),
  "PUT /settings/my-locale": on("account.settings_updated", "user"),
  "PUT /settings/notifications": on("account.settings_updated", "user"),

  // Studio
  "PATCH /settings": on("settings.update", "tenant"),
  "POST /settings/watermark-image/complete": on("settings.watermark_updated", "tenant"),
  "DELETE /settings/watermark-image": on("settings.watermark_removed", "tenant"),
  "POST /studio/appearance/assets/complete": on("tenant.appearance.update", "tenant"),
  "DELETE /studio/appearance/assets/:kind": on("tenant.appearance.update", "tenant"),
  "POST /brandings/:id/assets/complete": on("branding.update", "branding", "id"),
  "DELETE /brandings/:id/assets/:kind": on("branding.update", "branding", "id"),
  "PATCH /dpa/company": on("dpa.company_updated", "tenant"),
  "POST /dpa/accept": on("dpa.accepted", "tenant"),
  "POST /support-request": on("support.requested", "tenant"),
  "POST /webhooks/:id/test": on("webhook.test", "webhook", "id"),
  "PATCH /customer-orgs/:id": on("customer_org.updated", "customer_org", "id"),
  "POST /templates": { ...on("template.create", "template"), keepName: true },
  "PATCH /templates/:id": on("template.update", "template", "id"),
  "DELETE /templates/:id": on("template.delete", "template", "id"),

  // Billing. The routes log the changes themselves, with the details.
  "POST /billing/portal": on("billing.portal_opened", "tenant"),
  "PATCH /billing/marketing-emails": on("billing.marketing_emails_updated", "tenant"),

  // Galleries
  "PATCH /galleries/:id/access/:accessId": on("share.update", "access", "accessId"),
  "PUT /galleries/:id/password": gallery("gallery.password_set"),
  "DELETE /galleries/:id/password": gallery("gallery.password_removed"),
  "POST /galleries/:id/sections": gallery("gallery.sections_updated"),
  "PATCH /galleries/:id/sections/:sectionId": gallery("gallery.sections_updated"),
  "DELETE /galleries/:id/sections/:sectionId": gallery("gallery.sections_updated"),
  "POST /galleries/:id/sections/:sectionId/sync": gallery("gallery.sections_updated"),
  "POST /galleries/:id/sections/reorder": gallery("gallery.sections_updated"),
  "POST /galleries/:id/sections/:sectionId/files": gallery("gallery.sections_updated"),
  "DELETE /galleries/:id/sections/files": gallery("gallery.sections_updated"),
  "POST /galleries/:id/collaborators": gallery("gallery.collaborator_added"),
  "DELETE /galleries/:id/collaborators/:userId": gallery("gallery.collaborator_removed"),
  "PATCH /plugin/galleries/:id": gallery("gallery.update"),
  "POST /galleries/:id/duplicates/scan": gallery("gallery.duplicates_scanned"),
  "POST /galleries/:id/download/zip": gallery("gallery.download"),
  "POST /galleries/:id/files/:fileId/comments": gallery("comment.create"),
  "POST /galleries/:id/files/:fileId/reject": on("file.reject", "file", "fileId"),
  "POST /galleries/:id/uploads/reject-bulk": gallery("file.reject"),
  "POST /collections": on("collection.create", "collection"),
  "PATCH /collections/:id": on("collection.update", "collection", "id"),
  "DELETE /collections/:id": on("collection.delete", "collection", "id"),
  "POST /folders": on("folder.create", "folder"),
  "PUT /folders/assign": on("folder.assign", "folder"),
  "POST /pages/:id/galleries/reorder": on("page.update", "page", "id"),

  // Files and tags
  "POST /uploads/init": { ...on("file.upload", "gallery"), throttle: true },
  "PUT /files/reorder": { ...on("gallery.files_sorted", "gallery"), throttle: true },
  "PUT /files/sort": { ...on("gallery.files_sorted", "gallery"), throttle: true },
  "POST /tags": on("tag.create", "tag"),
  "PATCH /tags/:id": on("tag.update", "tag", "id"),
  "DELETE /tags/:id": on("tag.delete", "tag", "id"),
  "POST /galleries/:id/tags": gallery("gallery.tags_updated"),
  "DELETE /galleries/:id/tags/:tagId": gallery("gallery.tags_updated"),
  "POST /files/:id/tags": on("file.tags_updated", "file", "id"),
  "DELETE /files/:id/tags/:tagId": on("file.tags_updated", "file", "id"),

  // Print shop
  "POST /print-shop/products": {
    ...on("print_shop.product.create", "print_product"),
    keepName: true,
  },
  "PUT /print-shop/products/:id": on("print_shop.product.update", "print_product", "id"),
  "DELETE /print-shop/products/:id": on("print_shop.product.delete", "print_product", "id"),
  "POST /print-shop/products/:id/variants": on("print_shop.product.update", "print_product", "id"),
  "PUT /print-shop/variants/:id": on("print_shop.variant.update", "print_variant", "id"),
  "DELETE /print-shop/variants/:id": on("print_shop.variant.delete", "print_variant", "id"),
  "POST /print-shop/import/commit": on("print_shop.catalog_import.commit", "print_product"),
  "POST /print-shop/shipping-methods": {
    ...on("print_shop.shipping.create", "print_shipping"),
    keepName: true,
  },
  "PUT /print-shop/shipping-methods/:id": on("print_shop.shipping.update", "print_shipping", "id"),
  "DELETE /print-shop/shipping-methods/:id": on("print_shop.shipping.delete", "print_shipping", "id"),
  "POST /print-shop/orders/:id/export-zip": on("print_shop.order.exported", "print_order", "id"),
  "POST /print-shop/orders/:id/note": on("print_shop.order.note_added", "print_order", "id"),

  // Visitors of a gallery
  "POST /g/:slug/files/:fileId/comments": visitor("comment.create"),
  "PUT /g/:slug/files/:fileId/selection": visitor("selection.update", true),
  "DELETE /g/:slug/files/:fileId/selection": visitor("selection.update", true),
  "POST /g/:slug/download/zip": visitor("gallery.download"),
  "POST /g/:slug/download/selection": visitor("gallery.download"),
  "POST /g/:slug/download/picked": visitor("gallery.download"),
  "POST /g/:slug/download/by-tags": visitor("gallery.download"),
  "POST /g/:slug/print-shop/checkout": visitor("print_shop.order.placed"),

  // Visitors of an upload link
  "POST /u/:token/uploads/init": visitor("file.upload", true),

  // Super admin
  "POST /super/jobs/file/:id/retry": on("super.job.retry", "file", "id"),
  "POST /super/jobs/webhook/:id/retry": on("super.job.retry", "webhook_delivery", "id"),
  "DELETE /super/csp": on("super.csp.cleared", "csp"),
};

/** Routes that change nothing worth a log entry. */
export const NOT_AUDITED = new Set<string>([
  // First half of something whose second half is logged
  "POST /auth/totp/setup",
  "POST /auth/webauthn/register/start",
  "POST /auth/webauthn/login/start",
  "POST /super/auth/totp/setup",
  "POST /studio/appearance/assets",
  "POST /brandings/:id/assets",
  "POST /settings/watermark-image",
  "POST /galleries/:id/assets/presign",
  "POST /pages/:id/assets/presign",
  // Per file; the start of the upload is logged
  "POST /uploads/complete",
  "POST /uploads/:fileId/failed",
  "POST /uploads/:fileId/resign",
  "POST /u/:token/uploads/complete",
  // Questions, previews and checks
  "POST /signup/check-email",
  "POST /signup/check-slug",
  "POST /super/broadcasts/preview",
  "POST /print-shop/import/preview",
  "POST /print-shop/stripe-connect/refresh",
  "POST /g/:slug/print-shop/price",
  "POST /g/:slug/print-shop/order/:orderNumber/lookup",
  // From machines
  "POST /billing/webhook", // the worker logs what the events change
  "POST /csp-report",
  // The session is gone once the handler is done
  "POST /c/logout",
  // Logged by services/tenant-deletion.ts
  "POST /account/delete-request",
  "POST /account/delete-request/cancel",
  "POST /super/tenants/:id/cancel-self-deletion",
]);
