const KEYS: Record<string, string> = {
  webhook_url_not_allowed: "apiError.webhookUrlNotAllowed",
  webhook_unreachable: "apiError.webhookUnreachable",
  webhook_redirect: "apiError.webhookRedirect",
  webhook_http_error: "apiError.webhookHttpError",
  webhook_inactive: "apiError.webhookInactive",
};

/** Text for the error code of a webhook delivery; other values stay as they are. */
export function webhookErrorText(t: (key: string) => string, message: string): string {
  const key = KEYS[message];
  return key ? t(key) : message;
}
