# smithery-registry-mcp 2.0

An MCP server that searches the **official MCP Registry** (`registry.modelcontextprotocol.io`). Version 1 read Smithery's registry API, which shut down on 2026-10-31 along with Smithery Connect, accounts, the CLI and the SDK. Version 2 reads the official registry instead. That registry is public, so the server needs no API key.

It runs two ways from the same code:

- **Cloudflare Worker:** stateless streamable HTTP at `POST /mcp`, a health check at `GET /`, and a server card at `/.well-known/mcp/server-card.json`.
- **stdio:** `npx smithery-registry-mcp`, or `node dist/stdio.js`.

## Tools

| Tool | What it does |
| --- | --- |
| `registry_search_servers` | Searches servers by name and returns the latest version of each, with remotes and packages. Deprecated servers are hidden unless `include_deprecated` is set. Pages with `nextCursor`. |
| `registry_get_server` | Gets one server by its registry name (for example `app.linear/linear`), at `latest` or at a version you name. |
| `registry_list_versions` | Lists every published version of a server, newest first, with each version's status. |
| `registry_install_config` | Builds a ready-to-paste `mcpServers` entry and a `claude mcp add` command from the remote endpoint or the npm, PyPI, NuGet or OCI package. Secrets appear as `<PLACEHOLDERS>`. |
| `smithery_search_servers` | v1 alias of `registry_search_servers`. It takes `query`, `pageSize` and `cursor`. |
| `smithery_get_server` | v1 alias. It takes `qualifiedName`, tries it as a registry name, then as `io.github.<name>`, then by search. |
| `smithery_create_connection_url` | v1 alias. Smithery Connect URLs no longer exist, so it returns the same output as `registry_install_config`. |
| `smithery_health_check` | Checks that the server can reach the registry and reports the latency. |

All eight tools are read-only.

## Stdio Tasks pilot

The stdio process also advertises `registry_snapshot`. Modern clients use
`server/discover` and include protocol version `2026-07-28` plus the
`io.modelcontextprotocol/tasks` extension in each request's client capabilities.
The fields belong in `params._meta`. A snapshot takes one `since` timestamp
with a timezone and returns a task handle. Poll `tasks/get` for the final result.

The result contains `pagesFetched` and sorted `added`, `changed`, and
`deprecated` names. Deprecation takes precedence. Records updated after the
cutoff are classified using their published and updated timestamps.

Tasks live in memory for one hour and expire with the process. The store holds
at most 32 tasks, including retained terminal results. Each crawl stops after
120 seconds, 1,000 pages, 20,000 names, or 8 million accumulated response
characters. Each registry response is capped at one million streamed bytes.
Registry fetches time out after 15 seconds. Cancellation stops the
crawl before another page starts. Closing stdin cancels process-local work.

This pilot's modern discovery and Tasks handlers are available through stdio.
Worker task persistence and routing need a separate implementation.

The automated interoperability test uses `@modelcontextprotocol/client` 2.4.0
and `@modelcontextprotocol/ext-tasks` 0.2.3 against the actual stdio process and
a loopback registry fixture. It pins modern discovery, completes a snapshot,
and cancels active work. The extension's raw request coordinator keeps task
results out of the base SDK's core-only decoder. These packages are development
dependencies. Claude app integration remains unverified.

For a pinned local connection and bounded live trial, see
[Claude client verification](docs/CLAUDE-CLIENT-VERIFICATION.md).

## Develop

```bash
npm install
npm test          # 35 checks, including stdio wire and official SDK integration
npm run test:live # adds a check against the real registry
```

## Deploy

```bash
npm run build
wrangler deploy
wrangler secret delete SMITHERY_API_KEY   # optional clean-up: v2 never reads it
```

`REGISTRY_BASE_URL` in `wrangler.toml` points at the public registry. To use a self-hosted or mirrored registry, change it there.

## Client config

```json
{ "mcpServers": { "mcp-registry": { "type": "http", "url": "https://smithery-registry-mcp.<your-subdomain>.workers.dev/mcp" } } }
```
