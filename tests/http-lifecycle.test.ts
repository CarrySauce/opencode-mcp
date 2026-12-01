import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mcpExecutable, spawnMcp, stopMcp } from "./spawn-mcp.js";

describe("MCP HTTP process lifecycle", () => {
  let http: Server | undefined;
  let child: ChildProcess | undefined;
  afterEach(async () => {
    await stopMcp(child);
    child = undefined;
    if (http) {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http!.close(() => resolve()));
      http = undefined;
    }
  });

  async function fixture(healthy: boolean): Promise<string> {
    http = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ healthy, version: "fixture" }));
    });
    await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  }

  it("refuses to start when MCP_AUTH_TOKEN is missing", async () => {
    const baseUrl = await fixture(true);
    child = spawn(process.execPath, [mcpExecutable], {
      env: { ...process.env, OPENCODE_BASE_URL: baseUrl, OPENCODE_AUTO_SERVE: "false", MCP_AUTH_TOKEN: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let log = "";
    child.stderr!.on("data", (chunk) => { log += chunk; });
    const [code] = await once(child, "exit");
    expect(code).toBe(1);
    expect(log).toContain("MCP_AUTH_TOKEN");
    expect(log).not.toMatch(/listening on/);
    expect((await fetch(baseUrl + "/global/health")).ok).toBe(true);
  });

  it.each([true, false])("keeps serving after stdin closes and leaves the OpenCode server up (healthy = %s)", async (healthy) => {
    const baseUrl = await fixture(healthy);
    const started = await spawnMcp({
      OPENCODE_BASE_URL: baseUrl, OPENCODE_AUTO_SERVE: "false", MCP_AUTH_TOKEN: "fixture-mcp-token",
      MCP_HOST: "127.0.0.1", MCP_PORT: "0",
    });
    child = started.child;
    child.stdin!.end();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(child.exitCode).toBeNull();
    const anonymous = await fetch(started.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    expect(anonymous.status).toBe(401);
    expect(started.log()).not.toContain("fixture-mcp-token");
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const [code] = await exited;
    expect(code).toBe(0);
    expect((await fetch(baseUrl + "/global/health")).ok).toBe(true);
  });
});
