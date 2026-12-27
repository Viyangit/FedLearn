import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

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
      "get_style_profile",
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

test("MCP startup removes an old wording section with example sentences", async () => {
  const srv = await startMcpServer({ FEDLEARN_USER_ID: "mcp-upgrade-user" }, async (workspace) => {
    const rules = path.join(workspace, ".cursor", "rules", "fedlearn.generated.mdc");
    fs.mkdirSync(path.dirname(rules), { recursive: true });
    fs.writeFileSync(
      rules,
      "## Conversation pattern hints\n\n- User sends short, direct messages.\n\n## The user's wording\n\nLearned locally from 4 messages (redacted, never uploaded).\n- Example sentences in their voice:\n  > could we just push this to git ??\n\n## FedLearn local metrics\n\n- keep me\n"
    );
  });
  try {
    const rules = path.join(srv.workspaceRoot, ".cursor", "rules", "fedlearn.generated.mdc");
    const after = fs.readFileSync(rules, "utf8");
    assert.doesNotMatch(after, /could we just push this to git/);
    assert.doesNotMatch(after, /never uploaded/);
    assert.match(after, /Wording sharing is off/);
    assert.match(after, /keep me/);
    const profile = await srv.callTool("get_style_profile", {});
    assert.match(profile, /Wording sharing is off/);
  } finally {
    await srv.close();
  }
});

test("MCP wording profile: learn_from_turn records the user's wording; context and get_style_profile return it", async () => {
  const srv = await startMcpServer({ FEDLEARN_USER_ID: "mcp-style-user" });
  try {
    const empty = await srv.callTool("get_style_profile", {});
    assert.match(empty, /Wording sharing is off/);
    process.env.FEDLEARN_STYLE_STORE = srv.storePath.replace(/\.json$/, ".style.json");
    const { approveStyleWords, setStyleEnabled } = await import("fedlearn-core");
    await setStyleEnabled("mcp-style-user", true);

    const inputs = [
      "could we just push this to git ??",
      "now what is working and what is left",
      "could we just add a test for it ??",
      "my token is sk-abcdef1234567890abcdef could we just rotate it ??"
    ];
    for (const [i, input] of inputs.entries()) {
      await srv.callTool("learn_from_turn", {
        conversationId: "conv-style",
        input,
        output: "Done. Here is what changed in the repository.",
        turnId: `style-${i}`
      });
    }
    // A duplicate turnId must not be counted twice.
    await srv.callTool("learn_from_turn", {
      conversationId: "conv-style",
      input: inputs[0],
      output: "Done.",
      turnId: "style-0"
    });

    const unapproved = await srv.callTool("get_style_profile", {});
    assert.match(unapproved, /Learned on this device from 4 of the user's messages/);
    assert.match(unapproved, /uses "\?\?" for questions/);
    assert.doesNotMatch(unapproved, /could we just/, "phrases are not shared");
    assert.doesNotMatch(unapproved, /push/, "unapproved words are not shared");
    await approveStyleWords("mcp-style-user", ["push"]);

    const profile = await srv.callTool("get_style_profile", {});
    assert.match(profile, /push/);
    assert.match(profile, /included in the prompt sent to the assistant's model/);
    assert.doesNotMatch(profile, /sk-abcdef/);
    assert.doesNotMatch(profile, /repository/, "assistant replies are not part of the user's wording");
    assert.doesNotMatch(profile, /could we just push this/, "example sentences are not shared");

    const ctx = await srv.callTool("get_personalization_context", { conversationId: "conv-style" });
    assert.match(ctx, /The user's wording:/);
    assert.match(ctx, /push/);

    const styleFile = srv.storePath.replace(/\.json$/, ".style.json");
    const raw = fs.readFileSync(styleFile, "utf-8");
    assert.doesNotMatch(raw, /sk-abcdef/, "secret never written to disk");
    assert.equal(srv.fetchAttempts(), "", "no network egress attempted");
  } finally {
    await srv.close();
  }
});
