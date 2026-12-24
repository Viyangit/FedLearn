//! Offline signed feature hashing (Weinberger et al., 2009) for chat text.
//!
//! Bit-compatible with `packages/fedlearn-js/src/vectorizer.ts`: word unigrams, word bigrams and
//! character 3/4-grams are hashed with two independent 32-bit FNV-1a hashes (bucket and sign),
//! then the vector is normalised to unit RMS (`||v||_2 = sqrt(d_model)`).

const FNV_PRIME: u32 = 0x0100_0193;
const FNV_OFFSET_BUCKET: u32 = 0x811c_9dc5;
const FNV_OFFSET_SIGN: u32 = 0x9747_b28c;

pub const DEFAULT_EMBED_DIM: usize = 512;

fn fnv1a32(bytes: &[u8], offset_basis: u32) -> u32 {
    let mut h = offset_basis;
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(FNV_PRIME);
    }
    h
}

fn tokenize(text: &str) -> Vec<String> {
    let lowered = text.to_lowercase();
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in lowered.chars() {
        if ch.is_alphanumeric() {
            cur.push(ch);
        } else if !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub fn extract_features(text: &str) -> Vec<String> {
    let tokens = tokenize(text);
    let mut features = Vec::new();
    for t in &tokens {
        features.push(format!("w:{t}"));
    }
    for pair in tokens.windows(2) {
        features.push(format!("b:{} {}", pair[0], pair[1]));
    }
    let chars: Vec<char> = tokens.join(" ").chars().collect();
    for n in [3_usize, 4] {
        if chars.len() >= n {
            for i in 0..=(chars.len() - n) {
                let gram: String = chars[i..i + n].iter().collect();
                features.push(format!("c{n}:{gram}"));
            }
        }
    }
    features
}

/// Deterministic text embedding of length `d_model`. Empty text yields the zero vector.
pub fn embed_text(text: &str, d_model: usize) -> Vec<f32> {
    let mut vec = vec![0.0_f32; d_model];
    if d_model == 0 {
        return vec;
    }
    for feature in extract_features(text) {
        let bytes = feature.as_bytes();
        let bucket = (fnv1a32(bytes, FNV_OFFSET_BUCKET) as usize) % d_model;
        let sign = if fnv1a32(bytes, FNV_OFFSET_SIGN) & 1 == 0 { 1.0 } else { -1.0 };
        vec[bucket] += sign;
    }
    let sq: f32 = vec.iter().map(|v| v * v).sum();
    if sq == 0.0 {
        return vec;
    }
    let scale = (d_model as f32).sqrt() / sq.sqrt();
    for v in &mut vec {
        *v *= scale;
    }
    vec
}
