//! Finite-field arithmetic over $\mathbb{F}_p$ ($p = 2^{61} - 1$), $(t, n)$ Shamir
//! secret sharing for 32-byte secrets, full-domain `ChaCha20` mask expansion,
//! and `X25519` + `ChaCha20Poly1305` peer share envelope encryption.

use chacha20::cipher::{KeyIvInit, StreamCipher};
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Nonce,
};
use hkdf::Hkdf;
use rand_chacha::ChaCha20Rng;
use rand_core::{RngCore, SeedableRng};
use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};

use crate::FedLearnError;

/// Mersenne prime $p = 2^{61} - 1 = 2305843009213693951$.
pub const FP_MODULUS: u64 = (1_u64 << 61) - 1;

/// Fixed-point quantization scale $Q = 2^{20} = 1,048,576$.
pub const QUANT_SCALE: f64 = 1_048_576.0;

/// Maximum magnitude of a single quantized coordinate ($2^{50} \ll (p - 1)/2$).
pub const MAX_QUANT_ABS: i64 = 1_i64 << 50;

#[inline]
pub fn fp_mod(x: u64) -> u64 {
    x % FP_MODULUS
}

#[inline]
pub fn fp_add(a: u64, b: u64) -> u64 {
    (((a % FP_MODULUS) as u128 + (b % FP_MODULUS) as u128) % (FP_MODULUS as u128)) as u64
}

#[inline]
pub fn fp_sub(a: u64, b: u64) -> u64 {
    let am = a % FP_MODULUS;
    let bm = b % FP_MODULUS;
    if am >= bm {
        am - bm
    } else {
        FP_MODULUS - (bm - am)
    }
}

#[inline]
pub fn fp_neg(a: u64) -> u64 {
    let am = a % FP_MODULUS;
    if am == 0 {
        0
    } else {
        FP_MODULUS - am
    }
}

#[inline]
pub fn fp_mul(a: u64, b: u64) -> u64 {
    (((a % FP_MODULUS) as u128 * (b % FP_MODULUS) as u128) % (FP_MODULUS as u128)) as u64
}

pub fn fp_pow(mut base: u64, mut exp: u64) -> u64 {
    base %= FP_MODULUS;
    let mut acc = 1_u64;
    while exp > 0 {
        if exp & 1 == 1 {
            acc = fp_mul(acc, base);
        }
        base = fp_mul(base, base);
        exp >>= 1;
    }
    acc
}

pub fn fp_inv(a: u64) -> Result<u64, FedLearnError> {
    let am = a % FP_MODULUS;
    if am == 0 {
        return Err(FedLearnError::Crypto {
            message: "division by zero in F_p".to_string(),
        });
    }
    Ok(fp_pow(am, FP_MODULUS - 2))
}

#[inline]
pub fn i64_to_fp(v: i64) -> u64 {
    if v >= 0 {
        (v as u64) % FP_MODULUS
    } else {
        let mag = v.unsigned_abs() % FP_MODULUS;
        if mag == 0 {
            0
        } else {
            FP_MODULUS - mag
        }
    }
}

#[inline]
pub fn fp_to_centered_i64(x: u64) -> i64 {
    let xm = x % FP_MODULUS;
    let half = (FP_MODULUS - 1) / 2;
    if xm <= half {
        xm as i64
    } else {
        -((FP_MODULUS - xm) as i64)
    }
}

/// Pre-scales `values` by `weight` and quantizes into both signed integers and $\mathbb{F}_p$.
pub fn quantize_weighted(
    values: &[f32],
    weight: f32,
) -> Result<(Vec<i64>, Vec<u64>), FedLearnError> {
    if !weight.is_finite() || weight < 0.0 {
        return Err(FedLearnError::Crypto {
            message: format!("invalid participant weight: {weight}"),
        });
    }
    let w = weight as f64;
    let mut signed = Vec::with_capacity(values.len());
    let mut field = Vec::with_capacity(values.len());
    for &v in values {
        if !v.is_finite() {
            return Err(FedLearnError::Crypto {
                message: "non-finite float in client update".to_string(),
            });
        }
        let scaled = (v as f64) * w * QUANT_SCALE;
        if !scaled.is_finite() || scaled.abs() > (MAX_QUANT_ABS as f64) {
            return Err(FedLearnError::Crypto {
                message: "quantized coordinate exceeds field safety bound".to_string(),
            });
        }
        let q = scaled.round() as i64;
        signed.push(q);
        field.push(i64_to_fp(q));
    }
    Ok((signed, field))
}

/// Dequantizes an unmasked $\mathbb{F}_p$ sum and divides by `total_weight`.
pub fn dequantize_weighted_sum(
    sum_fp: &[u64],
    total_weight: f64,
) -> Result<Vec<f32>, FedLearnError> {
    if !total_weight.is_finite() || total_weight <= 0.0 {
        return Err(FedLearnError::Crypto {
            message: format!("invalid total weight for dequantization: {total_weight}"),
        });
    }
    let denom = QUANT_SCALE * total_weight;
    Ok(sum_fp
        .iter()
        .map(|&x| (fp_to_centered_i64(x) as f64 / denom) as f32)
        .collect())
}

/// Expands a 32-byte seed + domain context into `len` uniform elements of $\mathbb{F}_p$.
///
/// Each element reduces 128 keystream bits modulo $p = 2^{61}-1$ (statistical distance
/// from uniform $< 2^{-67}$).
pub fn expand_fp_mask(seed: &[u8; 32], domain_info: &[u8], len: usize) -> Vec<u64> {
    if len == 0 {
        return Vec::new();
    }
    let hk = Hkdf::<Sha256>::new(Some(b"fedlearn-secagg-fp-v2"), seed);
    let mut key = [0_u8; 32];
    let mut nonce = [0_u8; 12];

    let mut key_info = Vec::with_capacity(4 + domain_info.len());
    key_info.extend_from_slice(b"key:");
    key_info.extend_from_slice(domain_info);

    let mut nonce_info = Vec::with_capacity(6 + domain_info.len());
    nonce_info.extend_from_slice(b"nonce:");
    nonce_info.extend_from_slice(domain_info);

    hk.expand(&key_info, &mut key).expect("hkdf key expand");
    hk.expand(&nonce_info, &mut nonce)
        .expect("hkdf nonce expand");

    let mut stream = vec![0_u8; len * 16];
    let mut cipher = chacha20::ChaCha20::new((&key).into(), (&nonce).into());
    cipher.apply_keystream(&mut stream);

    stream
        .as_chunks::<16>()
        .0
        .iter()
        .map(|buf| (u128::from_le_bytes(*buf) % (FP_MODULUS as u128)) as u64)
        .collect()
}

/// Packs 32 bytes into five $\mathbb{F}_p$ elements (four 56-bit chunks + one 32-bit chunk).
pub fn pack_bytes32_to_fp5(secret: &[u8; 32]) -> [u64; 5] {
    let mut out = [0_u64; 5];
    for idx in 0..4 {
        let mut buf = [0_u8; 8];
        buf[..7].copy_from_slice(&secret[idx * 7..(idx + 1) * 7]);
        out[idx] = u64::from_le_bytes(buf);
    }
    let mut tail = [0_u8; 4];
    tail.copy_from_slice(&secret[28..32]);
    out[4] = u32::from_le_bytes(tail) as u64;
    out
}

/// Unpacks five $\mathbb{F}_p$ chunks back into 32 bytes, checking bit-width bounds.
pub fn unpack_fp5_to_bytes32(chunks: &[u64; 5]) -> Result<[u8; 32], FedLearnError> {
    let mut out = [0_u8; 32];
    for idx in 0..4 {
        if chunks[idx] >= (1_u64 << 56) {
            return Err(FedLearnError::Crypto {
                message: "reconstructed Shamir chunk exceeds 56-bit bound".to_string(),
            });
        }
        let bytes = chunks[idx].to_le_bytes();
        out[idx * 7..(idx + 1) * 7].copy_from_slice(&bytes[..7]);
    }
    if chunks[4] > (u32::MAX as u64) {
        return Err(FedLearnError::Crypto {
            message: "reconstructed Shamir tail chunk exceeds 32-bit bound".to_string(),
        });
    }
    out[28..32].copy_from_slice(&(chunks[4] as u32).to_le_bytes());
    Ok(out)
}

/// Serde helper that encodes `Vec<u64>` as decimal strings so 61-bit field elements
/// preserve exact precision across JavaScript `JSON.parse` / `JSON.stringify`.
pub mod serde_fp_vec {
    use super::*;

    pub fn serialize<S: Serializer>(values: &[u64], serializer: S) -> Result<S::Ok, S::Error> {
        let strings: Vec<String> = values.iter().map(u64::to_string).collect();
        strings.serialize(serializer)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u64>, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum U64OrString {
            Num(u64),
            Str(String),
        }
        let raw = Vec::<U64OrString>::deserialize(deserializer)?;
        raw.into_iter()
            .map(|item| match item {
                U64OrString::Num(n) => Ok(n % FP_MODULUS),
                U64OrString::Str(s) => s
                    .parse::<u64>()
                    .map(|n| n % FP_MODULUS)
                    .map_err(de::Error::custom),
            })
            .collect()
    }
}

pub mod serde_fp_arr5 {
    use super::*;

    pub fn serialize<S: Serializer>(values: &[u64; 5], serializer: S) -> Result<S::Ok, S::Error> {
        let strings: [String; 5] = std::array::from_fn(|i| values[i].to_string());
        strings.serialize(serializer)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<[u64; 5], D::Error> {
        let vec = serde_fp_vec::deserialize(deserializer)?;
        if vec.len() != 5 {
            return Err(de::Error::custom("expected exactly 5 field elements"));
        }
        Ok([vec[0], vec[1], vec[2], vec[3], vec[4]])
    }
}

/// One $(t, n)$ Shamir share of a 32-byte secret over $\mathbb{F}_p$.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretShare32 {
    /// 1-based evaluation coordinate $x \in \{1, \dots, n\}$.
    pub x: u32,
    /// Five $\mathbb{F}_p$ evaluations $f_k(x)$.
    #[serde(with = "serde_fp_arr5")]
    pub y: [u64; 5],
}

fn sample_fp_nonzero_or_zero(rng: &mut ChaCha20Rng) -> u64 {
    let mut buf = [0_u8; 16];
    rng.fill_bytes(&mut buf);
    (u128::from_le_bytes(buf) % (FP_MODULUS as u128)) as u64
}

/// Splits a 32-byte secret into `num_shares` Shamir shares requiring `threshold` shares to reconstruct.
pub fn split_secret_32(
    secret: &[u8; 32],
    threshold: usize,
    num_shares: usize,
    rng_seed: &[u8; 32],
) -> Result<Vec<SecretShare32>, FedLearnError> {
    if threshold == 0 || num_shares == 0 || threshold > num_shares {
        return Err(FedLearnError::Crypto {
            message: format!(
                "invalid Shamir parameters: threshold={threshold}, num_shares={num_shares}"
            ),
        });
    }
    let base_chunks = pack_bytes32_to_fp5(secret);
    let mut rng = ChaCha20Rng::from_seed(*rng_seed);

    let mut coeffs = vec![vec![0_u64; threshold]; 5];
    for chunk_idx in 0..5 {
        coeffs[chunk_idx][0] = base_chunks[chunk_idx];
        for coeff in coeffs[chunk_idx].iter_mut().take(threshold).skip(1) {
            *coeff = sample_fp_nonzero_or_zero(&mut rng);
        }
    }

    let mut shares = Vec::with_capacity(num_shares);
    for i in 1..=num_shares {
        let x_u64 = i as u64;
        let mut y = [0_u64; 5];
        for chunk_idx in 0..5 {
            // Horner's method: c_{t-1} x^{t-1} + ... + c_1 x + c_0
            let mut acc = 0_u64;
            for &c in coeffs[chunk_idx].iter().rev() {
                acc = fp_add(fp_mul(acc, x_u64), c);
            }
            y[chunk_idx] = acc;
        }
        shares.push(SecretShare32 { x: i as u32, y });
    }
    Ok(shares)
}

/// Reconstructs a 32-byte secret from at least `threshold` distinct Shamir shares via Lagrange interpolation at $x = 0$.
pub fn reconstruct_secret_32(
    shares: &[SecretShare32],
    threshold: usize,
) -> Result<[u8; 32], FedLearnError> {
    if threshold == 0 || shares.len() < threshold {
        return Err(FedLearnError::Crypto {
            message: format!(
                "insufficient Shamir shares: got {}, need {threshold}",
                shares.len()
            ),
        });
    }

    let selected = &shares[..threshold];
    for i in 0..selected.len() {
        if selected[i].x == 0 {
            return Err(FedLearnError::Crypto {
                message: "invalid Shamir share coordinate x=0".to_string(),
            });
        }
        for j in (i + 1)..selected.len() {
            if selected[i].x == selected[j].x {
                return Err(FedLearnError::Crypto {
                    message: format!("duplicate Shamir share coordinate x={}", selected[i].x),
                });
            }
        }
    }

    let mut chunks = [0_u64; 5];
    for i in 0..threshold {
        let xi = selected[i].x as u64;
        let mut num = 1_u64;
        let mut den = 1_u64;
        for (j, sel_j) in selected.iter().enumerate().take(threshold) {
            if i == j {
                continue;
            }
            let xj = sel_j.x as u64;
            // Basis l_i(0) = prod_{j != i} (0 - x_j) / (x_i - x_j) = prod_{j != i} x_j / (x_j - x_i)
            num = fp_mul(num, fp_neg(xj));
            den = fp_mul(den, fp_sub(xi, xj));
        }
        let lagrange_i = fp_mul(num, fp_inv(den)?);
        for chunk_idx in 0..5 {
            chunks[chunk_idx] =
                fp_add(chunks[chunk_idx], fp_mul(selected[i].y[chunk_idx], lagrange_i));
        }
    }

    unpack_fp5_to_bytes32(&chunks)
}

/// Encrypted peer-to-peer share envelope routed through the server in Round 1 (`ShareKeys`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedShareEnvelope {
    pub sender_id: String,
    pub recipient_id: String,
    /// Hex-encoded `ChaCha20Poly1305` ciphertext + 16-byte authentication tag.
    pub ciphertext_hex: String,
}

/// Plaintext share bundle delivered from `sender_id` to `recipient_id`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerSharePlaintext {
    pub round_id: String,
    pub sender_id: String,
    pub recipient_id: String,
    pub s_sk_share: SecretShare32,
    pub b_seed_share: SecretShare32,
}

fn derive_envelope_key_nonce(
    shared_secret: &[u8; 32],
    aad: &[u8],
) -> ([u8; 32], [u8; 12]) {
    let hk = Hkdf::<Sha256>::new(Some(b"fedlearn-secagg-aead-v2"), shared_secret);
    let mut key = [0_u8; 32];
    let mut nonce = [0_u8; 12];

    let mut key_info = Vec::with_capacity(4 + aad.len());
    key_info.extend_from_slice(b"key:");
    key_info.extend_from_slice(aad);

    let mut nonce_info = Vec::with_capacity(6 + aad.len());
    nonce_info.extend_from_slice(b"nonce:");
    nonce_info.extend_from_slice(aad);

    hk.expand(&key_info, &mut key).expect("aead key expand");
    hk.expand(&nonce_info, &mut nonce)
        .expect("aead nonce expand");
    (key, nonce)
}

pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn hex_decode(hex_str: &str) -> Result<Vec<u8>, FedLearnError> {
    if !hex_str.len().is_multiple_of(2) {
        return Err(FedLearnError::Crypto {
            message: "odd-length hex string".to_string(),
        });
    }
    let mut out = Vec::with_capacity(hex_str.len() / 2);
    let bytes = hex_str.as_bytes();
    for chunk in bytes.as_chunks::<2>().0 {
        let s = std::str::from_utf8(chunk).map_err(|_| FedLearnError::Crypto {
            message: "invalid utf-8 in hex string".to_string(),
        })?;
        let val = u8::from_str_radix(s, 16).map_err(|_| FedLearnError::Crypto {
            message: "invalid hex digit".to_string(),
        })?;
        out.push(val);
    }
    Ok(out)
}

pub fn hex_decode_32(hex_str: &str) -> Result<[u8; 32], FedLearnError> {
    let raw = hex_decode(hex_str)?;
    if raw.len() != 32 {
        return Err(FedLearnError::Crypto {
            message: format!("expected 32-byte hex value, got {} bytes", raw.len()),
        });
    }
    let mut arr = [0_u8; 32];
    arr.copy_from_slice(&raw);
    Ok(arr)
}

pub fn encrypt_share_envelope(
    sender_c_sk: &StaticSecret,
    recipient_c_pk: &PublicKey,
    plaintext: &PeerSharePlaintext,
) -> Result<EncryptedShareEnvelope, FedLearnError> {
    let shared = sender_c_sk.diffie_hellman(recipient_c_pk);
    let aad = format!(
        "fedlearn-secagg-share:{}:{}:{}",
        plaintext.round_id, plaintext.sender_id, plaintext.recipient_id
    );
    let (key, nonce) = derive_envelope_key_nonce(shared.as_bytes(), aad.as_bytes());
    let cipher = ChaCha20Poly1305::new((&key).into());
    let body = serde_json::to_vec(plaintext).map_err(|e| FedLearnError::Serialization {
        message: e.to_string(),
    })?;
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &body,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| FedLearnError::Crypto {
            message: "share envelope AEAD encryption failed".to_string(),
        })?;

    Ok(EncryptedShareEnvelope {
        sender_id: plaintext.sender_id.clone(),
        recipient_id: plaintext.recipient_id.clone(),
        ciphertext_hex: hex_encode(&ciphertext),
    })
}

pub fn decrypt_share_envelope(
    recipient_c_sk: &StaticSecret,
    sender_c_pk: &PublicKey,
    round_id: &str,
    envelope: &EncryptedShareEnvelope,
) -> Result<PeerSharePlaintext, FedLearnError> {
    let shared = recipient_c_sk.diffie_hellman(sender_c_pk);
    let aad = format!(
        "fedlearn-secagg-share:{round_id}:{}:{}",
        envelope.sender_id, envelope.recipient_id
    );
    let (key, nonce) = derive_envelope_key_nonce(shared.as_bytes(), aad.as_bytes());
    let cipher = ChaCha20Poly1305::new((&key).into());
    let ciphertext = hex_decode(&envelope.ciphertext_hex)?;
    let decrypted = cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| FedLearnError::Crypto {
            message: format!(
                "share envelope AEAD authentication failed from {}",
                envelope.sender_id
            ),
        })?;

    let parsed: PeerSharePlaintext =
        serde_json::from_slice(&decrypted).map_err(|e| FedLearnError::Serialization {
            message: e.to_string(),
        })?;
    if parsed.round_id != round_id
        || parsed.sender_id != envelope.sender_id
        || parsed.recipient_id != envelope.recipient_id
    {
        return Err(FedLearnError::Crypto {
            message: "share envelope metadata mismatch".to_string(),
        });
    }
    Ok(parsed)
}
