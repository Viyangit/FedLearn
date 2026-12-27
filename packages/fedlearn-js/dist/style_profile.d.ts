/**
 * Local wording profile: the user's frequent words, repeated phrases, openers, punctuation habits
 * and a few redacted example sentences, so an assistant can mirror how the user writes.
 *
 * Unlike the DP LoRA path this stores real (redacted) words in plain text. It is kept on the
 * device only and is never part of any federation payload.
 */
export declare const STYLE_PROFILE_VERSION = 1;
/** Per-message exponential decay; old habits fade with a half-life of ~34 messages. */
export declare const STYLE_DECAY = 0.98;
export declare const MIN_MESSAGES_FOR_GUIDE = 3;
export type HabitKey = "question" | "multiQuestion" | "exclamation" | "multiExclamation" | "ellipsis" | "noFinalPunctuation" | "lowercaseStart" | "allLowercase" | "lowercaseI" | "emoji" | "spaceBeforeComma";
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
export declare function emptyStyleProfile(userId: string): StyleProfile;
/**
 * Remove code, URLs, emails, file paths, secrets/tokens, hex blobs and digit runs (4+ digits).
 * Removed spans become a sentinel so they split tokens and disqualify example sentences.
 */
export declare function redactForStyle(text: string): string;
/** Fold one user message into the profile (mutates and returns it). */
export declare function observeMessage(profile: StyleProfile, message: string, now?: number): StyleProfile;
export declare function summarizeStyle(profile: StyleProfile): StyleSummary;
/**
 * Markdown guide for an assistant's instructions. Returns "" until `MIN_MESSAGES_FOR_GUIDE`
 * messages have been observed.
 */
export declare function renderStyleGuide(profile: StyleProfile): string;
/** `FEDLEARN_STYLE_STORE`, else `<FEDLEARN_LOCAL_STORE minus .json>.style.json`, else cwd file. */
export declare function styleStorePath(): Promise<string | null>;
/** Always re-reads storage so the watcher, MCP server and CLI can share one profile. */
export declare function loadStyleProfile(userId: string): Promise<StyleProfile>;
export declare function saveStyleProfile(profile: StyleProfile): Promise<void>;
/** Observe user messages (never assistant replies) and persist. */
export declare function learnStyleFromMessages(userId: string, messages: string[]): Promise<StyleProfile>;
export declare function resetStyleProfile(userId: string): Promise<void>;
