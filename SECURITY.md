# Security policy

This server holds health data and guards it with OAuth, so security reports are welcome.

## Reporting a vulnerability

Please report it privately through GitHub: **Security → Report a vulnerability** on this repository. Do not open a public issue.

Include what you found, how to reproduce it, and what an attacker could reach. I will acknowledge the report within a week and keep you posted until it is fixed.

## Scope

In scope:
- the OAuth flow (registration, consent, GitHub sign-in, tokens);
- access to `/mcp` without a valid token;
- anything that could leak data the server strips, such as location, names or photos;
- secrets ending up in logs, responses or the repository.

Out of scope: Garmin's API, Cloudflare, GitHub, and deployments that changed the code or exposed the server outside the tunnel.

## Design notes

- The server binds to `127.0.0.1`; a Cloudflare Tunnel is the only public path.
- The Garmin key and GitHub OAuth secret live in the macOS Keychain, never in the repository, environment variables or plists. Cloudflare's tunnel credentials stay in `~/.cloudflared/`.
- Only one GitHub user ID can obtain a token. Client metadata documents and dynamic client registration accept only Claude's and loopback redirect URIs, and the consent page is bound to the browser that started the flow.
- A `client_id` that is a URL is fetched only if it is on `https://claude.ai`, where Claude publishes its Client ID Metadata Documents; any other is refused before a request is made. The fetch follows no redirects, stops after 3 seconds or 5 KB, and accepts only JSON whose `client_id` is that exact URL.
- The document is read on each sign-in and never stored. Token requests do not need it: codes and refresh tokens are bound to the `client_id` they were issued to, so an outage at `claude.ai` cannot end a working connection.
- Access tokens are short-lived and refresh tokens rotate. Tokens are stored hashed.
