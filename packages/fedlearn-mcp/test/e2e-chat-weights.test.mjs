import test from "node:test";
import assert from "node:assert/strict";

import { startMcpServer } from "./helpers.mjs";

const USER = "mcp-chat-weights-user";
const CONV = "conv-weights";

test("MCP learn_from_turn trains Candle LoRA weights that persist to the local store", async () => {
  const srv = await startMcpServer({ FEDLEARN_USER_ID: USER });
  let snapshot;
  try {
    const turns = [
      ["How do I reset my password?", "Open Settings, choose Security, then Reset password."],
      ["Summarise the quarterly report", "Revenue grew 8 percent and costs stayed flat."],
      ["What is federated learning?", "Devices train locally and share only noised updates."]
    ];
    for (let i = 0; i < turns.length; i += 1) {
      const text = await srv.callTool("learn_from_turn", {
        conversationId: CONV,
        input: turns[i][0],
        output: turns[i][1],
        turnId: `w-${i}`
      });
      assert.match(text, /learned and applied/);
    }
    assert.equal(srv.fetchAttempts(), "", "no network egress attempted");

    // Read the persisted record with the same store + per-store budget key.
    process.env.FEDLEARN_LOCAL_STORE = srv.storePath;
    const { LocalAdapter } = await import("fedlearn-core");
    const adapter = await LocalAdapter.load(USER);
    snapshot = adapter.snapshot();
  } finally {
    await srv.close();
  }

  assert.equal(snapshot.sessionCount, 3);
  assert.equal(snapshot.layers.length, 8);
  assert.equal(snapshot.rank, 4);
  assert.ok(typeof snapshot.checkpointBase64 === "string" && snapshot.checkpointBase64.length > 100);
  let sqB = 0;
  for (const layer of snapshot.layers) for (const v of layer.b) sqB += v * v;
  assert.ok(Math.sqrt(sqB) > 0, "LoRA B weights moved away from zero after chat turns");
  // Local learning is not a privacy release: the budget only moves on DP export.
  assert.equal(snapshot.budgetState.consumedEpsilon, 0);
  assert.match(snapshot.budgetState.hmac, /^[0-9a-f]{64}$/);
});
