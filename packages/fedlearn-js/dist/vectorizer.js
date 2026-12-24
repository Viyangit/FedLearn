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
export const DEFAULT_EMBED_DIM = 512;
const FNV_PRIME = 0x01000193;
const FNV_OFFSET_BUCKET = 0x811c9dc5;
const FNV_OFFSET_SIGN = 0x9747b28c;
const utf8 = new TextEncoder();
function fnv1a32(bytes, offsetBasis) {
    let h = offsetBasis >>> 0;
    for (let i = 0; i < bytes.length; i += 1) {
        h ^= bytes[i];
        h = Math.imul(h, FNV_PRIME) >>> 0;
    }
    return h >>> 0;
}
function tokenize(text) {
    const lowered = text.toLowerCase();
    const out = [];
    const re = /[\p{L}\p{N}]+/gu;
    let m;
    while ((m = re.exec(lowered)) !== null) {
        out.push(m[0]);
    }
    return out;
}
function addFeature(vec, feature) {
    const bytes = utf8.encode(feature);
    const bucket = fnv1a32(bytes, FNV_OFFSET_BUCKET) % vec.length;
    const sign = (fnv1a32(bytes, FNV_OFFSET_SIGN) & 1) === 0 ? 1 : -1;
    vec[bucket] += sign;
}
export function extractFeatures(text) {
    const tokens = tokenize(text);
    const features = [];
    for (const t of tokens) {
        features.push(`w:${t}`);
    }
    for (let i = 0; i + 1 < tokens.length; i += 1) {
        features.push(`b:${tokens[i]} ${tokens[i + 1]}`);
    }
    const chars = Array.from(tokens.join(" "));
    for (const n of [3, 4]) {
        for (let i = 0; i + n <= chars.length; i += 1) {
            features.push(`c${n}:${chars.slice(i, i + n).join("")}`);
        }
    }
    return features;
}
/** Deterministic text embedding of length `dModel`. Empty text yields the zero vector. */
export function embedText(text, dModel = DEFAULT_EMBED_DIM) {
    if (!Number.isInteger(dModel) || dModel <= 0) {
        throw new Error("dModel must be a positive integer");
    }
    const vec = new Float32Array(dModel);
    for (const feature of extractFeatures(text)) {
        addFeature(vec, feature);
    }
    let sq = 0;
    for (let i = 0; i < vec.length; i += 1) {
        sq += vec[i] * vec[i];
    }
    if (sq === 0) {
        return vec;
    }
    const scale = Math.sqrt(dModel) / Math.sqrt(sq);
    for (let i = 0; i < vec.length; i += 1) {
        vec[i] *= scale;
    }
    return vec;
}
