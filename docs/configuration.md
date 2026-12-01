# Configuration

## Environment Variables

An OpenCode server must already be running unless automatic startup is explicitly enabled. Node.js 22 or newer is required for version 3.0.0 and later.

| Variable | Default | Description |
|---|---|---|
| `MCP_AUTH_TOKEN` | unset, required | Shared bearer token. Every HTTP request must send `Authorization: Bearer <token>` |
| `MCP_HOST` | `127.0.0.1` | Address the streamable HTTP server binds |
| `MCP_PORT` | `3000` | Port the streamable HTTP server binds. The endpoint is `http://<MCP_HOST>:<MCP_PORT>/mcp` |
| `MCP_ALLOWED_ORIGINS` | localhost names | On a loopback bind, `Host` and `Origin` values that are accepted. `*` allows every value. A comma-separated list of origins or hostnames is accepted in addition to localhost |
| `OPENCODE_BASE_URL` | `http://127.0.0.1:4096` | OpenCode HTTP endpoint |
| `OPENCODE_SERVER_USERNAME` | `opencode` | Username when HTTP authentication is enabled |
| `OPENCODE_SERVER_PASSWORD` | unset | HTTP password; set matching credentials on OpenCode and MCP |
| `OPENCODE_SERVER_TOKEN` | unset | Bearer token sent as `Authorization: Bearer <token>`; replaces Basic auth |
| `OPENCODE_OPENCHAMBER_PASSWORD` | unset | OpenChamber UI password, exchanged for a client token; see below |
| `OPENCODE_OPENCHAMBER_URL` | origin of `OPENCODE_BASE_URL` | OpenChamber origin that serves `/auth/session` |
| `OPENCODE_OPENCHAMBER_CLIENT_ID` | random per process | Overrides the identifier that scopes this instance's OpenChamber client record; see below |
| `OPENCODE_AUTO_SERVE` | `false` | Set exactly `true` to allow a local child server to start |
| `OPENCODE_DEFAULT_PROVIDER` | unset | Default prompt provider ID |
| `OPENCODE_DEFAULT_MODEL` | unset | Default prompt model ID; configure both defaults together |
| `OPENCODE_TOOL_PROFILE` | `full` | `full` or `essential`; changes the advertised tool set |
| `OPENCODE_TASK_STORE` | see below | Root directory for persisted job records |

Choose provider/model IDs from `opencode_setup` and `opencode_provider_models`. Authentication credentials are global to OpenCode; `directory` does not make provider credentials project-specific.

The `essential` profile keeps the common delegation, observation, and required-input workflows available with fewer tool definitions. Select `full` for low-level API tools, TUI control, or provider administration. The profile is a discovery choice, not a security boundary: coding workflows can still modify files or run commands through OpenCode according to its permissions.

Job records hold local operational metadata and results, independent of OpenCode's session storage. The default root is `$XDG_STATE_HOME/opencode-mcp/tasks` (falling back to `~/.local/state/opencode-mcp/tasks`); Windows uses `%LOCALAPPDATA%/opencode-mcp/tasks`. Records are partitioned by server and caller scope. Records expire 24 hours after creation; expiry removes the handle and does not abort the OpenCode session. Keep the task store private to your user account and persist it if the MCP process is ephemeral. See [architecture](architecture.md) for recovery behavior and retention.

## OpenChamber

[OpenChamber](https://github.com/openchamber/openchamber) proxies OpenCode under `/api` and rejects Basic auth. Point `OPENCODE_BASE_URL` at the proxy and choose one credential:

> opencode-mcp 3.x speaks the OpenCode 1.x API, so it needs an OpenChamber 1.x release, which fronts OpenCode 1.x. Password sign-in also needs client tokens, added in OpenChamber 1.12, so use 1.12 to 1.24. OpenChamber 2.0 and newer front OpenCode 2.x and pass its `/api/*` routes through unchanged: sign-in succeeds, but the tools then fail against routes they do not know.

- `OPENCODE_OPENCHAMBER_PASSWORD`: on first use, opencode-mcp posts the UI password to `/auth/session` and receives a trusted-device client token (7 days by default). The token is kept in memory only. When a request is rejected with 401, it signs in once more and resends that request; the rejected request never reached OpenCode, so writes are not duplicated. Each MCP process gets its own client entry in OpenChamber's client list, keyed by a random identifier generated at startup, so independent MCP instances on the same host (e.g. two editor windows) never replace each other's token. Because the identifier is new on every start, each restart adds another trusted-device entry that stays valid until it expires. If your MCP client restarts the server often, set `OPENCODE_OPENCHAMBER_CLIENT_ID` to a stable value so restarts reuse one entry. Use a different value for each concurrent instance, because instances that share a value replace each other's token.
- `OPENCODE_SERVER_TOKEN`: a client token you minted yourself. It is not renewed; replace it when it expires or is revoked.

```bash
OPENCODE_BASE_URL=https://openchamber.example.com/api
OPENCODE_OPENCHAMBER_PASSWORD=...   # keep in your MCP client's secret store
```

OpenChamber rate-limits failed sign-ins. After 10 failures with less than 5 minutes between them, it locks out the client IP for 15 minutes, and that includes the UI from the same IP. To stay clear of this, opencode-mcp does not post a rejected password again until it is restarted. When rate limited, it waits for the `Retry-After` period. Other refusals are held for 60 seconds. Network errors and 5xx responses never reached OpenChamber's limiter, so the next call tries again. Treat the password and tokens as secrets: they grant the same access as the OpenChamber UI.

## Project Scope

For project-scoped tools, `directory` must be an absolute path on the OpenCode server. POSIX, Windows drive, and UNC paths are preserved on every client OS; relative paths and NUL/CR/LF are rejected. OpenCode resolves existence, access, and symlinks. Global authentication tools omit `directory`.

`opencode_project_init` operates on the MCP host filesystem and accepts `path`. It cannot create a directory on a remote OpenCode host. Static resources read the server's default project; [resource templates](resources.md) explicitly select a project or session.

## Running the MCP server

Start OpenCode, then start opencode-mcp in a separate process. The process stays up until SIGINT or SIGTERM.

```bash
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
export OPENCODE_BASE_URL="http://127.0.0.1:4096"
npx -y "github:CarrySauce/opencode-mcp#cursor/streamable-http-auth-c867"
```

That installs this repository and branch. After it is merged, use `#main`. A checkout uses `npm ci`, `npm run build`, and `npm start` (Bun: `bun install`, `bun run build`, `bun dist/index.js`). The container build is in [getting started](getting-started.md#container). The image sets `MCP_HOST=0.0.0.0` so the published port is reachable, and still requires `MCP_AUTH_TOKEN`.

| Setting | Value |
|---|---|
| Required environment | `MCP_AUTH_TOKEN` |
| Bind address | `MCP_HOST` (default `127.0.0.1`) and `MCP_PORT` (default `3000`) |
| MCP endpoint | `http://127.0.0.1:3000/mcp` |
| Client authentication | `Authorization: Bearer <MCP_AUTH_TOKEN>` on every request |

The default bind is loopback. A loopback bind accepts `Host` and `Origin` of `localhost`, `127.0.0.1`, and `[::1]`. A client that is not a browser, including a Grok bot, omits `Origin` and is accepted when the bearer token matches. A proxy in front of that loopback listener, such as Cloudflare, presents the public name instead. Set `MCP_ALLOWED_ORIGINS` to that origin, or to `*` to accept every `Host` and `Origin`:

```bash
export MCP_ALLOWED_ORIGINS="https://mcp.example.com"
# or, to accept every origin and host:
export MCP_ALLOWED_ORIGINS="*"
```

Listed names are accepted with any port, and the same hostname is accepted as `Host`. `*` still requires `Authorization: Bearer <MCP_AUTH_TOKEN>` on every request. Set `MCP_HOST` to an address the client can reach when the bot is on another machine, and keep the token on a trusted network or behind HTTPS. The token is read from the `Authorization` header.

A source build uses the same variables. `npm start` runs `node dist/index.js`.

## MCP Client Configurations

Start the server first, then point the client at its endpoint. Modern MCP extensions are negotiated; support for tools does not imply that a client supports tasks or interactive input. Keep `MCP_AUTH_TOKEN` in the client secret store. Do not commit it.

### Grok bot and other remote clients

Use the streamable HTTP endpoint and the bearer token:

```json
{
  "mcpServers": {
    "opencode": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

The bot sends that header on every request. Substitute the same value the server read from `MCP_AUTH_TOKEN`.

### Claude Desktop, Cursor, and Windsurf

Use the same URL entry in the client's MCP configuration. Set `OPENCODE_TOOL_PROFILE` on the server process when you want the smaller tool set.

- **Claude Desktop:** open the app's developer settings to edit its MCP configuration.
- **Cursor:** use the MCP settings UI or the project's `.cursor/mcp.json`; see [Cursor MCP documentation](https://cursor.com/docs/mcp).
- **Windsurf:** edit `~/.codeium/windsurf/mcp_config.json` through its MCP settings. See [Windsurf MCP documentation](https://docs.windsurf.com/windsurf/cascade/mcp).

### VS Code / GitHub Copilot

Use `.vscode/mcp.json` in the workspace, or run **MCP: Open User Configuration** for a user-level file. The key is `servers`:

```json
{
  "servers": {
    "opencode": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

See [VS Code MCP setup](https://code.visualstudio.com/docs/agent-customization/mcp-servers). Client-specific secret inputs can be used instead of committing credentials in JSON.

### Continue, Zed, Amazon Q, and Cline

Add a streamable HTTP MCP server whose URL is `http://127.0.0.1:3000/mcp` and whose request headers include `Authorization: Bearer <MCP_AUTH_TOKEN>`.

- **Continue:** see [Continue MCP configuration](https://docs.continue.dev/reference).
- **Zed:** see [Zed MCP configuration](https://zed.dev/docs/ai/mcp).
- **Amazon Q Developer:** see [Amazon Q configuration](https://docs.aws.amazon.com/amazonq/latest/qdeveloper-ug/mcp-ide.html).
- **Cline:** use Cline's MCP server settings and choose its HTTP server type.

## Required Input and Permissions

OpenCode can pause a session for permission or a question. Async observation reports `input_required`; it does not treat the pause as successful completion. Use the returned job ID with `opencode_job_input`, or use the lower-level tools:

| Tool | Purpose |
|---|---|
| `opencode_permission_list` | Inspect pending permission requests in a project |
| `opencode_session_permission` | Reply `once`, `always`, or `reject` |
| `opencode_question_list` | Inspect pending questions |
| `opencode_question_reply` | Provide selected answers |
| `opencode_question_reject` | Dismiss a pending question |

When supported by the client, job input can present an interactive request. These tools never silently approve permissions. Set a deliberate permission policy in the project's `opencode.json`; blanket `"permission": "allow"` is an optional policy choice, not a prerequisite for headless use.

## Server Lifecycle

Start a server explicitly:

```bash
opencode serve --hostname 127.0.0.1 --port 4096
```

Or share the TUI's server by starting it with `opencode --port 4096`. For custom flags, start OpenCode manually. `OPENCODE_SERVE_ARGS` is unsupported by the SDK launcher.

To opt in to a separate local child server, set `OPENCODE_AUTO_SERVE=true` in the opencode-mcp process environment. Automatic startup accepts loopback HTTP endpoints only and shuts down only the child it launched, when the opencode-mcp process exits. An existing external server remains running.

When other TUI instances are running, prefer a shared explicitly configured server. [Issue #18](https://github.com/AlaeddineMessadi/opencode-mcp/issues/18) reports hangs when a second server shares OpenCode storage; the underlying cause has not been confirmed. MCP does not scan processes to select a TUI.
