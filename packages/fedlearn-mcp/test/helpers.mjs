import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const serverEntry = path.resolve(here, "../dist/server.js");
const blockFetch = path.resolve(here, "block-fetch.mjs");

/** Spawn the stdio MCP server with an isolated temp store and `fetch` blocked. */
export async function startMcpServer(extraEnv = {}, prepare) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fedlearn-mcp-test-"));
  if (prepare) await prepare(tmpDir);
  const storePath = path.join(tmpDir, "store.json");
  const fetchMarker = path.join(tmpDir, "fetch-attempts.log");
  const child = spawn(process.execPath, ["--import", pathToFileURL(blockFetch).href, serverEntry], {
    cwd: tmpDir,
    env: {
      ...process.env,
      FEDLEARN_WORKSPACE_ROOT: tmpDir,
      FEDLEARN_LOCAL_STORE: storePath,
      FEDLEARN_FETCH_MARKER: fetchMarker,
      FEDLEARN_MCP_AGENT_LOG: "0",
      ...extraEnv
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  let nextId = 1;
  const pending = new Map();
  let buf = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request ${method} timed out. stderr=${stderr}`));
      }, 30_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${method}: ${JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fedlearn-test", version: "0.0.0" }
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  return {
    init,
    storePath,
    workspaceRoot: tmpDir,
    fetchMarker,
    listTools: () => request("tools/list", {}),
    async callTool(name, args) {
      const result = await request("tools/call", { name, arguments: args });
      return result.content.map((c) => c.text).join("\n");
    },
    fetchAttempts() {
      return fs.existsSync(fetchMarker) ? fs.readFileSync(fetchMarker, "utf-8") : "";
    },
    async close() {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
  };
}
