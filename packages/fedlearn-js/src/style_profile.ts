/**
 * Local wording profile: the user's frequent words, repeated phrases, openers, punctuation habits
 * and a few redacted example sentences, so an assistant can mirror how the user writes.
 *
 * Unlike the DP LoRA path this stores real (redacted) words in plain text. It is kept on the
 * device only and is never part of any federation payload.
 */

export const STYLE_PROFILE_VERSION = 1;
/** Per-message exponential decay; old habits fade with a half-life of ~34 messages. */
export const STYLE_DECAY = 0.98;
export const MIN_MESSAGES_FOR_GUIDE = 3;
const MAX_WORDS = 300;
const MAX_PHRASES = 200;
const MAX_OPENERS = 50;
const MAX_EXAMPLES = 5;
const PRUNE_BELOW = 0.05;
/** Decayed count a word/phrase needs before it is reported (roughly "seen twice"). */
const REPORT_MIN_COUNT = 1.5;
const REDACTED = "\u0000";

export type HabitKey =
  | "question"
  | "multiQuestion"
  | "exclamation"
  | "multiExclamation"
  | "ellipsis"
  | "noFinalPunctuation"
  | "lowercaseStart"
  | "allLowercase"
  | "lowercaseI"
  | "emoji"
  | "spaceBeforeComma";

const HABIT_KEYS: HabitKey[] = [
  "question",
  "multiQuestion",
  "exclamation",
  "multiExclamation",
  "ellipsis",
  "noFinalPunctuation",
  "lowercaseStart",
  "allLowercase",
  "lowercaseI",
  "emoji",
  "spaceBeforeComma"
];

export interface StyleProfile {
  version: number;
  userId: string;
  /** Raw number of messages observed. */
  messageCount: number;
  /** Decayed message weight (denominator for habit ratios). */
  weight: number;
  updatedAt: number;
  words: Record<string, number>;
  phrases: Record<string, number>;
  openers: Record<string, number>;
  habits: Record<HabitKey, number>;
  /** Decayed sums for averages. */
  wordSum: number;
  sentenceSum: number;
  /** Most recent last; redacted, short, distinct. */
  examples: string[];
}

export interface StyleSummary {
  messageCount: number;
  avgWordsPerMessage: number;
  avgWordsPerSentence: number;
  habits: string[];
  topWords: string[];
  topPhrases: string[];
  openers: string[];
  examples: string[];
}

const STOPWORDS = new Set(
  (
    "a an the and or but if then so of to in on at by for with from as is are was were be been being am " +
    "it its this that these those there here i me my mine you your yours he him his she her they them their " +
    "we us our what which who whom whose when where why how do does did done doing have has had having " +
    "can could will would shall should may might must not no yes all any some each every other more most " +
    "very just also than too only own same such into over under about after before again further once up " +
    "down out off now new one two get got let lets im ive dont doesnt didnt isnt wasnt arent cant wont " +
    "ok okay please thanks thank s t re ll ve d m"
  ).split(" ")
);

export function emptyStyleProfile(userId: string): StyleProfile {
  return {
    version: STYLE_PROFILE_VERSION,
    userId,
    messageCount: 0,
    weight: 0,
    updatedAt: 0,
    words: {},
    phrases: {},
    openers: {},
    habits: Object.fromEntries(HABIT_KEYS.map((k) => [k, 0])) as Record<HabitKey, number>,
    wordSum: 0,
    sentenceSum: 0,
    examples: []
  };
}

const REDACTION_PATTERNS: RegExp[] = [
  /```[\s\S]*?```/g,
  /`[^`\n]+`/g,
  /\b(?:https?|ftp|file):\/\/\S+/gi,
  /\bwww\.\S+/gi,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
  /@?[A-Za-z]:[\\/][^\s]*/g,
  /(?:^|(?<=\s))(?:~|\.{1,2})?\/[^\s]+/g,
  /\b[\w.-]+[\\/][\w.\-\\/]*\.[A-Za-z0-9]{1,6}\b/g,
  /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs]|AKIA|AIza)[-_A-Za-z0-9]{10,}/g,
  /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g,
  /\b[0-9a-f]{16,}\b/gi
];
/** Phone numbers, card numbers, one-time codes, IPs: any run containing 4+ digits. */
const DIGIT_RUN = /\+?\d[\d\s().-]{2,}\d/g;

/**
 * Remove code, URLs, emails, file paths, secrets/tokens, hex blobs and digit runs (4+ digits).
 * Removed spans become a sentinel so they split tokens and disqualify example sentences.
 */
export function redactForStyle(text: string): string {
  let out = text;
  for (const re of REDACTION_PATTERNS) {
    out = out.replace(re, ` ${REDACTED} `);
  }
  return out.replace(DIGIT_RUN, (m) => ((m.match(/\d/g)?.length ?? 0) >= 4 ? ` ${REDACTED} ` : m));
}

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+(?:'[\p{L}]+)?/gu) ?? []).map((t) => t.replace(/'/g, ""));
}

function isContentWord(t: string): boolean {
  return t.length >= 2 && t.length <= 30 && !/^\d+$/.test(t) && !STOPWORDS.has(t);
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?\u2026])\s+|\n+/u)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s));
}

function bump(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

function decay(map: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(map)
      .map(([k, v]) => [k, v * STYLE_DECAY] as const)
      .filter(([, v]) => v >= PRUNE_BELOW)
  );
}

function cap(map: Record<string, number>, max: number): Record<string, number> {
  const entries = Object.entries(map);
  if (entries.length <= max) return map;
  return Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, max));
}

function detectHabits(raw: string): HabitKey[] {
  const text = raw.trim();
  const found: HabitKey[] = [];
  const last = text.slice(-1);
  if (/\?\s*$/.test(text)) found.push("question");
  if (/\?{2,}/.test(text)) found.push("multiQuestion");
  if (/!/.test(text)) found.push("exclamation");
  if (/!{2,}/.test(text)) found.push("multiExclamation");
  if (/\.{3,}|\u2026/.test(text)) found.push("ellipsis");
  if (/[\p{L}\p{N}]/u.test(last)) found.push("noFinalPunctuation");
  const firstLetter = text.match(/\p{L}/u)?.[0];
  if (firstLetter && firstLetter === firstLetter.toLowerCase() && firstLetter !== firstLetter.toUpperCase()) {
    found.push("lowercaseStart");
  }
  if (/\p{Lu}/u.test(text) === false && /\p{Ll}/u.test(text)) found.push("allLowercase");
  if (/(?:^|[^\p{L}'])i(?:[^\p{L}']|'m|'ve|'ll|'d|$)/u.test(text)) found.push("lowercaseI");
  if (/\p{Extended_Pictographic}/u.test(text)) found.push("emoji");
  if (/\s,/.test(text)) found.push("spaceBeforeComma");
  return found;
}

/** Fold one user message into the profile (mutates and returns it). */
export function observeMessage(profile: StyleProfile, message: string, now = Date.now()): StyleProfile {
  const raw = message.trim();
  if (!raw) {
    return profile;
  }
  const redacted = redactForStyle(raw);

  profile.words = decay(profile.words);
  profile.phrases = decay(profile.phrases);
  profile.openers = decay(profile.openers);
  for (const k of HABIT_KEYS) {
    profile.habits[k] = (profile.habits[k] ?? 0) * STYLE_DECAY;
  }
  profile.weight = profile.weight * STYLE_DECAY + 1;
  profile.wordSum *= STYLE_DECAY;
  profile.sentenceSum *= STYLE_DECAY;

  for (const h of detectHabits(redacted.replace(new RegExp(REDACTED, "g"), " "))) {
    profile.habits[h] += 1;
  }

  const sentences = splitSentences(redacted);
  let wordCount = 0;
  for (const sentence of sentences) {
    const segments = sentence.split(REDACTED);
    for (const segment of segments) {
      const tokens = tokenize(segment);
      wordCount += tokens.length;
      for (const t of tokens) {
        if (isContentWord(t)) bump(profile.words, t);
      }
      for (const n of [2, 3, 4]) {
        for (let i = 0; i + n <= tokens.length; i += 1) {
          const gram = tokens.slice(i, i + n);
          if (gram.some(isContentWord) || n >= 3) {
            bump(profile.phrases, gram.join(" "));
          }
        }
      }
    }
  }
  const firstTokens = tokenize(redacted.split(REDACTED)[0] ?? "");
  if (firstTokens.length > 0) {
    bump(profile.openers, firstTokens.slice(0, Math.min(2, firstTokens.length)).join(" "));
  }
  profile.words = cap(profile.words, MAX_WORDS);
  profile.phrases = cap(profile.phrases, MAX_PHRASES);
  profile.openers = cap(profile.openers, MAX_OPENERS);
  profile.wordSum += wordCount;
  profile.sentenceSum += Math.max(1, sentences.length);

  for (const sentence of sentences) {
    const n = tokenize(sentence).length;
    if (sentence.includes(REDACTED) || n < 4 || n > 25 || sentence.length > 200) continue;
    profile.examples = profile.examples.filter((e) => e !== sentence);
    profile.examples.push(sentence);
  }
  profile.examples = profile.examples.slice(-MAX_EXAMPLES);

  profile.messageCount += 1;
  profile.updatedAt = now;
  return profile;
}

function topKeys(map: Record<string, number>, k: number, min = REPORT_MIN_COUNT): string[] {
  return Object.entries(map)
    .filter(([, v]) => v >= min)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, k)
    .map(([key]) => key);
}

/** True if one phrase contains the other, or they overlap end-to-start by 2+ words. */
function phrasesOverlap(a: string, b: string): boolean {
  if (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `)) return true;
  const x = a.split(" ");
  const y = b.split(" ");
  for (let k = Math.min(x.length, y.length) - 1; k >= 2; k -= 1) {
    if (x.slice(-k).join(" ") === y.slice(0, k).join(" ")) return true;
    if (y.slice(-k).join(" ") === x.slice(0, k).join(" ")) return true;
  }
  return false;
}

/**
 * Greedy pick by count, longer first on ties; skip anything overlapping an already chosen phrase,
 * so sliding windows over one repeated sentence collapse to a single entry.
 */
function dedupePhrases(profile: StyleProfile, candidates: string[], k: number): string[] {
  const count = (p: string) => profile.phrases[p] ?? 0;
  const ordered = [...candidates].sort(
    (a, b) => count(b) - count(a) || b.split(" ").length - a.split(" ").length
  );
  const kept: string[] = [];
  for (const p of ordered) {
    if (!kept.some((q) => phrasesOverlap(p, q))) kept.push(p);
    if (kept.length >= k) break;
  }
  return kept;
}

export function summarizeStyle(profile: StyleProfile): StyleSummary {
  const w = Math.max(profile.weight, 1e-9);
  const ratio = (k: HabitKey) => (profile.habits[k] ?? 0) / w;
  const habits: string[] = [];
  if (ratio("allLowercase") > 0.5) habits.push("writes mostly in lowercase");
  else if (ratio("lowercaseStart") > 0.5) habits.push("often starts messages in lowercase");
  if (ratio("lowercaseI") > 0.3) habits.push('writes "i" in lowercase');
  if (ratio("noFinalPunctuation") > 0.5) habits.push("often skips the final full stop");
  if (ratio("multiQuestion") > 0.2) habits.push('uses "??" for questions');
  else if (ratio("question") > 0.5) habits.push("mostly asks questions");
  if (ratio("multiExclamation") > 0.2) habits.push('uses "!!" for emphasis');
  else if (ratio("exclamation") > 0.3) habits.push("uses exclamation marks");
  if (ratio("ellipsis") > 0.2) habits.push('uses "..."');
  if (ratio("emoji") > 0.2) habits.push("uses emoji");
  if (ratio("spaceBeforeComma") > 0.2) habits.push('puts a space before commas (" ,")');

  return {
    messageCount: profile.messageCount,
    avgWordsPerMessage: profile.wordSum / w,
    avgWordsPerSentence: profile.wordSum / Math.max(profile.sentenceSum, 1e-9),
    habits,
    topWords: topKeys(profile.words, 25),
    topPhrases: dedupePhrases(profile, topKeys(profile.phrases, 80), 10),
    openers: topKeys(profile.openers, 6),
    examples: [...profile.examples]
  };
}

/**
 * Markdown guide for an assistant's instructions. Returns "" until `MIN_MESSAGES_FOR_GUIDE`
 * messages have been observed.
 */
export function renderStyleGuide(profile: StyleProfile): string {
  if (profile.messageCount < MIN_MESSAGES_FOR_GUIDE) {
    return "";
  }
  const s = summarizeStyle(profile);
  const lines: string[] = [];
  lines.push(
    `Learned locally from ${s.messageCount} of the user's messages (redacted, never uploaded).`,
    `- Typical message: ~${Math.round(s.avgWordsPerMessage)} words, ~${Math.round(s.avgWordsPerSentence)} words per sentence.`
  );
  if (s.habits.length > 0) lines.push(`- Habits: ${s.habits.join("; ")}.`);
  if (s.topWords.length > 0) lines.push(`- Words they use often: ${s.topWords.join(", ")}`);
  if (s.topPhrases.length > 0) lines.push(`- Phrases they repeat: ${s.topPhrases.map((p) => `"${p}"`).join(", ")}`);
  if (s.openers.length > 0) lines.push(`- How they open messages: ${s.openers.map((p) => `"${p}"`).join(", ")}`);
  if (s.examples.length > 0) {
    lines.push("- Example sentences in their voice:");
    for (const e of s.examples) lines.push(`  > ${e}`);
  }
  lines.push(
    "",
    "Mirror this vocabulary, phrasing, length and punctuation in prose replies where it reads naturally.",
    "Keep code, commands, identifiers and facts correct; do not copy typos into them."
  );
  return lines.join("\n");
}

// ---- storage (Node JSON file; localStorage in browsers; in-memory fallback) ----

const STYLE_STORE_ENV = "FEDLEARN_STYLE_STORE";
const LOCAL_STORE_ENV = "FEDLEARN_LOCAL_STORE";
const DEFAULT_STYLE_FILE = ".fedlearn-style-profiles.json";
const LOCAL_STORAGE_PREFIX = "fedlearn-style:";
const memoryStore = new Map<string, StyleProfile>();

type NodeProcess = { env?: Record<string, string | undefined>; cwd?: () => string; versions?: { node?: string } };

function nodeProcess(): NodeProcess | undefined {
  const proc = (globalThis as { process?: NodeProcess }).process;
  return proc?.versions?.node ? proc : undefined;
}

/** `FEDLEARN_STYLE_STORE`, else `<FEDLEARN_LOCAL_STORE minus .json>.style.json`, else cwd file. */
export async function styleStorePath(): Promise<string | null> {
  const proc = nodeProcess();
  if (!proc) return null;
  // @ts-ignore dynamic import only resolved at node runtime
  const pathMod = await import("node:path");
  const explicit = proc.env?.[STYLE_STORE_ENV]?.trim();
  if (explicit) return explicit;
  const local = proc.env?.[LOCAL_STORE_ENV]?.trim();
  if (local) return `${local.replace(/\.json$/i, "")}.style.json`;
  return pathMod.join(proc.cwd?.() ?? ".", DEFAULT_STYLE_FILE);
}

async function readAll(file: string): Promise<Record<string, StyleProfile>> {
  // @ts-ignore dynamic import only resolved at node runtime
  const fs = await import("node:fs/promises");
  try {
    return JSON.parse(await fs.readFile(file, "utf-8")) as Record<string, StyleProfile>;
  } catch {
    return {};
  }
}

async function writeAll(file: string, all: Record<string, StyleProfile>): Promise<void> {
  // @ts-ignore dynamic import only resolved at node runtime
  const fs = await import("node:fs/promises");
  const tmp = `${file}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(all), "utf-8");
  await fs.rename(tmp, file);
}

function browserStorage(): Storage | null {
  const ls = (globalThis as { localStorage?: Storage }).localStorage;
  return ls ?? null;
}

function normalize(userId: string, p: Partial<StyleProfile> | undefined): StyleProfile {
  const base = emptyStyleProfile(userId);
  if (!p || p.version !== STYLE_PROFILE_VERSION) return base;
  return { ...base, ...p, habits: { ...base.habits, ...(p.habits ?? {}) }, userId };
}

/** Always re-reads storage so the watcher, MCP server and CLI can share one profile. */
export async function loadStyleProfile(userId: string): Promise<StyleProfile> {
  const file = await styleStorePath();
  if (file) return normalize(userId, (await readAll(file))[userId]);
  const ls = browserStorage();
  if (ls) {
    const raw = ls.getItem(LOCAL_STORAGE_PREFIX + userId);
    return normalize(userId, raw ? (JSON.parse(raw) as StyleProfile) : undefined);
  }
  return normalize(userId, memoryStore.get(userId));
}

export async function saveStyleProfile(profile: StyleProfile): Promise<void> {
  const file = await styleStorePath();
  if (file) {
    const all = await readAll(file);
    all[profile.userId] = profile;
    await writeAll(file, all);
    return;
  }
  const ls = browserStorage();
  if (ls) {
    ls.setItem(LOCAL_STORAGE_PREFIX + profile.userId, JSON.stringify(profile));
    return;
  }
  memoryStore.set(profile.userId, structuredClone(profile));
}

/** Observe user messages (never assistant replies) and persist. */
export async function learnStyleFromMessages(userId: string, messages: string[]): Promise<StyleProfile> {
  const profile = await loadStyleProfile(userId);
  for (const m of messages) observeMessage(profile, m);
  await saveStyleProfile(profile);
  return profile;
}

export async function resetStyleProfile(userId: string): Promise<void> {
  const file = await styleStorePath();
  if (file) {
    const all = await readAll(file);
    delete all[userId];
    await writeAll(file, all);
    return;
  }
  browserStorage()?.removeItem(LOCAL_STORAGE_PREFIX + userId);
  memoryStore.delete(userId);
}
