import {
  formatEpsilon,
  buildHeatMapModel,
  normalizeIntensity,
  LocalAdapter,
  toggleContributions
} from "fedlearn-core";

console.log("epsilon:", formatEpsilon({ consumed: 0.25, total: 1.0 }));
console.log("heatmap:", normalizeIntensity(buildHeatMapModel([[1, 2]])).cells);
const adapter = await LocalAdapter.load("cli-user");
const session = adapter.beginSession("cli-session");
await session.learn([{ input: "hello", output: "world" }]);
const result = await adapter.apply(await session.close());
console.log("local training:", {
  averageLoss: result.averageLoss,
  rawDeltaParams: result.rawDelta.length
});
// Local learning never spends privacy budget; only DP exports (prepareChatUpdate) do.
console.log("summary:", adapter.memorySummary());
await adapter.assertBudgetIntegrity();
console.log("budget HMAC: valid");
console.log("toggle:", toggleContributions({ contributionEnabled: true, pausedAtMs: null }, Date.now()));
