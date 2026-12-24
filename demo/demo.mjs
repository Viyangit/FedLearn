import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

// Fresh temp store + explicit budget key so every run starts from a full budget.
process.env.FEDLEARN_LOCAL_STORE ??= path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "fedlearn-demo-")),
  "store.json"
);
process.env.FEDLEARN_BUDGET_SECRET ??= randomBytes(32).toString("hex");

const {
  BudgetExhaustedError,
  LocalAdapter,
  prepareChatUpdate,
  verifyBudget
} = await import("fedlearn-core");

const fmt = (eps) => `${eps.toFixed(4)}ε`;
const DP = { clipNorm: 0.01, noiseMultiplier: 1.0 };

async function main() {
  console.log("=== FedLearn Live Demo ===\n");
  console.log(`Store: ${process.env.FEDLEARN_LOCAL_STORE}\n`);

  console.log("Step 1: Creating personal Candle LoRA adapter...");
  const adapter = await LocalAdapter.load("demo-user-001");
  const start = adapter.memorySummary();
  console.log(`  Rank ${start.rank}, budget ${fmt(start.totalEpsilon - start.consumedEpsilon)} remaining\n`);

  console.log("Step 2: Local learning (raw chat stays on device, spends no privacy budget)");
  for (let i = 1; i <= 3; i += 1) {
    const session = adapter.beginSession(`demo-session-${i}`);
    await session.learn([
      { input: "Draft a contract clause", output: "Whereas the parties agree..." },
      { input: "Write an executive summary", output: "This document outlines..." }
    ]);
    const result = await adapter.apply(await session.close());
    const s = adapter.memorySummary();
    console.log(
      `  Session ${i}: avg loss ${result.averageLoss.toFixed(4)}, consumed ${fmt(s.consumedEpsilon)} (unchanged)`
    );
  }
  console.log();

  console.log("Step 3: DP export for federation (clip + Gaussian noise + cumulative Renyi accounting)");
  for (let round = 1; round <= 3; round += 1) {
    const preview = adapter.previewBudgetSpend(DP.noiseMultiplier);
    const update = await prepareChatUpdate(
      adapter,
      [{ input: "Summarise the meeting", output: "We agreed on the Q3 roadmap." }],
      DP
    );
    console.log(
      `  Release ${round}: preview ${fmt(preview.nextEpsilon)} -> consumed ${fmt(update.consumedEpsilon)}, ` +
        `remaining ${fmt(update.remainingEpsilon)}, ${update.dpUpdate.length} noised params`
    );
  }
  console.log();

  console.log("Step 4: A low-noise release that would overspend is refused before anything changes");
  try {
    await prepareChatUpdate(adapter, [{ input: "one more", output: "export" }], {
      clipNorm: 0.01,
      noiseMultiplier: 0.05
    });
    console.log("  Unexpected: low-noise release was allowed");
    process.exitCode = 1;
  } catch (err) {
    if (!(err instanceof BudgetExhaustedError)) throw err;
    console.log(`  Refused: ${err.message}`);
  }
  console.log();

  console.log("Step 5: Budget HMAC integrity");
  await adapter.assertBudgetIntegrity();
  const budget = adapter.snapshot().budgetState;
  const tampered = { ...budget, consumedEpsilon: 0 };
  const secret = new TextEncoder().encode(process.env.FEDLEARN_BUDGET_SECRET);
  console.log(`  Stored budget verifies: ${await verifyBudget(secret, "demo-user-001", budget)}`);
  console.log(`  Budget with consumedEpsilon reset to 0 verifies: ${await verifyBudget(secret, "demo-user-001", tampered)}`);

  console.log("\n=== Demo complete ===");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
