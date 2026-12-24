import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fedlearn-lr-"));
process.env.FEDLEARN_LOCAL_STORE = path.join(tmpDir, "store.json");

const { LocalAdapter, DEFAULT_LEARNING_RATE, TrainingDivergedError } = await import("../dist/index.js");

const TURNS = [
  { input: "How do I reset my password?", output: "Open Settings, choose Security, then Reset password." },
  { input: "What is the capital of France?", output: "Paris is the capital of France." },
  { input: "Summarise the quarterly report", output: "Revenue grew 8 percent and costs stayed flat." },
  { input: "Write a haiku about rain", output: "Soft rain on tin roofs, the garden drinks slowly, clouds drift into night." },
  { input: "Explain federated learning simply", output: "Phones train locally and share only noisy updates." },
  { input: "how do i reset my password", output: "Settings, Security, Reset password." }
];

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

test("default learning rate is in the empirically stable band", () => {
  assert.ok(DEFAULT_LEARNING_RATE >= 1 && DEFAULT_LEARNING_RATE <= 2.5, `lr=${DEFAULT_LEARNING_RATE}`);
});

test("default learning rate: loss decreases and stays bounded across 8 reload cycles", async () => {
  const userId = "lr-stability-user";
  const losses = [];
  let lastWeights = null;
  for (let cycle = 0; cycle < 8; cycle += 1) {
    const adapter = await LocalAdapter.load(userId);
    const reloaded = await adapter.getFlatWeights();
    if (lastWeights) {
      assert.deepEqual(Array.from(reloaded), Array.from(lastWeights), `cycle ${cycle}: checkpoint round-trips`);
    }
    for (let t = 0; t < 4; t += 1) {
      const r = await adapter.trainOnInteractions([TURNS[(cycle * 4 + t) % TURNS.length]]);
      assert.ok(Number.isFinite(r.averageLoss), `cycle ${cycle} turn ${t}: loss ${r.averageLoss}`);
      losses.push(r.averageLoss);
    }
    lastWeights = await adapter.getFlatWeights();
    assert.ok(lastWeights.every(Number.isFinite), `cycle ${cycle}: weights finite`);
    assert.equal(adapter.snapshot().budgetState.consumedEpsilon, 0, "local learning spends no budget");
  }
  assert.ok(Math.max(...losses) <= 1.05, `max loss ${Math.max(...losses)} (initial loss is ~1)`);
  const early = mean(losses.slice(0, 4));
  const late = mean(losses.slice(-8));
  assert.ok(late < early * 0.85, `loss should fall: first4=${early.toFixed(3)} last8=${late.toFixed(3)}`);
});

test("a divergent step is rejected and the last good checkpoint is kept", async () => {
  const userId = "lr-divergence-user";
  const stable = await LocalAdapter.load(userId);
  await stable.trainOnInteractions([TURNS[0]]);
  const good = await stable.getFlatWeights();

  const reckless = await LocalAdapter.load(userId, { learningRate: 1e30 });
  let threw = null;
  for (let t = 0; t < 6 && !threw; t += 1) {
    try {
      await reckless.trainOnInteractions([TURNS[t % TURNS.length]]);
    } catch (err) {
      threw = err;
    }
  }
  assert.ok(threw instanceof TrainingDivergedError, `expected TrainingDivergedError, got ${threw}`);

  const reopened = await LocalAdapter.load(userId);
  const weights = await reopened.getFlatWeights();
  assert.deepEqual(Array.from(weights), Array.from(good), "persisted checkpoint is the last good one");
  const r = await reopened.trainOnInteractions([TURNS[1]]);
  assert.ok(Number.isFinite(r.averageLoss) && r.averageLoss <= 1.05);
});
