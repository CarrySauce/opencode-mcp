import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { OpenCodeClient } from "../src/client.js";
import { JobService } from "../src/jobs.js";
import {
  MCP_ENDPOINT_PATH, bearerTokenMatches, createMcpHttpHandler, loopbackGuardsFor, readAllowedOrigins,
  readListenAddress, requiredAuthToken, startMcpHttpServer, DEFAULT_MCP_HOST, DEFAULT_MCP_PORT,
} from "../src/mcp-http.js";

const TOKEN = "fixture-mcp-token";
const jobs = new JobService(new OpenCodeClient({ baseUrl: "http://127.0.0.1:9" }), { storeRoot: null });
const servers: Array<{ close(): Promise<void> }> = [];

function handler(loopbackGuards = true, allowedOrigins = readAllowedOrigins({})) {
  return createMcpHttpHandler({
    authToken: TOKEN, jobs, loopbackGuards, allowedOrigins,
    factory: () => new McpServer({ name: "opencode-mcp", version: "3.1.0" }),
  });
}

function request(path: string, headers: Record<string, string> = {}, body?: unknown): Request {
  return new Request(`http://127.0.0.1:3000${path}`, {
    method: body === undefined && !path.includes("?") ? "GET" : "POST",
    headers: { host: "127.0.0.1:3000", ...headers, ...(body === undefined ? {} : { "content-type": "application/json", accept: "application/json, text/event-stream" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function rpcBody(response: Response): Promise<any> {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = [...text.matchAll(/^data: ?(.*)$/gm)].map((match) => match[1]).filter(Boolean);
    return JSON.parse(data.at(-1)!);
  }
  return text ? JSON.parse(text) : undefined;
}

const initialize = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } },
};

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

describe("shared bearer token", () => {
  it("rejects a missing, empty, or non-bearer credential", () => {
    expect(bearerTokenMatches(null, TOKEN)).toBe(false);
    expect(bearerTokenMatches("Bearer", TOKEN)).toBe(false);
    expect(bearerTokenMatches("Basic " + Buffer.from("a:b").toString("base64"), TOKEN)).toBe(false);
    expect(bearerTokenMatches(`Bearer ${TOKEN} extra`, TOKEN)).toBe(false);
    expect(bearerTokenMatches("Bearer wrong-token", TOKEN)).toBe(false);
    expect(bearerTokenMatches(`Bearer ${TOKEN}`, "")).toBe(false);
  });

  it("accepts the exact bearer token with a case-insensitive scheme", () => {
    expect(bearerTokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(bearerTokenMatches(`bearer ${TOKEN}`, TOKEN)).toBe(true);
  });

  it("requires MCP_AUTH_TOKEN and defaults the listen address", () => {
    expect(() => requiredAuthToken({})).toThrow("MCP_AUTH_TOKEN");
    expect(() => requiredAuthToken({ MCP_AUTH_TOKEN: "" })).toThrow("MCP_AUTH_TOKEN");
    expect(requiredAuthToken({ MCP_AUTH_TOKEN: TOKEN })).toBe(TOKEN);
    expect(readListenAddress({})).toEqual({ host: DEFAULT_MCP_HOST, port: DEFAULT_MCP_PORT });
    expect(readListenAddress({ MCP_HOST: "0.0.0.0", MCP_PORT: "8080" })).toEqual({ host: "0.0.0.0", port: 8080 });
    expect(() => readListenAddress({ MCP_PORT: "nope" })).toThrow("MCP_PORT");
    expect(() => readListenAddress({ MCP_PORT: "70000" })).toThrow("MCP_PORT");
    expect(loopbackGuardsFor("127.0.0.1")).toBe(true);
    expect(loopbackGuardsFor("localhost")).toBe(true);
    expect(loopbackGuardsFor("[::1]")).toBe(true);
    expect(loopbackGuardsFor("0.0.0.0")).toBe(false);
  });

  it("reads MCP_ALLOWED_ORIGINS as localhost, every origin, or a hostname list", () => {
    expect(readAllowedOrigins({})).toEqual({ mode: "localhost" });
    expect(readAllowedOrigins({ MCP_ALLOWED_ORIGINS: "  *  " })).toEqual({ mode: "any" });
    expect(readAllowedOrigins({ MCP_ALLOWED_ORIGINS: "https://MCP.Example.com:8443, tunnel.example" })).toEqual({
      mode: "list",
      hosts: ["localhost", "127.0.0.1", "[::1]", "mcp.example.com", "tunnel.example"],
      origins: ["localhost", "127.0.0.1", "[::1]", "mcp.example.com", "tunnel.example"],
    });
    expect(() => readAllowedOrigins({ MCP_ALLOWED_ORIGINS: "https://mcp.example.com/path" })).toThrow("MCP_ALLOWED_ORIGINS");
    expect(() => readAllowedOrigins({ MCP_ALLOWED_ORIGINS: "http://*" })).toThrow("MCP_ALLOWED_ORIGINS=*");
    expect(() => readAllowedOrigins({ MCP_ALLOWED_ORIGINS: "," })).toThrow("MCP_ALLOWED_ORIGINS");
  });
});

describe("streamable HTTP authentication", () => {
  it("returns the same 401 for a missing token and a wrong token", async () => {
    const app = handler();
    const missing = await app.fetch(request(MCP_ENDPOINT_PATH, {}, initialize));
    const wrong = await app.fetch(request(MCP_ENDPOINT_PATH, { authorization: "Bearer wrong-token" }, initialize));
    const missingBody = await missing.json();
    const wrongBody = await wrong.json();
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toMatch(/Bearer/i);
    expect(missingBody).toEqual(wrongBody);
    expect(JSON.stringify(missingBody)).not.toContain(TOKEN);
  });

  it("does not accept the token from the query string", async () => {
    const response = await handler().fetch(request(`${MCP_ENDPOINT_PATH}?access_token=${TOKEN}`));
    expect(response.status).toBe(401);
  });

  it("protects every path, including ones that are not the MCP endpoint", async () => {
    const response = await handler().fetch(request("/sse"));
    expect(response.status).toBe(401);
  });

  it("serves initialize on /mcp and does not expose a legacy SSE route", async () => {
    const app = handler();
    const opened = await app.fetch(request(MCP_ENDPOINT_PATH, { authorization: `Bearer ${TOKEN}` }, initialize));
    expect(opened.status).toBe(200);
    expect((await rpcBody(opened)).result.serverInfo).toMatchObject({ name: "opencode-mcp" });
    const sse = await app.fetch(request("/sse", { authorization: `Bearer ${TOKEN}` }));
    expect(sse.status).toBe(404);
    const listen = await app.fetch(request(MCP_ENDPOINT_PATH, { authorization: `Bearer ${TOKEN}`, accept: "text/event-stream" }));
    expect(listen.status).toBe(405);
  });

  it("rejects a foreign Host or Origin on a loopback bind after the token check", async () => {
    const app = handler(true);
    const anonymous = await app.fetch(new Request("http://evil.example/mcp", { headers: { host: "evil.example" } }));
    expect(anonymous.status).toBe(401);
    const rebound = await app.fetch(new Request("http://evil.example/mcp", {
      method: "POST",
      headers: { host: "evil.example", authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(initialize),
    }));
    expect(rebound.status).toBe(403);
    const crossSite = await app.fetch(new Request("http://127.0.0.1:3000/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3000", origin: "http://evil.example", authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json", accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(initialize),
    }));
    expect(crossSite.status).toBe(403);
  });

  it("allows a non-browser client that omits Origin", async () => {
    const response = await handler().fetch(request(MCP_ENDPOINT_PATH, { authorization: `Bearer ${TOKEN}` }, initialize));
    expect(response.status).toBe(200);
  });

  it("accepts a configured public origin and host on a loopback bind", async () => {
    const app = handler(true, readAllowedOrigins({ MCP_ALLOWED_ORIGINS: "https://mcp.example.com" }));
    const proxied = await app.fetch(new Request("http://127.0.0.1:3000/mcp", {
      method: "POST",
      headers: {
        host: "mcp.example.com", origin: "https://mcp.example.com", authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json", accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(initialize),
    }));
    expect(proxied.status).toBe(200);
    const other = await app.fetch(new Request("http://127.0.0.1:3000/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3000", origin: "https://evil.example", authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json", accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(initialize),
    }));
    expect(other.status).toBe(403);
  });

  it("accepts every origin when MCP_ALLOWED_ORIGINS is * and still requires the token", async () => {
    const app = handler(true, readAllowedOrigins({ MCP_ALLOWED_ORIGINS: "*" }));
    const anonymous = await app.fetch(new Request("http://mcp.example.com/mcp", {
      method: "POST",
      headers: { host: "mcp.example.com", origin: "https://mcp.example.com", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(initialize),
    }));
    expect(anonymous.status).toBe(401);
    const opened = await app.fetch(new Request("http://mcp.example.com/mcp", {
      method: "POST",
      headers: {
        host: "mcp.example.com", origin: "https://mcp.example.com", authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json", accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(initialize),
    }));
    expect(opened.status).toBe(200);
  });
});

describe("listening streamable HTTP server", () => {
  it("requires the bearer token on the bound endpoint", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1", port: 0, authToken: TOKEN, jobs,
      factory: () => new McpServer({ name: "opencode-mcp", version: "3.1.0" }),
    });
    servers.push(server);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const anonymous = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(initialize) });
    expect(anonymous.status).toBe(401);
    const opened = await fetch(server.url, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(initialize),
    });
    expect(opened.status).toBe(200);
    expect((await rpcBody(opened)).result.protocolVersion).toBe("2025-06-18");
  });
});
