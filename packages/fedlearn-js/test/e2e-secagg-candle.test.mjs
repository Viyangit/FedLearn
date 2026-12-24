import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { postServer, spawnLoopbackServer } from "./server-helper.mjs";

// Temp storage only; loopback server only.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fedlearn-e2e-secagg-candle-"));
process.env.FEDLEARN_LOCAL_STORE = path.join(tmpDir, "store.json");

const { LocalAdapter, SecAggFederationClient, l2Norm } = await import("../dist/index.js");

const DP = { clipNorm: 0.01, noiseMultiplier: 1.0 };
const MAX_L2 = 2.0;
// Per-coordinate Ristretto commitments + norm proofs are too slow (minutes per client in TS) and
// too large for the default 2 MB request body at the 32768-parameter default adapter, so the
// SecAgg path is exercised with a small Candle adapter: 2 layers x (32x4 + 4x32) = 512 params.
const ADAPTER_SHAPE = { dModel: 32, numLayers: 2, rank: 4 };
const FLAT_DIM = 512;

const CHATS = {
  "sa-alice": [
    { input: "How do I reset my password?", output: "Open Settings, choose Security, then Reset password." },
    { input: "Remind me how to export my data", output: "Go to Account, press Export, and pick JSON." }
  ],
  "sa-bob": [
    { input: "Summarise the quarterly report", output: "Revenue grew 8 percent and costs stayed flat." }
  ],
  "sa-carol": [
    { input: "Explain federated learning simply", output: "Phones train locally and share only noisy updates." }
  ]
};

test("E2E SecAgg: raw chat -> Candle LoRA -> prepareChatUpdate -> masked rounds -> unmasked aggregate -> client weights", async () => {
  const srv = await spawnLoopbackServer();
  try {
    const ids = Object.keys(CHATS);
    const adapters = {};
    for (const id of ids) {
      adapters[id] = await LocalAdapter.load(id, ADAPTER_SHAPE);
    }
    const clients = ids.map(
      (id, idx) =>
        new SecAggFederationClient({
          deviceId: id,
          serverUrl: srv.serverUrl,
          identitySeed: Buffer.alloc(32, idx + 31),
          ephemeralSeed: Buffer.alloc(32, idx + 131)
        })
    );
    for (const c of clients) {
      assert.equal(c.secureAggregation, true);
      await c.registerPinnedIdentity();
    }
    for (const c of clients) {
      await c.syncIdentityDirectory();
    }

    const start = await postServer(srv.serverUrl, "/secagg/round/start", {
      max_l2_norm: MAX_L2,
      min_cohort_size: 10,
      trust_temperature: 1.0,
      threshold_override: 2,
      equal_weights: true
    });
    assert.equal(start.secure_aggregation, true);

    for (const c of clients) await c.submitAdvertise(start.round_id);
    await postServer(srv.serverUrl, "/secagg/round/close-advertise");

    let directory = null;
    for (const c of clients) directory = await c.fetchDirectoryAndShareKeys();
    const weightByDevice = new Map(directory.participants.map((p) => [p.device_id, p.weight]));
    await postServer(srv.serverUrl, "/secagg/round/close-share-keys");

    // Round 2: every client trains its Candle adapter on raw chat and submits the DP delta.
    const submitted = new Map();
    const weightsBefore = new Map();
    for (const c of clients) {
      const adapter = adapters[c.deviceId];
      weightsBefore.set(c.deviceId, await adapter.getFlatWeights());
      const out = await c.submitChatDpUpdate(adapter, CHATS[c.deviceId], DP);
      assert.equal(out.submitted.length, FLAT_DIM, "full LoRA parameter vector");
      assert.ok(out.prepared.consumedEpsilon > 0 && out.prepared.consumedEpsilon <= 8);
      assert.ok(l2Norm(out.submitted) <= MAX_L2, "projected inside the norm-bound proof radius");
      assert.ok(l2Norm(out.submitted) > 0);
      const trained = await adapter.getFlatWeights();
      assert.notDeepEqual(Array.from(trained), Array.from(weightsBefore.get(c.deviceId)), "local training ran");
      submitted.set(c.deviceId, out.submitted);
    }
    await postServer(srv.serverUrl, "/secagg/round/close-collection");

    for (const c of clients) await c.fetchAndSignConsistency();
    await postServer(srv.serverUrl, "/secagg/round/close-consistency");
    for (const c of clients) await c.fetchBundleAndUnmask();

    const result = await postServer(srv.serverUrl, "/secagg/round/aggregate");
    assert.equal(result.secure_aggregation, true);
    assert.equal(result.phase, "Complete");
    assert.deepEqual([...result.accepted_devices].sort(), [...ids].sort());
    assert.equal(result.aggregate.length, FLAT_DIM);

    // Unmasked aggregate equals the trust-weighted mean of the submitted DP deltas.
    let wSum = 0;
    for (const id of ids) wSum += weightByDevice.get(id);
    let maxErr = 0;
    for (let i = 0; i < result.aggregate.length; i += 1) {
      let expected = 0;
      for (const id of ids) expected += weightByDevice.get(id) * submitted.get(id)[i];
      expected /= wSum;
      maxErr = Math.max(maxErr, Math.abs(result.aggregate[i] - expected));
    }
    assert.ok(maxErr < 1e-4, `aggregate mismatch ${maxErr}`);
    const aggregate = Float32Array.from(result.aggregate);
    assert.ok(l2Norm(aggregate) > 0);

    // Apply back to each client's Candle adapter and confirm it persists.
    for (const id of ids) {
      const adapter = adapters[id];
      const trained = await adapter.getFlatWeights();
      await adapter.applyFlatDelta(aggregate);
      const after = await adapter.getFlatWeights();
      let err = 0;
      for (let i = 0; i < after.length; i += 1) {
        err = Math.max(err, Math.abs(after[i] - (trained[i] + aggregate[i])));
      }
      assert.ok(err < 1e-4, `${id}: apply error ${err}`);
      const reloaded = await LocalAdapter.load(id, ADAPTER_SHAPE);
      assert.deepEqual(Array.from(await reloaded.getFlatWeights()), Array.from(after));
    }
  } finally {
    await srv.close();
  }
});
