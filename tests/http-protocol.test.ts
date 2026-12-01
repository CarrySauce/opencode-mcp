import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawnMcp, stopMcp } from "./spawn-mcp.js";

const TOKEN = "fixture-mcp-token";
const metadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {
    extensions: { "io.modelcontextprotocol/tasks": {} }, elicitation: { form: {} },
  },
};
interface Session { id: string; messageID?: string; prompt?: string; state: "busy" | "idle"; complete?: boolean; }
let http: Server;
let root: string;
let env: Record<string, string>;
let sessions: Map<string, Session>;
let aborts: number;
let replies: number;
const children: ChildProcess[] = [];
const clients: LegacyClient[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "opencode-http-protocol-"));
  sessions = new Map(); aborts = 0; replies = 0;
  http = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : {};
    const path = new URL(req.url!, "http://fixture").pathname;
    const json = (value: unknown) => { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value)); };
    if (path === "/global/health") { json({ healthy: true, version: "fixture" }); return; }
    if (path === "/session" && req.method === "POST") {
      const session: Session = { id: `session_${sessions.size + 1}`, state: "idle" };
      sessions.set(session.id, session); json({ id: session.id }); return;
    }
    if (path === "/session/status") { json(Object.fromEntries([...sessions.values()].map((session) => [session.id, { type: session.state }]))); return; }
    if (path === "/question") { json([]); return; }
    if (path === "/permission") {
      json([...sessions.values()].filter((session) => session.prompt === "ask permission" && !session.complete).map((session) => ({
        id: `permission_${session.id}`, sessionID: session.id, permission: "edit", patterns: ["src/fixture.ts"], always: [], metadata: {},
      }))); return;
    }
    if (path.startsWith("/permission/") && path.endsWith("/reply")) {
      const session = sessions.get(path.split("/")[2].replace("permission_", ""))!;
      replies++; session.complete = true; session.state = "idle";
      json(true); return;
    }
    const session = sessions.get(path.split("/")[2]);
    if (!session) { res.writeHead(404, { "content-type": "application/json" }).end('{"error":"unknown fixture route"}'); return; }
    if (path.endsWith("/prompt_async")) {
      session.messageID = body.messageID; session.prompt = body.parts[0].text;
      session.complete = session.prompt !== "hold" && session.prompt !== "ask permission";
      session.state = session.complete ? "idle" : "busy";
      res.writeHead(204).end(); return;
    }
    if (path.endsWith("/abort")) { aborts++; session.state = "idle"; json(true); return; }
    if (path.endsWith("/message")) {
      const messages = session.messageID ? [{ info: { id: session.messageID, role: "user", time: { created: 1 } }, parts: [] }] : [];
      if (session.complete) messages.push({ info: {
        id: `assistant_${session.id}`, role: "assistant", parentID: session.messageID,
        time: { created: 2, completed: 3 }, finish: "stop", structured: { fixture: true },
      }, parts: [{ type: "text", text: "Fixture task completed." }] } as any);
      json(messages); return;
    }
    if (path.endsWith("/todo")) { json([]); return; }
    json({ id: session.id, title: "Fixture session", summary: { files: 0 } });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  Object.assign(env, { OPENCODE_BASE_URL: base, OPENCODE_AUTO_SERVE: "false", OPENCODE_TASK_STORE: root,
    OPENCODE_SERVER_USERNAME: "", OPENCODE_SERVER_PASSWORD: "", OPENCODE_TOOL_PROFILE: "full",
    OPENCODE_DEFAULT_PROVIDER: "fixture", OPENCODE_DEFAULT_MODEL: "fixture",
    MCP_AUTH_TOKEN: TOKEN, MCP_HOST: "127.0.0.1", MCP_PORT: "0" });
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const child of children.splice(0)) await stopMcp(child);
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

function parseBody(contentType: string | null, text: string): any {
  if (contentType?.includes("text/event-stream")) {
    const data = [...text.matchAll(/^data: ?(.*)$/gm)].map((match) => match[1]).filter((line) => line.length > 0);
    const messages = data.map((line) => JSON.parse(line));
    return messages.find((message) => message.id !== undefined) ?? messages.at(-1);
  }
  return JSON.parse(text);
}

async function open() {
  const started = await spawnMcp(env);
  children.push(started.child);
  return {
    async request(method: string, params: Record<string, unknown> = {}, meta: Record<string, unknown> = metadata) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      };
      const version = meta["io.modelcontextprotocol/protocolVersion"];
      if (typeof version === "string") {
        headers["mcp-protocol-version"] = version;
        headers["mcp-method"] = method;
        const name = params.name ?? params.taskId;
        if (typeof name === "string") headers["mcp-name"] = name;
      }
      const response = await fetch(started.url, {
        method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
      });
      const text = await response.text();
      const message = parseBody(response.headers.get("content-type"), text);
      if (message?.error) return message;
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 400)}`);
      return message;
    },
    async close() { await stopMcp(started.child); },
  };
}

describe("July 2026 streamable HTTP interoperability", () => {
  it("serves stateless discovery and a durable task result with a reconnect", async () => {
    const first = await open();
    const list = await first.request("tools/list");
    expect(list.error).toBeUndefined();
    const run = list.result.tools.find((tool: any) => tool.name === "opencode_run");
    expect(run).toBeDefined();
    expect(run.outputSchema).toBeDefined();
    expect(list.result.tools.every((tool: any) => tool.annotations)).toBe(true);
    const started = await first.request("tools/call", { name: "opencode_run", arguments: { prompt: "complete fixture" } });
    expect(started.error).toBeUndefined();
    expect(started.result).toMatchObject({ resultType: "task", status: "working", taskId: expect.any(String) });
    await first.close();
    const second = await open();
    const get = await second.request("tasks/get", { taskId: started.result.taskId });
    expect(get.error).toBeUndefined();
    expect(get.result).toMatchObject({ resultType: "complete", status: "completed", result: { resultType: "complete", structuredContent: { result: { fixture: true } } } });
    expect(sessions.size).toBe(1);
  });

  it("reports input_required, accepts explicit permission input, and completes", async () => {
    const connection = await open();
    const started = await connection.request("tools/call", { name: "opencode_run", arguments: { prompt: "ask permission" } });
    expect(started.error).toBeUndefined();
    const taskId = started.result.taskId;
    const get = await connection.request("tasks/get", { taskId });
    expect(get.result.status).toBe("input_required");
    const key = Object.keys(get.result.inputRequests)[0];
    expect(key).toBe("permission:permission_session_1");
    expect(replies).toBe(0);
    const updated = await connection.request("tasks/update", { taskId, inputResponses: {
      [key]: { action: "accept", content: { decision: "once" } },
    } });
    expect(updated.error).toBeUndefined();
    expect(updated.result.resultType).toBe("complete");
    expect(replies).toBe(1);
    expect((await connection.request("tasks/get", { taskId })).result.status).toBe("completed");
  });

  it("round-trips explicit input forms through the SDK core tool handler", async () => {
    const connection = await open();
    const started = await connection.request("tools/call", { name: "opencode_fire", arguments: { prompt: "ask permission" } });
    expect(started.error).toBeUndefined();
    const jobId = started.result.structuredContent.jobId;
    const form = await connection.request("tools/call", { name: "opencode_job_input", arguments: { jobId } });
    expect(form.error).toBeUndefined();
    expect(form.result.resultType).toBe("input_required");
    const key = Object.keys(form.result.inputRequests)[0];
    expect(replies).toBe(0);
    const finished = await connection.request("tools/call", { name: "opencode_job_input", arguments: { jobId },
      inputResponses: { [key]: { action: "accept", content: { decision: "once" } } } });
    expect(finished.error).toBeUndefined();
    expect(finished.result.structuredContent).toMatchObject({ status: "completed", isError: false });
    expect(replies).toBe(1);
  });

  it("deduplicates the same permission response across two bridge processes", async () => {
    const first = await open();
    const second = await open();
    const started = await first.request("tools/call", { name: "opencode_run", arguments: { prompt: "ask permission" } });
    const taskId = started.result.taskId;
    const get = await first.request("tasks/get", { taskId });
    const key = Object.keys(get.result.inputRequests)[0];
    const params = { taskId, inputResponses: { [key]: { action: "accept", content: { decision: "once" } } } };
    const results = await Promise.all([first.request("tasks/update", params), second.request("tasks/update", params)]);
    for (const result of results) expect(result.error).toBeUndefined();
    expect(replies).toBe(1);
  });

  it("cancels remote work only through an explicit Tasks cancel", async () => {
    const connection = await open();
    const started = await connection.request("tools/call", { name: "opencode_run", arguments: { prompt: "hold" } });
    expect(started.error).toBeUndefined();
    const taskId = started.result.taskId;
    expect((await connection.request("tasks/get", { taskId })).result.status).toBe("working");
    expect(aborts).toBe(0);
    expect((await connection.request("tasks/cancel", { taskId })).error).toBeUndefined();
    expect((await connection.request("tasks/get", { taskId })).result.status).toBe("cancelled");
    expect(aborts).toBe(1);
  });

  it("requires explicit Tasks capability and rejects invalid task arguments", async () => {
    const connection = await open();
    const noTasks = { ...metadata, "io.modelcontextprotocol/clientCapabilities": {} };
    const unsupported = await connection.request("tasks/get", { taskId: "fixture" }, noTasks);
    expect(unsupported.error?.code).toBe(-32021);
    const invalid = await connection.request("tools/call", { name: "opencode_run", arguments: { prompt: "" } });
    expect(invalid.error?.code).toBe(-32602);
    expect(sessions.size).toBe(0);
  });

  it("does not run a task when the streamable HTTP name header is missing", async () => {
    const started = await spawnMcp(env);
    children.push(started.child);
    const response = await fetch(started.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "opencode_run", arguments: { prompt: "complete fixture" }, _meta: metadata,
      } }),
    });
    expect(response.status).toBe(400);
    expect(sessions.size).toBe(0);
  });

  it("rejects a task call that omits the bearer token before any OpenCode session exists", async () => {
    const started = await spawnMcp(env);
    children.push(started.child);
    const response = await fetch(started.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "opencode_run" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "opencode_run", arguments: { prompt: "complete fixture" }, _meta: metadata,
      } }),
    });
    expect(response.status).toBe(401);
    expect(sessions.size).toBe(0);
  });

  it("retains legacy SDK client handshake, discovery, fire and structured get", async () => {
    const started = await spawnMcp(env);
    children.push(started.child);
    const legacy = new LegacyClient({ name: "fixture-v1", version: "1.0.0" });
    clients.push(legacy);
    await legacy.connect(new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    }));
    const catalog = await legacy.listTools();
    expect(catalog.tools.some((tool) => tool.name === "opencode_fire")).toBe(true);
    const fired = await legacy.callTool({ name: "opencode_fire", arguments: { prompt: "complete fixture" } });
    expect(fired.isError).not.toBe(true);
    const jobId = (fired.structuredContent as any).jobId;
    expect(jobId).toMatch(/^job_/);
    const finished = await legacy.callTool({ name: "opencode_job_get", arguments: { jobId } });
    expect(finished.isError).not.toBe(true);
    expect(finished.structuredContent).toMatchObject({ status: "completed", result: { fixture: true } });
  });
});
