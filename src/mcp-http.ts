/**
 * Streamable HTTP entry. One endpoint serves modern (2026-07-28) and legacy
 * (2025) MCP. Tasks extension methods are answered here; every other message
 * goes to the SDK's streamable HTTP handler. This is not the legacy SSE
 * transport (no separate `/sse` route).
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import {
  createMcpHandler, DEFAULT_MAX_REQUEST_BODY_SIZE, hostHeaderValidationResponse, isJsonContentType,
  localhostAllowedHostnames, localhostAllowedOrigins, originValidationResponse,
  type JSONRPCMessage, type McpServerFactory, type Transport,
} from "@modelcontextprotocol/server";
import { JobService } from "./jobs.js";
import { TaskTransport, TASKS_EXTENSION } from "./task-transport.js";

export const MCP_ENDPOINT_PATH = "/mcp";
export const DEFAULT_MCP_HOST = "127.0.0.1";
export const DEFAULT_MCP_PORT = 3000;
const PROTOCOL_VERSION = "2026-07-28";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
/** Body fields the streamable HTTP `Mcp-Name` header must mirror. */
const NAME_FIELDS: Record<string, string> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
  "tasks/get": "taskId",
  "tasks/update": "taskId",
  "tasks/cancel": "taskId",
};

export function requiredAuthToken(env: NodeJS.ProcessEnv = process.env): string {
  const token = env.MCP_AUTH_TOKEN;
  if (!token) throw new Error("MCP_AUTH_TOKEN is required");
  return token;
}

export function readListenAddress(env: NodeJS.ProcessEnv = process.env): { host: string; port: number } {
  const host = env.MCP_HOST?.trim() || DEFAULT_MCP_HOST;
  const raw = env.MCP_PORT?.trim() || String(DEFAULT_MCP_PORT);
  if (!/^\d+$/.test(raw)) throw new Error("MCP_PORT must be an integer from 0 to 65535");
  const port = Number(raw);
  if (port > 65535) throw new Error("MCP_PORT must be an integer from 0 to 65535");
  return { host, port };
}

export function loopbackGuardsFor(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

/**
 * Host and Origin policy for a loopback bind. `any` accepts every value.
 * `list` always includes the localhost names plus the configured hostnames.
 */
export type AllowedOrigins =
  | { mode: "localhost" }
  | { mode: "any" }
  | { mode: "list"; hosts: string[]; origins: string[] };

/**
 * `MCP_ALLOWED_ORIGINS` is unset for localhost only, `*` for every origin and
 * host, or a comma-separated list of origins (`https://mcp.example.com`) and
 * hostnames. Listed names are accepted as both `Origin` and `Host`.
 */
export function readAllowedOrigins(env: NodeJS.ProcessEnv = process.env): AllowedOrigins {
  const raw = env.MCP_ALLOWED_ORIGINS?.trim() ?? "";
  if (!raw) return { mode: "localhost" };
  if (raw === "*") return { mode: "any" };
  const hosts = new Set(localhostAllowedHostnames());
  const origins = new Set(localhostAllowedOrigins());
  let configured = 0;
  for (const part of raw.split(",")) {
    const item = part.trim();
    if (!item) continue;
    if (item === "*") throw new Error("Set MCP_ALLOWED_ORIGINS=* on its own to allow every origin");
    const schemeWildcard = /^([a-z][a-z0-9+.-]*):\/\/\*$/i.exec(item);
    if (schemeWildcard) {
      const scheme = schemeWildcard[1].toLowerCase();
      if (scheme === "http" || scheme === "https") throw new Error("Set MCP_ALLOWED_ORIGINS=* to allow every website origin");
      origins.add(`${scheme}://*`);
      configured++;
      continue;
    }
    const hostname = hostnameFromAllowlistEntry(item);
    hosts.add(hostname);
    origins.add(hostname);
    configured++;
  }
  if (configured === 0) throw new Error("MCP_ALLOWED_ORIGINS has no origins");
  return { mode: "list", hosts: [...hosts], origins: [...origins] };
}

function hostnameFromAllowlistEntry(item: string): string {
  if (item.includes("://")) {
    let url: URL;
    try { url = new URL(item); }
    catch { throw new Error(`MCP_ALLOWED_ORIGINS entry is not an origin or hostname: ${item}`); }
    if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
      throw new Error(`MCP_ALLOWED_ORIGINS entry must be an origin or hostname: ${item}`);
    }
    if (!url.hostname) throw new Error(`MCP_ALLOWED_ORIGINS entry is not an origin or hostname: ${item}`);
    return bracketHostname(url.hostname);
  }
  const ipv6 = /^\[([^\]]+)\](?::\d+)?$/.exec(item);
  if (ipv6) {
    if (!ipv6[1].includes(":")) throw new Error(`MCP_ALLOWED_ORIGINS entry is not an origin or hostname: ${item}`);
    return bracketHostname(ipv6[1]);
  }
  const named = /^([^:/\s]+)(?::\d+)?$/.exec(item);
  if (!named) throw new Error(`MCP_ALLOWED_ORIGINS entry is not an origin or hostname: ${item}`);
  return bracketHostname(named[1]);
}

function bracketHostname(hostname: string): string {
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!bare || bare === "*") throw new Error(`MCP_ALLOWED_ORIGINS entry is not an origin or hostname: ${hostname}`);
  return bare.includes(":") ? `[${bare}]` : bare;
}

/** True when `Authorization` is `Bearer <expected>`. The comparison does not leak the secret through early return on length alone. */
export function bearerTokenMatches(header: string | null, expected: string): boolean {
  if (!expected) return false;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header ?? "");
  if (!match) return false;
  const provided = Buffer.from(match[1]);
  const actual = Buffer.from(expected);
  if (provided.length !== actual.length) {
    timingSafeEqual(actual, actual);
    return false;
  }
  return timingSafeEqual(provided, actual);
}

export interface McpHttpOptions {
  authToken: string;
  jobs: JobService;
  factory: McpServerFactory;
  /** Reject unexpected Host and Origin values. Enable on loopback binds. */
  loopbackGuards?: boolean;
  /** Which Host and Origin values a loopback bind accepts. Defaults to localhost. */
  allowedOrigins?: AllowedOrigins;
  onerror?: (error: Error) => void;
}

export function createMcpHttpHandler(options: McpHttpOptions): { fetch(request: Request): Promise<Response>; close(): Promise<void> } {
  const handler = createMcpHandler(options.factory, {
    legacy: "stateless",
    onerror: options.onerror,
  });
  const guards = hostOriginGuards(options);
  return {
    close: () => handler.close(),
    fetch: (request) => handleRequest(request, handler.fetch, options, guards),
  };
}

function hostOriginGuards(options: McpHttpOptions): { hosts: string[]; origins: string[] } | undefined {
  if (!options.loopbackGuards) return undefined;
  const policy = options.allowedOrigins ?? { mode: "localhost" as const };
  if (policy.mode === "any") return undefined;
  if (policy.mode === "localhost") return { hosts: localhostAllowedHostnames(), origins: localhostAllowedOrigins() };
  return { hosts: policy.hosts, origins: policy.origins };
}

async function handleRequest(
  request: Request,
  fetch: (request: Request) => Promise<Response>,
  options: McpHttpOptions,
  guards: { hosts: string[]; origins: string[] } | undefined,
): Promise<Response> {
  try {
    if (!bearerTokenMatches(request.headers.get("authorization"), options.authToken)) return unauthorized();
    if (guards) {
      const rejected = hostHeaderValidationResponse(request, guards.hosts) ?? originValidationResponse(request, guards.origins);
      if (rejected) return rejected;
    }
    const pathname = new URL(request.url).pathname;
    if (pathname !== MCP_ENDPOINT_PATH && pathname !== `${MCP_ENDPOINT_PATH}/`) return notFound();
    const declared = request.headers.get("content-length");
    if (declared && Number(declared) > DEFAULT_MAX_REQUEST_BODY_SIZE) return bodyTooLarge();
    if (request.method === "POST" && isJsonContentType(request.headers.get("content-type"))) {
      const taskResponse = await offerTask(request, options.jobs, options.onerror);
      if (taskResponse) return taskResponse;
    }
    return await fetch(request);
  } catch (error) {
    options.onerror?.(error instanceof Error ? error : new Error(String(error)));
    return internalError();
  }
}

export async function startMcpHttpServer(options: McpHttpOptions & { host: string; port: number }): Promise<{ url: string; close(): Promise<void> }> {
  const guards = options.loopbackGuards ?? loopbackGuardsFor(options.host);
  const handle = createMcpHttpHandler({ ...options, loopbackGuards: guards });
  const server = createServer((req, res) => {
    void writeHttp(req, res, options.host, handle.fetch, options.onerror);
  });
  // Tool calls can outlive Node's default 5-minute request cap. The client
  // and the tool decide how long to wait, as they did on the previous transport.
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => reject(error);
    server.once("error", fail);
    server.listen(options.port, options.host, () => {
      server.off("error", fail);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP server did not bind a TCP port");
  const advertised = address.address === "0.0.0.0" || address.address === "::" ? options.host : address.address;
  const url = `http://${formatHost(advertised)}:${address.port}${MCP_ENDPOINT_PATH}`;
  return {
    url,
    async close() {
      await handle.close();
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function formatHost(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

async function writeHttp(req: IncomingMessage, res: ServerResponse, host: string, handle: (request: Request) => Promise<Response>, onerror?: (error: Error) => void): Promise<void> {
  const controller = new AbortController();
  // `req` closes when its body has been read. Abort only if the client goes
  // away before the response is finished.
  const abort = () => { if (!res.writableFinished) controller.abort(); };
  res.on("close", abort);
  try {
    const body = await readBody(req);
    if (body === "too-large") {
      await writeResponse(res, bodyTooLarge());
      req.destroy();
      return;
    }
    const request = new Request(requestUrl(req, host), {
      method: req.method,
      headers: headersFrom(req),
      body: body ? new Uint8Array(body) : undefined,
      signal: controller.signal,
    });
    await writeResponse(res, await handle(request));
  } catch (error) {
    onerror?.(error instanceof Error ? error : new Error(String(error)));
    if (!res.headersSent) await writeResponse(res, internalError());
    else if (!res.writableEnded) res.end();
  } finally {
    res.off("close", abort);
  }
}

function requestUrl(req: IncomingMessage, host: string): string {
  const header = req.headers.host ?? formatHost(host);
  return new URL(req.url ?? MCP_ENDPOINT_PATH, `http://${header}`).href;
}

function headersFrom(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, value);
  }
  return headers;
}

function readBody(req: IncomingMessage): Promise<Buffer | undefined | "too-large"> {
  if (req.method === "GET" || req.method === "HEAD") {
    req.resume();
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > DEFAULT_MAX_REQUEST_BODY_SIZE) {
        settled = true;
        req.pause();
        resolve("too-large");
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(chunks.length ? Buffer.concat(chunks) : undefined));
    req.on("error", reject);
  });
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || res.destroyed) break;
      if (!res.write(Buffer.from(value))) await once(res, "drain");
    }
    if (!res.writableEnded) res.end();
  } catch (error) {
    if (!res.destroyed) res.destroy(error instanceof Error ? error : undefined);
  }
}

/**
 * Answer a Tasks-extension message when its streamable HTTP headers agree
 * with the body. A disagreement is left for the SDK so the client sees the
 * same header error as every other method. Returns undefined when the SDK
 * should serve the request.
 */
async function offerTask(request: Request, jobs: JobService, onerror?: (error: Error) => void): Promise<Response | undefined> {
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return undefined;
  }
  if (!isTaskMessage(body) || !headersAgree(request, body)) return undefined;
  const sent: JSONRPCMessage[] = [];
  const inner = {
    async start() {},
    async close() {},
    async send(message: JSONRPCMessage) { sent.push(message); },
  } as Transport;
  const transport = new TaskTransport(inner, jobs);
  const abort = () => { void transport.close(); };
  request.signal.addEventListener("abort", abort, { once: true });
  let outcome: JSONRPCMessage | undefined | "forward" = "forward";
  try {
    const handled = await transport.accept(body as JSONRPCMessage);
    outcome = handled ? sent[0] : "forward";
  } catch (error) {
    onerror?.(error instanceof Error ? error : new Error(String(error)));
    return internalError();
  } finally {
    request.signal.removeEventListener("abort", abort);
    await transport.close().catch(() => {});
  }
  if (outcome === "forward") return undefined;
  if (!outcome) return new Response(null, { status: 202 });
  return Response.json(outcome);
}

function isTaskMessage(value: unknown): value is { method: string; params?: Record<string, unknown> } {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("method" in value)) return false;
  const message = value as { method?: unknown; params?: { name?: unknown; _meta?: Record<string, unknown> } };
  if (typeof message.method !== "string") return false;
  if (message.method.startsWith("tasks/")) return true;
  if (message.method !== "tools/call" || message.params?.name !== "opencode_run") return false;
  const meta = message.params._meta;
  if (!meta || meta[VERSION_KEY] !== PROTOCOL_VERSION) return false;
  const capabilities = meta[CAPABILITIES_KEY];
  return !!capabilities && typeof capabilities === "object" && !Array.isArray(capabilities)
    && !!(capabilities as { extensions?: Record<string, unknown> }).extensions?.[TASKS_EXTENSION];
}

function headersAgree(request: Request, message: { method: string; params?: Record<string, unknown> }): boolean {
  const meta = message.params?._meta;
  const version = meta && typeof meta === "object" && !Array.isArray(meta)
    ? (meta as Record<string, unknown>)[VERSION_KEY] : undefined;
  if (version !== PROTOCOL_VERSION) return false;
  if (request.headers.get("mcp-protocol-version") !== PROTOCOL_VERSION) return false;
  if (request.headers.get("mcp-method") !== message.method) return false;
  const field = NAME_FIELDS[message.method];
  if (!field) return true;
  const bodyValue = message.params?.[field];
  if (typeof bodyValue !== "string") return true;
  const header = request.headers.get("mcp-name");
  if (header == null) return false;
  return decodeMcpName(header) === bodyValue;
}

function decodeMcpName(value: string): string | undefined {
  const trimmed = value.trim();
  if (!(trimmed.startsWith("=?base64?") && trimmed.endsWith("?="))) return trimmed;
  const encoded = trimmed.slice("=?base64?".length, -"?=".length);
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return undefined;
  return Buffer.from(encoded, "base64").toString("utf8");
}

function unauthorized(): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: "Unauthorized" }, id: null },
    { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
  );
}

function notFound(): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "Not found" }, id: null }, { status: 404 });
}

function bodyTooLarge(): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "Request body too large" }, id: null }, { status: 413 });
}

function internalError(): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }, { status: 500 });
}
