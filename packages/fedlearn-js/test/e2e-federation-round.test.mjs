import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Temp storage only; loopback server only.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fedlearn-e2e-fed-"));
process.env.FEDLEARN_LOCAL_STORE = path.join(tmpDir, "store.json");

const { LocalAdapter, PlaintextDpFederationClient, FederationHttpError, l2Norm } = await import(
  "../dist/index.js"
);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

function resolveServerBinaryPath() {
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

async function spawnLoopbackServer() {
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

const DP = { clipNorm: 0.01, noiseMultiplier: 1.0 };

const CHATS = {
  "fed-alice": [
    { input: "How do I reset my password?", output: "Open Settings, choose Security, then Reset password." },
    { input: "Remind me how to export my data", output: "Go to Account, press Export, and pick JSON." }
  ],
  "fed-bob": [
    { input: "Summarise the quarterly report", output: "Revenue grew 8 percent and costs stayed flat." },
    { input: "Draft a polite follow up email", output: "Hi there, just checking in on the proposal." }
  ],
  "fed-carol": [
    { input: "Explain federated learning simply", output: "Phones train locally and share only noisy updates." }
  ]
};

test("E2E raw chat -> Candle LoRA -> DP -> plaintext /round/* -> global delta -> client weights", async () => {
  const srv = await spawnLoopbackServer();
  try {
    const client = new PlaintextDpFederationClient();
    assert.equal(client.secureAggregation, false);

    const devices = {};
    for (const id of Object.keys(CHATS)) {
      devices[id] = await LocalAdapter.load(id);
    }

    // Server rejects submissions that are not part of the lifecycle (never a silent 200).
    await assert.rejects(
      () => client.register(srv.serverUrl, "fed-alice"),
      (err) => err instanceof FederationHttpError && err.status === 409
    );

    const started = await client.startRound(srv.serverUrl);
    assert.equal(started.state, "Registering");
    assert.equal(started.secureAggregation, false);

    for (const id of Object.keys(devices)) {
      const reg = await client.register(srv.serverUrl, id);
      assert.equal(reg.ok, true);
    }
    const collecting = await client.beginCollection(srv.serverUrl);
    assert.equal(collecting.state, "Collecting");
    assert.equal(collecting.participantCount, 3);

    // Unregistered device is rejected with 400.
    await assert.rejects(
      () => client.submitUpdate(srv.serverUrl, "fed-mallory", new Float32Array(32768).fill(0.1)),
      (err) => err instanceof FederationHttpError && err.status === 400
    );

    const before = {};
    const prepared = {};
    for (const [id, adapter] of Object.entries(devices)) {
      before[id] = await adapter.getFlatWeights();
      prepared[id] = await client.prepareChatUpdate(adapter, CHATS[id], DP);
      assert.equal(prepared[id].dpUpdate.length, before[id].length);
      assert.ok(prepared[id].consumedEpsilon > 0 && prepared[id].consumedEpsilon <= 8);
      assert.ok(prepared[id].remainingEpsilon < 8);
      assert.ok(l2Norm(prepared[id].dpUpdate) > 0);
    }

    // Wrong-dimension update is rejected with 400 once a real one is in.
    const first = Object.keys(devices)[0];
    const sub1 = await client.submitUpdate(srv.serverUrl, first, prepared[first].dpUpdate, DP.clipNorm);
    assert.equal(sub1.submissionCount, 1);
    await assert.rejects(
      () => client.submitUpdate(srv.serverUrl, "fed-bob", new Float32Array(10).fill(0.1)),
      (err) => err instanceof FederationHttpError && err.status === 400
    );
    for (const id of Object.keys(devices).slice(1)) {
      await client.submitUpdate(srv.serverUrl, id, prepared[id].dpUpdate, DP.clipNorm);
    }

    const agg = await client.aggregate(srv.serverUrl);
    assert.equal(agg.secureAggregation, false);
    assert.equal(agg.aggregationMode, "plaintext_dp");
    assert.equal(agg.state, "Complete");
    assert.ok(agg.submissionCount > 0);
    assert.equal(agg.submissionCount, 3);
    assert.equal(agg.aggregate.length, before[first].length);
    assert.ok(l2Norm(agg.aggregate) > 0, "aggregated delta is non-zero");

    // Result endpoint serves the same cached aggregate.
    const fetched = await client.fetchResult(srv.serverUrl);
    assert.equal(fetched.secureAggregation, false);
    assert.deepEqual(Array.from(fetched.aggregate), Array.from(agg.aggregate));

    // Equal trust scores -> aggregate is the plain mean of the three DP updates.
    for (let i = 0; i < agg.aggregate.length; i += 977) {
      const mean = (prepared["fed-alice"].dpUpdate[i] + prepared["fed-bob"].dpUpdate[i] + prepared["fed-carol"].dpUpdate[i]) / 3;
      assert.ok(Math.abs(agg.aggregate[i] - mean) < 1e-4, `index ${i}: ${agg.aggregate[i]} vs ${mean}`);
    }

    // Roundtrip: apply the global delta and persist; weights move by exactly the aggregate.
    for (const [id, adapter] of Object.entries(devices)) {
      const trained = await adapter.getFlatWeights();
      await client.applyGlobalDelta(adapter, fetched.aggregate);
      const after = await adapter.getFlatWeights();
      let maxErr = 0;
      for (let i = 0; i < after.length; i += 1) {
        maxErr = Math.max(maxErr, Math.abs(after[i] - (trained[i] + fetched.aggregate[i])));
      }
      assert.ok(maxErr < 1e-4, `${id}: roundtrip error ${maxErr}`);

      const reloaded = await LocalAdapter.load(id);
      const persisted = await reloaded.getFlatWeights();
      assert.deepEqual(Array.from(persisted), Array.from(after), `${id}: checkpoint persisted`);
      assert.notDeepEqual(Array.from(after), Array.from(before[id]));
    }

    // The round is complete: new submissions are state errors.
    await assert.rejects(
      () => client.submitUpdate(srv.serverUrl, first, prepared[first].dpUpdate),
      (err) => err instanceof FederationHttpError && err.status === 409
    );
  } finally {
    await srv.close();
  }
});
