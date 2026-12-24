import test from "node:test";
import assert from "node:assert/strict";

import { startMcpServer } from "./helpers.mjs";

const USER = "mcp-contract-user";
const CONV = "conv-contract";

test("MCP tools: pre_turn, get_personalization_context, learn_from_turn (idempotent), flush_conversation", async () => {
  const srv = await startMcpServer({ FEDLEARN_USER_ID: USER });
  try {
    const tools = await srv.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "flush_conversation",
      "get_personalization_context",
      "learn_from_turn",
      "pre_turn"
    ]);

    const pre = await srv.callTool("pre_turn", { conversationId: CONV, latestInput: "hello there" });
    assert.match(pre, /FedLearn pre-turn progress/);
    assert.match(pre, /turnsInSession=1/);
    assert.match(pre, /sessionsRetained=0/);

    const ctx = await srv.callTool("get_personalization_context", {
      conversationId: CONV,
      latestInput: "Please give a quick step by step list"
    });
    assert.match(ctx, /FedLearn context for conversation=conv-contract/);
    assert.match(ctx, /confidence=low/);
    assert.match(ctx, /detail=brief/);

    const learned = await srv.callTool("learn_from_turn", {
      conversationId: CONV,
      input: "How do I reset my password?",
      output: "Open Settings, choose Security, then Reset password.",
      turnId: "turn-1"
    });
    assert.match(learned, /learned and applied this turn/);
    assert.match(learned, /sessionsRetained=1/);

    // Same turnId again: ignored, state unchanged.
    const dup = await srv.callTool("learn_from_turn", {
      conversationId: CONV,
      input: "How do I reset my password?",
      output: "Open Settings, choose Security, then Reset password.",
      turnId: "turn-1"
    });
    assert.match(dup, /ignored duplicate turnId/);
    assert.match(dup, /sessionsRetained=1/);

    // A new turnId is learned.
    const second = await srv.callTool("learn_from_turn", {
      conversationId: CONV,
      input: "And how do I enable two factor auth?",
      output: "Under Security, toggle Two-factor authentication.",
      turnId: "turn-2"
    });
    assert.match(second, /sessionsRetained=2/);

    const flushed = await srv.callTool("flush_conversation", { conversationId: CONV });
    assert.match(flushed, /already applying every turn/);
    assert.match(flushed, /sessionsRetained=2/);

    assert.equal(srv.fetchAttempts(), "", "no network egress attempted");
  } finally {
    await srv.close();
  }
});
