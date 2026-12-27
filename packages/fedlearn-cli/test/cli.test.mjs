import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "fedlearn.mjs");

test("help prints dashboard hint", () => {
  const out = execFileSync(process.execPath, [bin, "help"], { encoding: "utf-8" });
  assert.match(out, /dashboard/i);
  assert.match(out, /watch/i);
});

test("help documents the wording profile commands", () => {
  const out = execFileSync(process.execPath, [bin, "help"], { encoding: "utf-8" });
  assert.match(out, /fedlearn style\s/);
  assert.match(out, /fedlearn style reset/);
  assert.match(out, /fedlearn style enable/);
  assert.match(out, /not sent to a FedLearn federation server/);
});

test("style forwards to the watcher and reads FEDLEARN_STYLE_STORE", () => {
  const dir = mkdtempSync(join(tmpdir(), "fedlearn-cli-style-"));
  const env = { ...process.env, FEDLEARN_USER_ID: "cli-style-user", FEDLEARN_STYLE_STORE: join(dir, "style.json") };
  const out = execFileSync(process.execPath, [bin, "style", "--json"], { env, encoding: "utf-8" });
  const json = JSON.parse(out);
  assert.equal(json.userId, "cli-style-user");
  assert.equal(json.messageCount, 0);
  assert.equal(json.enabled, false);
});

test("CLI startup removes an old wording section with example sentences", () => {
  const dir = mkdtempSync(join(tmpdir(), "fedlearn-cli-upgrade-"));
  const rules = join(dir, ".cursor", "rules", "fedlearn.generated.mdc");
  mkdirSync(join(dir, ".cursor", "rules"), { recursive: true });
  writeFileSync(
    rules,
    "## Conversation pattern hints\n\n- User sends short, direct messages.\n\n## The user's wording\n\n- Example sentences in their voice:\n  > could we just push this to git ??\n\n## FedLearn local metrics\n\n- keep me\n"
  );
  const env = {
    ...process.env,
    FEDLEARN_USER_ID: "cli-upgrade-user",
    FEDLEARN_STYLE_STORE: join(dir, "style.json")
  };
  execFileSync(process.execPath, [bin, "help"], { cwd: dir, env, encoding: "utf-8" });
  const after = readFileSync(rules, "utf8");
  assert.doesNotMatch(after, /could we just push this to git/);
  assert.match(after, /Wording sharing is off/);
  assert.match(after, /keep me/);
});

test("-h matches help", () => {
  const out = execFileSync(process.execPath, [bin, "-h"], { encoding: "utf-8" });
  assert.match(out, /fedlearn/);
});
