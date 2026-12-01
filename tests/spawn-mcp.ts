import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

export const mcpExecutable = fileURLToPath(new URL("../dist/index.js", import.meta.url));

/** Start the built server and resolve once it prints its streamable HTTP URL. */
export async function spawnMcp(env: Record<string, string | undefined>): Promise<{ child: ChildProcess; url: string; log: () => string }> {
  const child = spawn(process.execPath, [mcpExecutable], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let log = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP server did not listen: ${log.slice(-800)}`)), 8000);
    child.stderr!.on("data", (chunk) => {
      log += chunk;
      const match = log.match(/listening on (http:\/\/\S+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[1]);
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`MCP server exited (${code}): ${log.slice(-800)}`)); });
  });
  return { child, url, log: () => log };
}

export async function stopMcp(child: ChildProcess | undefined): Promise<void> {
  if (!child || (child.exitCode !== null && child.signalCode === null) || child.signalCode !== null) return;
  if (child.exitCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}
