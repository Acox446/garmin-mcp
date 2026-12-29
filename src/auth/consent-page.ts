import { isClientMetadataUrl } from "./client-metadata.js";
import type { Client } from "./github-provider.js";
import { isLoopback } from "./redirect-uri.js";

export const CONSENT_PATH = "/oauth/consent";

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

export function consentPageCsp(redirectUri: string): string {
  const formRedirects = `'self' https://github.com ${new URL(redirectUri).origin}`;
  return `default-src 'none'; style-src 'unsafe-inline'; form-action ${formRedirects}; frame-ancestors 'none'; base-uri 'none'`;
}

function publisher(clientId: string): string {
  return isClientMetadataUrl(clientId) ? `<p>Its details are published at <code>${escapeHtml(clientId)}</code></p>\n` : "";
}

function loopbackWarning(redirectUri: string): string {
  return isLoopback(redirectUri)
    ? "<p><strong>This address is on your own computer, where any program could be asking.</strong> Allow it only if you just started connecting from there.</p>\n"
    : "";
}

export function consentPage(client: Client, redirectUri: string, consentId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow access to Garmin data?</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 28rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  code { word-break: break-all; }
  button { font-size: 1rem; padding: .6rem 1.2rem; margin-right: .5rem; border-radius: .4rem; border: 1px solid #8c959f; }
  .allow { background: #1f883d; color: #fff; border-color: #1f883d; }
</style>
</head>
<body>
<h1>Allow access to your Garmin data?</h1>
<p><strong>${escapeHtml(client.client_name ?? "An unnamed client")}</strong> is asking for read-only access to your Garmin training and recovery data.</p>
${publisher(client.client_id)}<p>After you sign in with GitHub, it will be sent back to:<br><code>${escapeHtml(redirectUri)}</code></p>
${loopbackWarning(redirectUri)}<form method="post" action="${CONSENT_PATH}">
  <input type="hidden" name="consent_id" value="${escapeHtml(consentId)}">
  <button class="allow" type="submit" name="decision" value="allow">Allow and sign in with GitHub</button>
  <button type="submit" name="decision" value="deny">Deny</button>
</form>
</body>
</html>`;
}
