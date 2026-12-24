import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolated temp store: tests never touch the repo-level `.fedlearn-local-adapters.json`.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fedlearn-memory-local-"));
const storePath = path.join(tmpDir, "store.json");
process.env.FEDLEARN_LOCAL_STORE = storePath;

const {
  LocalAdapter,
  verifyLocalDataFlow,
  PlaintextDpFederationClient,
  BudgetExhaustedError,
  BudgetTamperedError,
  applyGaussianDp,
  embedText,
  l2Norm
} = await import("../dist/index.js");


const CHAT = [
  { input: "How do I reset my password?", output: "Open Settings, choose Security, then Reset password." },
  { input: "Can you summarise the quarterly report?", output: "Revenue grew 8 percent and costs were flat." },
  { input: "What is federated learning?", output: "Devices train locally and share only noised updates." }
];

function layerNorm(snapshot) {
  let sq = 0;
  for (const layer of snapshot.layers) {
    for (const v of layer.b) sq += v * v;
  }
  return Math.sqrt(sq);
}

test("local adapter persists session count across reload", async () => {
  const adapter = await LocalAdapter.load("memory-proof-user");
  const before = adapter.snapshot().sessionCount;
  const session = adapter.beginSession("memory-proof-session");
  await session.learn([{ input: "a", output: "b", loss: 0.2 }]);
  await adapter.apply(await session.close());

  const reloaded = await LocalAdapter.load("memory-proof-user");
  const after = reloaded.snapshot().sessionCount;
  assert.equal(after, before + 1);
});

test("verifyLocalDataFlow reports no network egress", async () => {
  const userId = `no-egress-${Math.random().toString(36).slice(2, 11)}`;
  const out = await verifyLocalDataFlow(userId);
  assert.equal(out.memoryPersistenceVerified, true);
  assert.equal(out.networkEgressDetected, false);
  assert.equal(out.ok, true);
});

test("session auto-commits after five learned prompts", async () => {
  const userId = "auto-commit-five-user";
  const adapter = await LocalAdapter.load(userId);
  const before = adapter.snapshot().sessionCount;
  const session = adapter.beginSession("auto-five");
  for (let i = 0; i < 5; i += 1) {
    await session.learn([{ input: `p-${i}`, output: `o-${i}`, loss: 0.1 }]);
  }
  const after = (await LocalAdapter.load(userId)).snapshot().sessionCount;
  assert.equal(after, before + 1);
});

test("vectorizer is deterministic, unit-RMS and offline", () => {
  const a = embedText("Hello, WORLD! hello");
  const b = embedText("hello world hello");
  assert.equal(a.length, 512);
  assert.deepEqual(Array.from(a), Array.from(b));
  const rms = Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
  assert.ok(Math.abs(rms - 1) < 1e-4);
  assert.ok(embedText("").every((v) => v === 0));
  assert.notDeepEqual(Array.from(embedText("alpha beta")), Array.from(embedText("gamma delta")));
});

test("chat turns move trained weights off zero, persist across reload, and reduce loss", async () => {
  const userId = "chat-weights-user";
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("network blocked");
  };
  try {
    const adapter = await LocalAdapter.load(userId);
    const fresh = adapter.snapshot();
    assert.equal(fresh.layers.length, 8);
    assert.equal(layerNorm(fresh), 0, "LoRA B starts at zero");
    assert.equal(fresh.budgetState.consumedEpsilon, 0);

    const losses = [];
    for (let round = 0; round < 4; round += 1) {
      const r = await adapter.trainOnInteractions(CHAT.slice(0, 1));
      losses.push(r.losses[0]);
      assert.ok(r.rawDelta.length > 0);
    }
    assert.ok(losses[3] < losses[0], `loss should drop: ${losses.join(" -> ")}`);

    const trained = adapter.snapshot();
    assert.ok(layerNorm(trained) > 0, "B weights moved away from zero");
    assert.ok(typeof trained.checkpointBase64 === "string" && trained.checkpointBase64.length > 100);
    assert.equal(trained.dModel, 512);
    assert.equal(trained.numLayers, 8);
    assert.equal(trained.rank, 4);

    // Reload from disk: weights and checkpoint survive; further training continues from them.
    const reloaded = await LocalAdapter.load(userId);
    const snap2 = reloaded.snapshot();
    assert.deepEqual(snap2.layers[0].b, trained.layers[0].b);
    assert.equal(snap2.checkpointBase64, trained.checkpointBase64);
    const next = await reloaded.trainOnInteractions(CHAT.slice(0, 1));
    assert.ok(next.losses[0] < losses[0], "reloaded adapter continues from trained state");
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0);
});

test("applyGaussianDp: noiseMultiplier 0 vs 100 give distinct outputs and clipping holds", () => {
  const delta = Float32Array.from({ length: 4096 }, (_, i) => Math.sin(i) * 0.5);
  const quiet = applyGaussianDp(delta, { clipNorm: 1, noiseMultiplier: 0 });
  const quiet2 = applyGaussianDp(delta, { clipNorm: 1, noiseMultiplier: 0 });
  const loud = applyGaussianDp(delta, { clipNorm: 1, noiseMultiplier: 100 });
  assert.ok(quiet.clipped);
  assert.ok(Math.abs(l2Norm(quiet.dpUpdate) - 1) < 1e-4);
  assert.deepEqual(Array.from(quiet.dpUpdate), Array.from(quiet2.dpUpdate));
  assert.notDeepEqual(Array.from(quiet.dpUpdate), Array.from(loud.dpUpdate));
  // sigma = 100 -> per-coordinate std near 100.
  const mean = loud.dpUpdate.reduce((s, v) => s + v, 0) / loud.dpUpdate.length;
  const std = Math.sqrt(loud.dpUpdate.reduce((s, v) => s + (v - mean) ** 2, 0) / loud.dpUpdate.length);
  assert.ok(std > 90 && std < 110, `std ${std}`);
});

test("cumulative Renyi epsilon composes across rounds and signs with HMAC", async () => {
  const adapter = await LocalAdapter.load("renyi-compose-user");
  const s1 = await adapter.commitBudgetSpend(1.0);
  const s2 = await adapter.commitBudgetSpend(1.0);
  assert.ok(s2.consumedEpsilon > s1.consumedEpsilon);
  assert.ok(s2.consumedEpsilon < 2 * s1.consumedEpsilon, "RDP composition beats linear sums");
  assert.equal(s2.roundCount, 2);
  const snap = adapter.snapshot();
  assert.equal(snap.budgetState.orders.length, 7);
  assert.equal(snap.budgetState.moments.length, 7);
  assert.equal(snap.budgetState.delta, 1e-5);
  assert.match(snap.budgetState.hmac, /^[0-9a-f]{64}$/);
  assert.notEqual(snap.budgetState.hmac, "scaffold");
  await assert.rejects(() => adapter.commitBudgetSpend(0), RangeError);

  // Reload still verifies; tampering with consumed epsilon on disk is detected.
  const reloaded = await LocalAdapter.load("renyi-compose-user");
  await reloaded.assertBudgetIntegrity();
  const onDisk = JSON.parse(fs.readFileSync(storePath, "utf-8"));
  onDisk["renyi-compose-user"].budgetState.consumedEpsilon = 0.001;
  fs.writeFileSync(storePath, JSON.stringify(onDisk));
  const tampered = await LocalAdapter.load("renyi-compose-user");
  await assert.rejects(() => tampered.commitBudgetSpend(1.0), BudgetTamperedError);
});

test("prepareChatUpdate throws BudgetExhaustedError before mutating weights or budget", async () => {
  const adapter = await LocalAdapter.load("budget-exhaust-user");
  const client = new PlaintextDpFederationClient();
  assert.equal(client.secureAggregation, false);
  const dp = { clipNorm: 1, noiseMultiplier: 0.5 };

  let consumed = 0;
  let rounds = 0;
  let thrown = null;
  for (let i = 0; i < 10; i += 1) {
    const weightsBefore = await adapter.getFlatWeights();
    const budgetBefore = adapter.snapshot().budgetState;
    try {
      const prepared = await client.prepareChatUpdate(adapter, [CHAT[i % CHAT.length]], dp);
      assert.ok(prepared.consumedEpsilon > consumed);
      assert.ok(prepared.consumedEpsilon <= 8);
      assert.equal(prepared.dpUpdate.length, weightsBefore.length);
      consumed = prepared.consumedEpsilon;
      rounds += 1;
    } catch (err) {
      thrown = err;
      const weightsAfter = await adapter.getFlatWeights();
      assert.deepEqual(Array.from(weightsAfter), Array.from(weightsBefore));
      const budgetAfter = adapter.snapshot().budgetState;
      assert.deepEqual(budgetAfter.moments, budgetBefore.moments);
      assert.equal(budgetAfter.consumedEpsilon, budgetBefore.consumedEpsilon);
      assert.equal(budgetAfter.roundCount, budgetBefore.roundCount);
      break;
    }
  }
  assert.ok(thrown instanceof BudgetExhaustedError, `expected BudgetExhaustedError, got ${thrown}`);
  assert.ok(rounds >= 2 && rounds < 10, `rounds=${rounds}`);
  assert.ok(thrown.nextEpsilon > 8);
});
