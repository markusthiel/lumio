/**
 * Lumio API — which request an audit event belongs to.
 *
 * logEvent() is called from routes and services that do not pass the request
 * on. The plugin in plugins/audit.ts puts it here, so that every event of a
 * request says when a super admin was signed in as the user or an API token
 * was used, and so that the plugin knows which requests logged something.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface AuditContext {
  /** Set by logEvent(); the plugin then does not log the request itself. */
  logged: boolean;
  /** The super admin who is signed in as the user (impersonation). */
  impersonatedBy: string | null;
  /** The request came with an API token (Lightroom plug-in, scripts). */
  apiToken: boolean;
}

export const auditContext = new AsyncLocalStorage<AuditContext>();
