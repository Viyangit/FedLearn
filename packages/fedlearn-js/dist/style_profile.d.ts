/**
 * Local wording profile: punctuation habits and a word list the user has explicitly approved,
 * so an assistant can mirror how they write.
 *
 * Collection and sharing are both off until the user opts in. Even then, the text written into
 * Cursor rules or returned by MCP is included in the prompt the assistant's model receives, so
 * it does leave the machine at that point. It is never part of a FedLearn federation payload.
 *
 * Words, phrases and example sentences can leak secrets that redaction missed, so the shared
 * guide contains only aggregate habits plus words the user approved. Unapproved words, phrases
 * and examples stay in the local store for preview.
 */
export declare const STYLE_PROFILE_VERSION = 2;
/** Per-message exponential decay; old habits fade with a half-life of ~34 messages. */
export declare const STYLE_DECAY = 0.98;
export declare const MIN_MESSAGES_FOR_GUIDE = 3;
export type HabitKey = "question" | "multiQuestion" | "exclamation" | "multiExclamation" | "ellipsis" | "noFinalPunctuation" | "lowercaseStart" | "allLowercase" | "lowercaseI" | "emoji" | "spaceBeforeComma";
export interface StyleProfile {
    version: number;
    userId: string;
    /** Opt-in. When false, messages are not observed and nothing is shared. */
    enabled: boolean;
    /** Words the user approved for sharing. Everything else stays local. */
    approvedWords: string[];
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
/** Words approved by the user that are still frequent enough to mention. */
export declare function sharedWords(profile: StyleProfile): string[];
/**
 * Exact text that would be written into Cursor rules or returned by MCP.
 * Empty unless sharing is opted in and at least `MIN_MESSAGES_FOR_GUIDE` messages were observed.
 * Contains aggregate habits and approved words only: no phrases, openers, or example sentences.
 */
export declare function renderStyleGuide(profile: StyleProfile): string;
/** Local preview of everything collected, including text that is not shared. */
export declare function renderStylePreview(profile: StyleProfile): string;
/** `FEDLEARN_STYLE_STORE`, else `<FEDLEARN_LOCAL_STORE minus .json>.style.json`, else cwd file. */
export declare function styleStorePath(): Promise<string | null>;
/** Thrown when the style store exists but is not valid JSON. The file is left untouched. */
export declare class StyleStoreCorruptError extends Error {
    readonly file: string;
    constructor(file: string);
}
/** Hold the style-store lock until the returned function is called. Used by tests that kill a holder. */
export declare function holdStyleStoreLock(): Promise<() => Promise<void>>;
/** Always re-reads storage so the watcher, MCP server and CLI can share one profile. */
export declare function loadStyleProfile(userId: string): Promise<StyleProfile>;
export declare function saveStyleProfile(profile: StyleProfile): Promise<void>;
/** Opt in or out. Opting out stops collection and sharing but keeps the local profile. */
export declare function setStyleEnabled(userId: string, enabled: boolean): Promise<StyleProfile>;
/**
 * Approve words for sharing. Only single tokens already observed in the local profile are accepted,
 * so the approval list cannot inject arbitrary text into the assistant's prompt.
 */
export declare function approveStyleWords(userId: string, words: string[]): Promise<StyleProfile>;
export declare function unapproveStyleWords(userId: string, words: string[]): Promise<StyleProfile>;
/**
 * Observe user messages (never assistant replies) and persist.
 * No-op while the profile is not opted in.
 */
export declare function learnStyleFromMessages(userId: string, messages: string[]): Promise<StyleProfile>;
export declare function resetStyleProfile(userId: string): Promise<void>;
