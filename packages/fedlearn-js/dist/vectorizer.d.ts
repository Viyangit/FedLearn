/**
 * Offline signed feature hashing (Weinberger et al., 2009) for chat text.
 *
 * Features: word unigrams, word bigrams, character 3-grams and 4-grams.
 * Each feature is hashed with two independent 32-bit FNV-1a hashes: one picks
 * the bucket, the other picks the +/-1 sign. The result is normalised to unit
 * RMS (||v||_2 = sqrt(dModel)) so every non-empty text has the same energy.
 *
 * Pure computation: no network, no storage. The Rust twin lives in
 * `crates/fedlearn-core/src/session/vectorizer.rs` and must stay bit-compatible.
 */
export declare const DEFAULT_EMBED_DIM = 512;
export declare function extractFeatures(text: string): string[];
/** Deterministic text embedding of length `dModel`. Empty text yields the zero vector. */
export declare function embedText(text: string, dModel?: number): Float32Array;
