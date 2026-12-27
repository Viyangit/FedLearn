import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fedlearn-style-"));
const styleFile = path.join(tmpDir, "style.json");
process.env.FEDLEARN_STYLE_STORE = styleFile;

const {
  MIN_MESSAGES_FOR_GUIDE,
  StyleStoreCorruptError,
  approveStyleWords,
  emptyStyleProfile,
  learnStyleFromMessages,
  loadStyleProfile,
  observeMessage,
  redactForStyle,
  renderStyleGuide,
  renderStylePreview,
  resetStyleProfile,
  setStyleEnabled,
  summarizeStyle,
  holdStyleStoreLock
} = await import("../dist/index.js");

const distUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js")
).href;

function runChild(source, env) {
  return spawn(process.execPath, ["--input-type=module", "-e", source], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function waitExit(child) {
  return new Promise((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (c) => {
      err += c.toString("utf8");
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child exited ${code}: ${err}`));
    });
  });
}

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

test("Tamil and Hindi words keep their vowel signs", () => {
  const p = emptyStyleProfile("u");
  for (let i = 0; i < 2; i += 1) {
    observeMessage(p, "தமிழ் மொழி நல்லது");
    observeMessage(p, "हिन्दी भाषा अच्छी है");
  }
  const words = Object.keys(p.words);
  assert.ok(words.includes("தமிழ்"), words.join("|"));
  assert.ok(words.includes("நல்லது"), words.join("|"));
  assert.ok(words.includes("हिन्दी"), words.join("|"));
  assert.ok(words.includes("अच्छी"), words.join("|"));
  assert.ok(!words.includes("தம"), "vowel signs must not split the word");
});

test("shared guide is opt-in, habits plus approved words only, and states where the text goes", () => {
  const p = emptyStyleProfile("u");
  for (let i = 0; i < MIN_MESSAGES_FOR_GUIDE; i += 1) observeMessage(p, "could we just ship it ??");
  assert.equal(renderStyleGuide(p), "", "off until opted in");
  p.enabled = true;
  p.approvedWords = ["ship"];
  const guide = renderStyleGuide(p);
  assert.match(guide, /uses "\?\?" for questions/);
  assert.match(guide, /ship/);
  assert.doesNotMatch(guide, /could we just/, "phrases are not shared");
  assert.doesNotMatch(guide, /ship it \?\?/, "example sentences are not shared");
  assert.doesNotMatch(guide, /never uploaded/);
  assert.match(guide, /included in the prompt sent to the assistant's model/);
  assert.match(guide, /do not copy typos/);
  const preview = renderStylePreview(p);
  assert.match(preview, /Kept locally, not shared/);
  assert.match(preview, /could we just/);
});

test("collection stays off until enable; approve only accepts observed words", async () => {
  const before = fs.existsSync(styleFile) ? fs.readFileSync(styleFile, "utf-8") : null;
  await learnStyleFromMessages("opt-user", ["could we just push it ??", "now what is left", "could we just merge ??"]);
  assert.equal((await loadStyleProfile("opt-user")).messageCount, 0);
  const after = fs.existsSync(styleFile) ? fs.readFileSync(styleFile, "utf-8") : null;
  assert.equal(after, before, "sharing off must not create or rewrite the profile store");

  await setStyleEnabled("opt-user", true);
  await learnStyleFromMessages("opt-user", ["could we just push it ??", "now what is left", "could we just merge ??"]);
  const profile = await loadStyleProfile("opt-user");
  assert.equal(profile.messageCount, 3);
  assert.equal(renderStyleGuide(profile).includes("push"), false, "unapproved words stay local");

  await assert.rejects(() => approveStyleWords("opt-user", ["unseenword"]), /has not been observed/);
  await assert.rejects(() => approveStyleWords("opt-user", ["could we"]), /one observed word/);
  const approved = await approveStyleWords("opt-user", ["push"]);
  assert.match(renderStyleGuide(approved), /push/);
  assert.doesNotMatch(renderStyleGuide(approved), /merge/, "other observed words stay unapproved");
});

test("ten concurrent updates are all counted", async () => {
  await setStyleEnabled("race-user", true);
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => learnStyleFromMessages("race-user", [`message ${i} about widgets`]))
  );
  assert.equal((await loadStyleProfile("race-user")).messageCount, 10);
});

test("a corrupt store is not overwritten by the next message", async () => {
  await setStyleEnabled("alice", true);
  await setStyleEnabled("bob", true);
  await learnStyleFromMessages("alice", ["hello from alice"]);
  await learnStyleFromMessages("bob", ["hello from bob"]);
  fs.writeFileSync(styleFile, "{not json");
  await assert.rejects(() => learnStyleFromMessages("carol", ["hello from carol"]), StyleStoreCorruptError);
  assert.equal(fs.readFileSync(styleFile, "utf-8"), "{not json");
});

test("storage round-trips through FEDLEARN_STYLE_STORE and reset deletes only that user", async () => {
  fs.writeFileSync(styleFile, "{}");
  await setStyleEnabled("alice", true);
  await setStyleEnabled("bob", true);
  await learnStyleFromMessages("alice", ["could we just push it ??", "now what is left"]);
  await learnStyleFromMessages("alice", ["could we just merge ??"]);
  await learnStyleFromMessages("bob", ["Please review the PR."]);
  assert.ok(fs.existsSync(styleFile));

  const alice = await loadStyleProfile("alice");
  assert.equal(alice.messageCount, 3);

  await resetStyleProfile("alice");
  assert.equal((await loadStyleProfile("alice")).messageCount, 0);
  assert.equal((await loadStyleProfile("bob")).messageCount, 1);
  const onDisk = JSON.parse(fs.readFileSync(styleFile, "utf-8"));
  assert.deepEqual(Object.keys(onDisk), ["bob"]);
});

test("two processes updating the same store both keep their messages", async () => {
  const store = path.join(tmpDir, "two-proc.json");
  const env = { FEDLEARN_STYLE_STORE: store };
  process.env.FEDLEARN_STYLE_STORE = store;
  await setStyleEnabled("shared-user", true);
  const source = (tag) => `
    const lib = await import(${JSON.stringify(distUrl)});
    for (let i = 0; i < 8; i++) {
      await lib.learnStyleFromMessages("shared-user", ["${tag} message " + i + " about widgets"]);
    }
  `;
  const a = runChild(source("alpha"), env);
  const b = runChild(source("beta"), env);
  await Promise.all([waitExit(a), waitExit(b)]);
  assert.equal((await loadStyleProfile("shared-user")).messageCount, 16);
  process.env.FEDLEARN_STYLE_STORE = styleFile;
});

test("a lock held by a live process is not taken, and a killed holder is recovered at once", async () => {
  const store = path.join(tmpDir, "lock.json");
  process.env.FEDLEARN_STYLE_STORE = store;
  await setStyleEnabled("lock-user", true);

  const holder = runChild(
    `
    const lib = await import(${JSON.stringify(distUrl)});
    await lib.holdStyleStoreLock();
    process.stdout.write("locked\\n");
    setInterval(() => {}, 1000);
    `,
    { FEDLEARN_STYLE_STORE: store }
  );
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("holder did not lock")), 5000);
    holder.stdout.on("data", (chunk) => {
      if (chunk.toString("utf8").includes("locked")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });

  let finishedWhileHeld = false;
  const pending = learnStyleFromMessages("lock-user", ["still waiting on the live lock"]).then(() => {
    finishedWhileHeld = true;
  });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(finishedWhileHeld, false, "must not take a lock owned by a live process");

  holder.kill("SIGKILL");
  await new Promise((r) => holder.once("exit", r));
  const started = Date.now();
  await pending;
  assert.ok(Date.now() - started < 2000, "dead holder lock should be recovered immediately");
  assert.equal((await loadStyleProfile("lock-user")).messageCount, 1);
  process.env.FEDLEARN_STYLE_STORE = styleFile;
});
