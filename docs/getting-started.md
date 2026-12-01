# Getting Started

## Prerequisites

- Node.js **22 or newer** for version 3.0.0 and later.
- [OpenCode](https://opencode.ai/docs/) installed and a provider configured for model calls.
- An MCP client that can connect to a streamable HTTP server.

These instructions cover version 3.1.0. Review the [migration notes](../CHANGELOG.md#300---2026-09-16) when upgrading from 2.x.

## 1. Start OpenCode

From your project directory:

```bash
opencode serve --hostname 127.0.0.1 --port 4096
```

Alternatively, share your TUI's server by starting it with `opencode --port 4096`. Automatic startup is disabled by default. Opt in with `OPENCODE_AUTO_SERVE=true` only when you want a separate child server.

## 2. Start opencode-mcp

`MCP_AUTH_TOKEN` is required. The server binds `127.0.0.1:3000` unless `MCP_HOST` and `MCP_PORT` say otherwise, and the MCP endpoint is `http://127.0.0.1:3000/mcp`. A loopback bind accepts a local `Host` and `Origin`. When a proxy such as Cloudflare presents a public name, set `MCP_ALLOWED_ORIGINS` to that origin or to `*`. The process keeps running until it receives SIGINT or SIGTERM.

### From this repository and branch

Node.js 22 or newer installs the branch, builds it, and starts the server:

```bash
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
export OPENCODE_BASE_URL="http://127.0.0.1:4096"
npx -y "github:CarrySauce/opencode-mcp#cursor/streamable-http-auth-c867"
```

After the branch is merged, replace the ref with `#main`.

### From a checkout

```bash
npm ci
npm run build
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
export OPENCODE_BASE_URL="http://127.0.0.1:4096"
npm start
```

Bun in the same checkout uses `bun install`, `bun run build`, then `bun dist/index.js` with those environment variables. Restart the process after rebuilding.

### Container

The image builds this repository with Node 22 and listens on `0.0.0.0:3000` so a published port reaches it. `MCP_AUTH_TOKEN` is still required. Point `OPENCODE_BASE_URL` at OpenCode; inside the container, `127.0.0.1` is the container itself.

```bash
docker build -t opencode-mcp .
docker run --rm -p 3000:3000 \
  -e MCP_AUTH_TOKEN \
  -e OPENCODE_BASE_URL="http://host.docker.internal:4096" \
  -e MCP_ALLOWED_ORIGINS="*" \
  opencode-mcp
```

On Linux, add `--add-host=host.docker.internal:host-gateway` when OpenCode is on the host. Set `MCP_HOST=127.0.0.1` when the proxy shares the container network namespace and should connect over loopback.

## 3. Connect a client

Send `Authorization: Bearer <MCP_AUTH_TOKEN>` on every request to the endpoint URL. A Grok bot uses that same URL and header. Other clients have different configuration shapes; follow the [client configuration guide](configuration.md).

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

## 4. Verify Setup and Choose a Model

Ask your client to:

1. Call `opencode_setup` to inspect server health and configured providers.
2. Call `opencode_provider_models` for a configured provider.
3. Call `opencode_context` with the absolute project `directory`.
4. Pass the selected `providerID` and `modelID` when asking a question.

You can instead set both `OPENCODE_DEFAULT_PROVIDER` and `OPENCODE_DEFAULT_MODEL` in the MCP server's environment.

## 5. Start Work

Use `opencode_ask` for a quick question. For longer coding work, use `opencode_fire` and save its returned job/session identifiers. Check progress with `opencode_check`, or wait with `opencode_wait`.

If the state is `input_required`, inspect the pending permission or question and respond explicitly. A timeout means the observation period ended; continue monitoring instead of submitting the same task again. Once complete, use `opencode_review_changes` to inspect the result.

See [examples](examples.md) for task recovery, structured output, and independent projects.

## Troubleshooting

### Connection refused

Start OpenCode on the configured port and check `OPENCODE_BASE_URL`. For opt-in auto-start, verify `opencode` is on the MCP process's PATH using `command -v opencode` on macOS/Linux or `Get-Command opencode` in PowerShell.

### Unauthorized

A request to opencode-mcp without `Authorization: Bearer <MCP_AUTH_TOKEN>`, or with a different token, is rejected. Set `MCP_AUTH_TOKEN` before starting the server and send that exact value from the client.

Configure matching `OPENCODE_SERVER_USERNAME` and `OPENCODE_SERVER_PASSWORD` values on the OpenCode server and MCP process when OpenCode itself requires HTTP authentication. The username defaults to `opencode`. Do not place credentials in shared project configuration.

### Tools missing

Restart the MCP connection after editing settings. Check the client's MCP logs and verify Node.js 22 or newer is available to the client. If `OPENCODE_TOOL_PROFILE=essential`, specialist tools are intentionally omitted; select `full` when needed.

### Work stopped after closing the client

Closing the MCP client does not stop this server. Jobs persist metadata, and OpenCode must remain running to execute work. An auto-started OpenCode child closes when the opencode-mcp process exits. Use an externally managed OpenCode server for work that must survive that exit.

### Task never reports completion

Check its current state and pending input. Use `opencode_job_list` to rediscover tracked work after reconnecting. A server/network error or `unknown` state is not a reason to submit the same prompt again without checking its existing session.
