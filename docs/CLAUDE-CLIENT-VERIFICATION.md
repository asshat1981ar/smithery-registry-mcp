# Claude client verification for the stdio pilot

Status: prepared, execution in Claude is pending. The official SDK integration
passes discovery, completion and cancellation. That receipt does not establish
Claude application compatibility.

## Choose the client

Use an interactive Claude Code terminal session. Anthropic documents MCP Tasks
on terminal releases 2.1.304+, or 2.1.317+ when feature-flag fetching is off.
Use a current release and confirm `claude --version`. Modern MCP negotiation
and a session that declares the Tasks extension are required. One-shot `claude
-p` is unsuitable for this check. See [Claude Code MCP reference](https://code.claude.com/docs/en/mcp#mcp-tasks-that-run-on-the-server).

The pilot's Tasks handlers exist only in `dist/stdio.js`. The Worker HTTP
handler has no task store. A claude.ai custom connector requires a publicly
reachable HTTPS endpoint, so connecting this local process there requires a
separate remote implementation. See [remote connector requirements](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

## Build the tested revision

Run in a POSIX terminal on the machine where Claude Code is installed, with
Git, Node 22+ and npm available. Use a new directory. These commands pin the
previously verified implementation; subsequent documentation commits do not
change that source revision.

```bash
git clone --branch feat/stdio-registry-snapshot --single-branch https://github.com/asshat1981ar/smithery-registry-mcp.git registry-snapshot-pilot
cd registry-snapshot-pilot
git switch --detach 5acb2416e4ff1d7be761e4295672787f97e55181
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

Expected baseline: 35 passed, zero failed, one optional live check skipped.
Stop on a failed build or test. The SDK fixture is loopback-only. Claude CLI
was absent from the execution environment that prepared this guide.

## Register and inspect

Use a new server name; if it already exists, inspect it before changing it.
Registration uses local scope and absolute executable and build paths.

```bash
claude mcp add --transport stdio --scope local registry-snapshot-pilot -- "$(command -v node)" "$PWD/dist/stdio.js"
MCP_SDK_GENERATION=v2 MCP_PROTOCOL_NEGOTIATION=auto claude
```

Inside Claude, open `/mcp` and inspect this server. Confirm the connection and
`registry_snapshot` tool. A connected server alone is not a Tasks pass.
If the tool returns missing Tasks capabilities, record the client version and
session type, then stop. Do not weaken the server's per-request validation.

## One bounded live trial

The following prompt permits one public-registry task call. It is separate
from the deterministic fixture baseline and may produce different data each
time. Use the existing included Claude allowance with paid extra usage off.

> Use only the registry-snapshot-pilot MCP server. Call registry_snapshot once
> with since="2099-01-01T00:00:00Z". Do not install, configure or call any
> discovered server. Report whether the call becomes an MCP task, its task ID,
> terminal status and pagesFetched, added, changed and deprecated values. If
> the task fails, report the exact error and stop. Do not retry or change code.

The future cutoff aims to minimize returned registry records. Empty arrays
are a valid result; they do not prove registry filtering or classification.
The server still enforces its 120-second crawl and resource limits. Keep the
session open. Use `/tasks` to inspect or stop it while active. A task that
finishes before cancellation can be requested provides no cancellation
evidence; the automated SDK test remains the cancellation receipt.

Record source SHA, Node version, Claude version, transport, session type,
task ID, terminal status, elapsed time, returned data and any error. Mark
each observation PASS, FAIL or NOT OBSERVED. Do not record credentials.
Completion requires an actual task handle and decoded terminal result.
Stop after one live call, an error, or three minutes of observation.

The task store is process-local. Exiting the client loses these handles.
Do not interpret a successful resumed conversation as task persistence.

## Remove the test registration

```bash
claude mcp remove registry-snapshot-pilot --scope local
```

This procedure prepares a local client check. It does not merge the draft,
deploy a Worker or configure a claude.ai connector.
