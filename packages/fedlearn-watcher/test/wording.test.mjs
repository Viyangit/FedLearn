import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fedlearn-watcher-wording-"));
const styleStore = path.join(tmpDir, "style.json");
process.env.FEDLEARN_STYLE_STORE = styleStore;
process.env.FEDLEARN_LOCAL_STORE = path.join(tmpDir, "store.json");

const { writeFedlearnGeneratedMdcSync } = await import("../dist/rulesWriter.js");
const { approveStyleWords, learnStyleFromMessages, renderStyleGuide, setStyleEnabled } = await import("fedlearn-core");

const watcherBin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "fedlearn-watcher.mjs");

const fakeAdapter = {
  memorySummary: () => ({
    userId: "wording-user",
    sessionsRetained: 4,
    lastUpdated: 0,
    rank: 4,
    autoAdjustedRankLabel: "r=4 (auto-adjusted)",
    consumedEpsilon: 0,
    totalEpsilon: 8,
    contributionEnabled: true
  })
};

const MESSAGES = [
  "could we just push this to git ??",
  "now what is working and what is left",
  "could we just add a test for it ??",
  "now what is next ??"
];

test("rules file gets a 'The user's wording' section from the local profile", async () => {
  const workspace = fs.mkdtempSync(path.join(tmpDir, "ws-"));
  const before = path.join(workspace, ".cursor", "rules", "fedlearn.generated.mdc");

  writeFedlearnGeneratedMdcSync(workspace, fakeAdapter, ["hi"], "");
  assert.match(fs.readFileSync(before, "utf8"), /Wording sharing is off/);

  await setStyleEnabled("wording-user", true);
  await learnStyleFromMessages("wording-user", MESSAGES);
  await approveStyleWords("wording-user", ["push"]);
  const profile = await learnStyleFromMessages("wording-user", []);
  writeFedlearnGeneratedMdcSync(workspace, fakeAdapter, MESSAGES, renderStyleGuide(profile));
  const mdc = fs.readFileSync(before, "utf8");
  assert.match(mdc, /^---\n/);
  assert.match(mdc, /alwaysApply: true/);
  assert.match(mdc, /## The user's wording/);
  assert.match(mdc, /push/);
  assert.doesNotMatch(mdc, /could we just/);
  assert.match(mdc, /uses "\?\?" for questions/);
  assert.match(mdc, /do not copy typos/);
  assert.match(mdc, /included in the prompt sent to the assistant's model/);
});

test("ensureGitignore adds the profile and generated rule without duplicating entries", async () => {
  const { ensureGitignore } = await import("../dist/gitignore.js");
  const workspace = fs.mkdtempSync(path.join(tmpDir, "gi-"));
  const gi = path.join(workspace, ".gitignore");
  fs.writeFileSync(gi, "node_modules/\r\n.fedlearn/\r\n");
  ensureGitignore(workspace);
  ensureGitignore(workspace);
  const lines = fs.readFileSync(gi, "utf8").split(/\r?\n/).map((l) => l.trim());
  for (const entry of [".fedlearn/", ".fedlearn-style-profiles.json", ".cursor/rules/fedlearn.generated.mdc"]) {
    assert.equal(lines.filter((l) => l === entry).length, 1, entry);
  }
});

const OLD_RULE = `---
alwaysApply: true
---

# FedLearn

## Conversation pattern hints

- User sends short, direct messages.

## The user's wording

Learned locally from 4 of the user's messages (redacted, never uploaded).
- Example sentences in their voice:
  > could we just push this to git ??

## FedLearn local metrics

- keep me
`;

test("startup removes an old wording section with example sentences when sharing is off", () => {
  const workspace = fs.mkdtempSync(path.join(tmpDir, "upgrade-"));
  const rules = path.join(workspace, ".cursor", "rules", "fedlearn.generated.mdc");
  fs.mkdirSync(path.dirname(rules), { recursive: true });
  fs.writeFileSync(rules, OLD_RULE);
  const env = {
    ...process.env,
    FEDLEARN_USER_ID: "upgrade-user",
    FEDLEARN_STYLE_STORE: path.join(tmpDir, "upgrade-style.json")
  };
  execFileSync(process.execPath, [watcherBin, "style", "--workspace-root", workspace], {
    env,
    encoding: "utf-8"
  });
  const after = fs.readFileSync(rules, "utf8");
  assert.doesNotMatch(after, /could we just push this to git/);
  assert.doesNotMatch(after, /Example sentences/);
  assert.doesNotMatch(after, /never uploaded/);
  assert.doesNotMatch(after, /User sends short, direct messages/);
  assert.match(after, /Wording sharing is off/);
  assert.match(after, /keep me/);
});

test("`fedlearn-watcher style` previews locally and `style reset` clears the profile and the rules file", async () => {
  await setStyleEnabled("reset-user", true);
  await learnStyleFromMessages("reset-user", MESSAGES);
  await approveStyleWords("reset-user", ["push"]);
  const workspace = fs.mkdtempSync(path.join(tmpDir, "reset-"));
  const rules = path.join(workspace, ".cursor", "rules", "fedlearn.generated.mdc");
  fs.mkdirSync(path.dirname(rules), { recursive: true });
  fs.writeFileSync(
    rules,
    "## The user's wording\n\nold shared text with could we just\n\n## FedLearn local metrics\n\n- keep me\n"
  );
  const env = {
    ...process.env,
    FEDLEARN_USER_ID: "reset-user",
    FEDLEARN_STYLE_STORE: styleStore
  };
  const shown = execFileSync(process.execPath, [watcherBin, "style", "--workspace-root", workspace], {
    env,
    encoding: "utf-8"
  });
  assert.match(shown, /userId: reset-user/);
  assert.match(shown, /Kept locally, not shared/);
  assert.match(shown, /"could we just"/);

  const json = JSON.parse(
    execFileSync(process.execPath, [watcherBin, "style", "--json"], { env, encoding: "utf-8" })
  );
  assert.equal(json.userId, "reset-user");
  assert.equal(json.store, styleStore);
  assert.equal(json.enabled, true);
  assert.ok(json.approvedWords.includes("push"));

  const reset = execFileSync(
    process.execPath,
    [watcherBin, "style", "reset", "--workspace-root", workspace],
    { env, encoding: "utf-8" }
  );
  assert.match(reset, /deleted/);
  assert.match(reset, /Removed the shared wording text/);
  const cleared = fs.readFileSync(rules, "utf8");
  assert.doesNotMatch(cleared, /could we just/);
  assert.match(cleared, /Wording sharing is off/);
  assert.match(cleared, /keep me/);
  const after = execFileSync(process.execPath, [watcherBin, "style"], { env, encoding: "utf-8" });
  assert.match(after, /messages observed: 0/);
});
