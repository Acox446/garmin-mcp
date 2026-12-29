const CLAUDE_CALLBACKS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopback(uri: string): boolean {
  const url = new URL(uri);
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

function withoutPort(uri: string): string {
  const url = new URL(uri);
  url.port = "";
  return url.href;
}

export function isAllowedRedirectUri(uri: string): boolean {
  return CLAUDE_CALLBACKS.has(uri) || isLoopback(uri);
}

export function matchesRegisteredRedirectUri(requested: string, registered: string): boolean {
  if (requested === registered) return true;
  return isLoopback(requested) && isLoopback(registered) && withoutPort(requested) === withoutPort(registered);
}
