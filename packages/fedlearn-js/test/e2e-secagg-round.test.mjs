import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SecAggFederationClient,
  deriveChatDpUpdate,
  expandFpMask
} from "../dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

function resolveServerBinaryPath() {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [];
  if (process.env.FEDLEARN_SERVER_BIN) {
    candidates.push(process.env.FEDLEARN_SERVER_BIN);
  }
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(path.join(process.env.CARGO_TARGET_DIR, "debug", `fedlearn-server${ext}`));
  }
  candidates.push(path.join(repoRoot, "target", "debug", `fedlearn-server${ext}`));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not find compiled fedlearn-server binary; checked: ${candidates.join(", ")}`
  );
}

async function spawnLoopbackServer() {
  const binPath = resolveServerBinaryPath();
  const child = spawn(binPath, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      FEDLEARN_SERVER_ADDR: "127.0.0.1:0"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const serverUrl = await new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out waiting for fedlearn-server to bind. stderr=${stderrBuf}`));
    }, 15_000);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const match = stdoutBuf.match(/FEDLEARN_LISTENING_ADDR=([^\r\n]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`http://${match[1].trim()}`);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`fedlearn-server exited early with code ${code}: ${stderrBuf}`));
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

async function postServer(serverUrl, route, body) {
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

test("Node F_p mask expansion is uniform across 61-bit Mersenne field", () => {
  const seed = Buffer.alloc(32, 7);
  const mask = expandFpMask(seed, "test-uniform-node", 128);
  const p = Number((1n << 61n) - 1n);
  const normalized = mask.map((x) => Number(x) / p);
  const mean = normalized.reduce((a, b) => a + b, 0) / normalized.length;
  assert.equal(Math.abs(mean - 0.5) < 0.15, true, `expected mean near 0.5, got ${mean}`);
});

test("E2E Node SecAggFederationClient -> Rust Axum server with chat-derived DP updates, unequal trust weights, dropout recovery, and poison rejection", async () => {
  const srv = await spawnLoopbackServer();
  try {
    // 5 Node clients:
    // - node-a, node-b, node-c: honest survivors training chat-derived DP updates
    // - node-drop: drops out after Round 1 (`ShareKeys`)
    // - node-poison: attempts to tamper masked_vector with -1000.0 in Round 2 (rejected before U_3)
    const ids = ["node-a", "node-b", "node-c", "node-drop", "node-poison"];
    const clients = ids.map(
      (id, idx) =>
        new SecAggFederationClient({
          deviceId: id,
          serverUrl: srv.serverUrl,
          identitySeed: Buffer.alloc(32, idx + 11),
          ephemeralSeed: Buffer.alloc(32, idx + 101)
        })
    );

    for (const c of clients) {
      assert.equal(c.secureAggregation, true);
      await c.registerPinnedIdentity();
    }

    // Configure unequal trust weights on server
    for (let i = 0; i < 4; i++) {
      await postServer(srv.serverUrl, "/secagg/trust/update", {
        device_id: "node-a",
        delta_loss_sign: 1.0
      });
    }
    await postServer(srv.serverUrl, "/secagg/trust/update", {
      device_id: "node-c",
      delta_loss_sign: -1.0
    });

    for (const c of clients) {
      await c.syncIdentityDirectory();
    }

    // Start SecAgg round on Axum server
    const startResp = await postServer(srv.serverUrl, "/secagg/round/start", {
      max_l2_norm: 2.0,
      min_cohort_size: 10,
      trust_temperature: 0.25,
      threshold_override: 3,
      equal_weights: false
    });
    assert.equal(startResp.secure_aggregation, true);
    const roundId = startResp.round_id;

    // Round 0: AdvertiseKeys
    for (const c of clients) {
      const adResp = await c.submitAdvertise(roundId);
      assert.equal(adResp.secure_aggregation, true);
    }
    await postServer(srv.serverUrl, "/secagg/round/close-advertise");

    // Round 1: ShareKeys (all 5 participate so U_2 has all 5)
    let directory = null;
    for (const c of clients) {
      directory = await c.fetchDirectoryAndShareKeys();
    }
    const weightByDevice = new Map(
      directory.participants.map((p) => [p.device_id, p.weight])
    );
    assert.equal(
      Math.abs(weightByDevice.get("node-a") - weightByDevice.get("node-c")) > 0.05,
      true,
      "expected unequal trust weights across Node participants"
    );

    await postServer(srv.serverUrl, "/secagg/round/close-share-keys");

    // Round 2: MaskedInputCollection from chat-derived DP updates (dim = 8)
    const chatLogs = {
      "node-a": [
        { input: "summarize quarterly earnings report", output: "revenue grew 14 percent", loss: 0.12 },
        { input: "draft concise executive bullet points", output: "three key highlights", loss: 0.09 }
      ],
      "node-b": [
        { input: "explain rust borrow checker lifetimes", output: "references cannot outlive owner", loss: 0.18 },
        { input: "fix async mutex guard across await", output: "scope lock before await point", loss: 0.15 }
      ],
      "node-c": [
        { input: "translate sql join query to typescript", output: "filtered array map join", loss: 0.22 }
      ]
    };

    const survivorDeltas = new Map();
    for (const c of clients.slice(0, 3)) {
      // Fixed 8-dim seeded vectors keep the exact weighted-sum check below; the Candle-trained
      // path through `submitChatDpUpdate` is covered by e2e-secagg-candle.test.mjs.
      const dp = deriveChatDpUpdate(chatLogs[c.deviceId], {
        dimension: 8,
        clipNorm: 1.0,
        noiseMultiplier: 0.02,
        seed: Buffer.alloc(32, c.deviceId.charCodeAt(5))
      });
      await c.fetchMailboxAndSubmitMaskedInput(dp.delta);
      assert.equal(dp.l2Norm <= 1.0, true);
      survivorDeltas.set(c.deviceId, dp.delta);
    }

    // `node-drop` disconnects before Round 2.
    // `node-poison` crafts a valid proof for small update, then tampers masked_vector with -1000.0 -> rejected!
    {
      const poisonClient = clients[4];
      const mbRes = await fetch(
        `${srv.serverUrl}/secagg/round/mailbox/${encodeURIComponent(poisonClient.deviceId)}`
      );
      const mailbox = await mbRes.json();
      const decoy = poisonClient.createMaskedInput(mailbox, new Float32Array(8).fill(0.05));
      const pMod = (1n << 61n) - 1n;
      const poisonSpike = pMod - BigInt(Math.round(1000.0 * 0.2 * 1_048_576));
      decoy.masked_vector = decoy.masked_vector.map((v) =>
        ((BigInt(v) + poisonSpike) % pMod).toString(10)
      );
      const badRes = await fetch(`${srv.serverUrl}/secagg/round/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(decoy)
      });
      assert.equal(badRes.status, 400, "Server must reject tampered -1000.0 masked_vector in Round 2");
    }

    await postServer(srv.serverUrl, "/secagg/round/close-collection");

    // Round 3: ConsistencyCheck signed by the 3 honest Node survivors
    for (const c of clients.slice(0, 3)) {
      const sig = await c.fetchAndSignConsistency();
      assert.deepEqual(sig.u3_members, ["node-a", "node-b", "node-c"]);
    }
    await postServer(srv.serverUrl, "/secagg/round/close-consistency");

    // Round 4: Unmasking (disjoint Shamir shares: b_seed for survivors, s_sk for node-drop & node-poison)
    for (const c of clients.slice(0, 3)) {
      const unmask = await c.fetchBundleAndUnmask();
      assert.equal("node-drop" in unmask.dropout_s_sk_shares, true);
      assert.equal("node-poison" in unmask.dropout_s_sk_shares, true);
      assert.equal("node-drop" in unmask.survivor_b_shares, false);
      assert.equal("node-poison" in unmask.survivor_b_shares, false);
    }

    const finalRes = await postServer(srv.serverUrl, "/secagg/round/aggregate");
    assert.equal(finalRes.secure_aggregation, true);
    assert.equal(finalRes.phase, "Complete");
    assert.deepEqual(finalRes.accepted_devices, ["node-a", "node-b", "node-c"]);
    assert.deepEqual(finalRes.dropped_or_excluded_devices, ["node-drop", "node-poison"]);
    assert.deepEqual(finalRes.rejected_round2_devices, ["node-poison"]);

    const wa = weightByDevice.get("node-a");
    const wb = weightByDevice.get("node-b");
    const wc = weightByDevice.get("node-c");
    const wSum = wa + wb + wc;
    const da = survivorDeltas.get("node-a");
    const db = survivorDeltas.get("node-b");
    const dc = survivorDeltas.get("node-c");

    assert.equal(Array.isArray(finalRes.aggregate), true);
    assert.equal(finalRes.aggregate.length, 8);
    for (let i = 0; i < 8; i++) {
      const expected = (wa * da[i] + wb * db[i] + wc * dc[i]) / wSum;
      const diff = Math.abs(finalRes.aggregate[i] - expected);
      assert.equal(
        diff < 1e-5,
        true,
        `coord ${i} mismatch: got ${finalRes.aggregate[i]}, expected ${expected} (diff=${diff})`
      );
    }

    // Confirm deriveChatDpUpdate is also independently deterministic when seeded
    const checkDp = deriveChatDpUpdate(chatLogs["node-a"], {
      dimension: 8,
      clipNorm: 1.0,
      noiseMultiplier: 0.02,
      seed: Buffer.alloc(32, "a".charCodeAt(0))
    });
    assert.deepEqual(Array.from(checkDp.delta), Array.from(da));
  } finally {
    await srv.close();
  }
});
