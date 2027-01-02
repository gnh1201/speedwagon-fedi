import type { Context } from "hono";

/** Browsers apply form-action to every redirect that follows a form, here to the app that asked for approval. */
export const OAUTH_FORM_ACTION = "'self' https: http://localhost:* http://127.0.0.1:* cursor: vscode: vscode-insiders:";

/** Sets the security headers of an HTML page and returns the nonce its inline script and style must carry. */
export function secureHeaders(c: Context, formAction: "'none'" | "'self'" | typeof OAUTH_FORM_ACTION = "'none'"): string {
  const nonce = crypto.randomUUID();
  c.header("Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; ` +
    `base-uri 'none'; form-action ${formAction}; frame-ancestors 'none'`);
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  return nonce;
}
