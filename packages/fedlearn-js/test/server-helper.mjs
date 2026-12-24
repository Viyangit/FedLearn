import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(__dirname, "../../..");

export function resolveServerBinaryPath() {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [];
  if (process.env.FEDLEARN_SERVER_BIN) candidates.push(process.env.FEDLEARN_SERVER_BIN);
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(path.join(process.env.CARGO_TARGET_DIR, "debug", `fedlearn-server${ext}`));
  }
  candidates.push(path.join(repoRoot, "target", "debug", `fedlearn-server${ext}`));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Could not find compiled fedlearn-server binary; checked: ${candidates.join(", ")}`);
}

/** Spawn `fedlearn-server` on an ephemeral loopback port (`127.0.0.1:0`). */
export async function spawnLoopbackServer() {
  const child = spawn(resolveServerBinaryPath(), [], {
    cwd: repoRoot,
    env: { ...process.env, FEDLEARN_SERVER_ADDR: "127.0.0.1:0" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const serverUrl = await new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out waiting for fedlearn-server. stderr=${err}`));
    }, 15_000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      const m = out.match(/FEDLEARN_LISTENING_ADDR=([^\r\n]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(`http://${m[1].trim()}`);
      }
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`fedlearn-server exited early (${code}): ${err}`));
    });
  });
  return {
    serverUrl,
    async close() {
      if (!child.killed) {
        child.kill();
        await new Promise((r) => child.once("exit", r));
      }
    }
  };
}

export async function postServer(serverUrl, route, body) {
  const res = await fetch(`${serverUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`POST ${route} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}
