# QuickBooks MCP Server — AI Agent Instructions

This is a **fork of [`intuit/quickbooks-online-mcp-server`](https://github.com/intuit/quickbooks-online-mcp-server)**,
which is actively maintained by Intuit. Upstream carries the tool definitions, the OAuth client and
the entity coverage; this fork exists only to pin a build and hold these notes. Everything in
upstream's own `README.md` applies.

## Before you debug anything here, check how stale the fork is

```
git fetch upstream && git rev-list --left-right --count upstream/main...HEAD
```

The `upstream` remote is already configured. This fork once sat **91 commits behind for ten
months**, and the result was a bug hunt for something upstream had already fixed: the client
discarded the rotated refresh token, so every session died with `invalid_grant` about an hour in.
Hours went into diagnosing and patching it, plus a standalone extraction script written to work
around entity gaps that had closed upstream months earlier. A stale fork does not announce itself —
it presents as a broken integration. Check the divergence first; it costs one command.

## Local configuration

- Credentials live in `~/.monokit/.env`, and `QUICKBOOKS_TOKEN_STORE_PATH` in the MCP server's env
  block (`~/.claude.json` → `mcpServers.quickbooks.env`) points there explicitly. The repo's `.env`
  symlink still resolves to the same file, but the explicit path is what the server uses, so token
  rotation writes to one known location rather than depending on the link.
- The server persists the rotated refresh token itself and warns when the token's own lifetime
  drops under 14 days. Do not add a second persistence path.

## Re-authenticating

A 400 / `invalid_grant` that survives a fresh build means the stored token is genuinely dead:

1. `cloudflared tunnel run quickbooks` — `qb-auth.gravitykit.com` tunnels to `localhost:8000`,
   where `npm run auth` listens. With the tunnel down the callback returns Cloudflare **530**.
2. `cd MCPs/quickbooks-mcp && npm run auth`
3. **If the tunnel is down**, the authorization code is never consumed at the origin and is still
   usable: copy the whole `?code=…&state=…&realmId=…` query from the browser's URL bar and replay
   it against `http://localhost:8000/callback?…` with curl. The local server completes the exchange.
4. Reconnect the MCP. A running process holds the pre-auth token in memory and keeps failing.

## Verifying a build

`node tests/smoke/live-smoke.mjs` (after `npm run build`) drives the built server over real MCP
stdio against the connected realm: tool registry, the four entities this fork historically could
not reach, and refresh-token persistence. Read-only, exits non-zero on failure. Run it after any
upstream merge or dependency bump — the unit tests do not touch OAuth or the live API.

## Bulk analysis

There is no generic query endpoint, so large or cross-entity pulls are painful through MCP calls,
and `fetchAll: true` with a large `limit` closes the connection outright. For anything bulk, use
the direct-API extractor in the parent MonoKit checkout (`Scripts/qbo-extract.py`), which pages
every entity to JSON for offline analysis.
