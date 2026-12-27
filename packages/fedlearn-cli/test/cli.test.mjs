import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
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

test("-h matches help", () => {
  const out = execFileSync(process.execPath, [bin, "-h"], { encoding: "utf-8" });
  assert.match(out, /fedlearn/);
});
