import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fedlearn-style-"));
const styleFile = path.join(tmpDir, "style.json");
process.env.FEDLEARN_STYLE_STORE = styleFile;

const {
  MIN_MESSAGES_FOR_GUIDE,
  emptyStyleProfile,
  learnStyleFromMessages,
  loadStyleProfile,
  observeMessage,
  redactForStyle,
  renderStyleGuide,
  resetStyleProfile,
  summarizeStyle
} = await import("../dist/index.js");

const SECRETS = [
  "sk-abcdef1234567890abcdef",
  "ghp_A1b2C3d4E5f6G7h8I9j0K1l2",
  "viyan@example.com",
  "https://internal.example.org/path?q=1",
  "D:\\viyanWorks\\Projects\\Fedlearn\\src\\a.ts",
  "/home/viyan/.ssh/id_rsa",
  "packages/fedlearn-js/src/style_profile.ts",
  "+91 98765 43210",
  "4111 1111 1111 1111",
  "deadbeefdeadbeefdeadbeef",
  "AbCdEf0123456789AbCdEf0123"
];

test("redaction removes code, URLs, emails, paths, tokens and digit runs but keeps prose", () => {
  for (const secret of SECRETS) {
    const out = redactForStyle(`please check ${secret} now`);
    assert.ok(!out.includes(secret), `leaked: ${secret} -> ${out}`);
    assert.match(out, /please check/);
    assert.match(out, /now/);
  }
  const code = redactForStyle("look at this ```const password = 'hunter2'``` and `rm -rf /` ok");
  assert.ok(!code.includes("hunter2") && !code.includes("rm -rf"));
  const kept = redactForStyle("and/or 2 cats in 3 days, version 1.2");
  assert.match(kept, /and\/or 2 cats in 3 days, version 1\.2/);
});

test("profile never stores redacted content, even in example sentences", () => {
  const p = emptyStyleProfile("u");
  for (const s of SECRETS) {
    observeMessage(p, `could we just send ${s} to the team today please`);
  }
  const json = JSON.stringify([
    Object.keys(p.words),
    Object.keys(p.phrases),
    Object.keys(p.openers),
    p.examples
  ]);
  for (const s of SECRETS) {
    for (const fragment of s.split(/[\s/\\@.:?=+]+/).filter((f) => f.length >= 6)) {
      assert.ok(!json.toLowerCase().includes(fragment.toLowerCase()), `fragment leaked: ${fragment}`);
    }
  }
  assert.equal(p.examples.length, 0, "sentences that contained redactions are not kept as examples");
  const phrases = summarizeStyle(p).topPhrases;
  assert.ok(phrases.some((ph) => ph.startsWith("could we just")), phrases.join("|"));
});

test("habits, words, phrases and openers reflect the user's writing", () => {
  const p = emptyStyleProfile("u");
  const msgs = [
    "now what is working and what is completed and incomplete",
    "pushh to git",
    "give git commands to push",
    "could we just have a hashmap of the user words ??",
    "push worked , now what is working",
    "could we just use the local db for the ai ??",
    "now what is next ??"
  ];
  for (const m of msgs) observeMessage(p, m);
  const s = summarizeStyle(p);
  assert.ok(s.habits.includes("writes mostly in lowercase"), s.habits.join("|"));
  assert.ok(s.habits.includes('uses "??" for questions'), s.habits.join("|"));
  assert.ok(s.habits.includes("often skips the final full stop"), s.habits.join("|"));
  assert.ok(s.topPhrases.includes("could we just"), s.topPhrases.join("|"));
  assert.ok(s.topPhrases.includes("now what is"), s.topPhrases.join("|"));
  assert.ok(s.topWords.includes("working"), s.topWords.join("|"));
  assert.ok(!s.topWords.includes("the") && !s.topWords.includes("is"), "stopwords excluded");
  assert.deepEqual(s.openers.slice(0, 2).sort(), ["could we", "now what"]);
  for (const phrase of s.topPhrases) {
    for (const other of s.topPhrases) {
      if (phrase !== other) assert.ok(!` ${other} `.includes(` ${phrase} `), `${phrase} inside ${other}`);
    }
  }
  assert.ok(s.examples.length > 0 && s.examples.length <= 5);
  assert.ok(s.examples.every((e) => msgs.some((m) => m.includes(e))), "examples are the user's own sentences");
});

test("old habits decay and maps stay capped", () => {
  const p = emptyStyleProfile("u");
  for (let i = 0; i < 5; i += 1) observeMessage(p, "kubernetes kubernetes deployment rollout");
  assert.ok(summarizeStyle(p).topWords.includes("kubernetes"));
  for (let i = 0; i < 400; i += 1) {
    observeMessage(p, `Fresh topic number word${i} about gardening tomatoes.`);
  }
  const s = summarizeStyle(p);
  assert.ok(!s.topWords.includes("kubernetes"), "faded after hundreds of messages");
  assert.ok(s.topWords.includes("gardening"));
  assert.ok(Object.keys(p.words).length <= 300);
  assert.ok(Object.keys(p.phrases).length <= 200);
  assert.ok(p.examples.length <= 5);
  assert.ok(!s.habits.includes("writes mostly in lowercase"), "habit ratios follow recent messages");
});

test("guide appears only after enough messages and tells the assistant to keep code correct", () => {
  const p = emptyStyleProfile("u");
  for (let i = 0; i < MIN_MESSAGES_FOR_GUIDE - 1; i += 1) observeMessage(p, "could we just ship it ??");
  assert.equal(renderStyleGuide(p), "");
  observeMessage(p, "could we just ship it ??");
  const guide = renderStyleGuide(p);
  assert.match(guide, /could we just/);
  assert.match(guide, /never uploaded/);
  assert.match(guide, /do not copy typos/);
});

test("storage round-trips through FEDLEARN_STYLE_STORE and reset deletes only that user", async () => {
  await learnStyleFromMessages("alice", ["could we just push it ??", "now what is left"]);
  await learnStyleFromMessages("alice", ["could we just merge ??"]);
  await learnStyleFromMessages("bob", ["Please review the PR."]);
  assert.ok(fs.existsSync(styleFile));

  const alice = await loadStyleProfile("alice");
  assert.equal(alice.messageCount, 3);
  assert.match(renderStyleGuide(alice), /could we just/);

  await resetStyleProfile("alice");
  assert.equal((await loadStyleProfile("alice")).messageCount, 0);
  assert.equal((await loadStyleProfile("bob")).messageCount, 1);
  const onDisk = JSON.parse(fs.readFileSync(styleFile, "utf-8"));
  assert.deepEqual(Object.keys(onDisk), ["bob"]);
});
