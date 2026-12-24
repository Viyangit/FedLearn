//! Layer A per-client cryptographic L2-norm bound and homomorphic Pedersen binding
//! over Ristretto255 (`curve25519-dalek`), as specified in `docs/secagg-threat-model.md` (Section 6).
//!
//! Enforces two cryptographic validity properties without revealing honest individual updates:
//! 1. **Round 2 Zero-Knowledge L2-Norm Bound**: Each client commits to its quantized pre-weighted
//!    update $\tilde{q}_u \in \mathbb{Z}^d$ in $C_u = \sum_i \tilde{q}_{u,i} G_i + r_u H$ and proves
//!    $\sum_{i=0}^{d-1} \tilde{q}_{u,i}^2 \le B_{\max}$ using batched Chaum-Pedersen multiplication
//!    proofs plus Cramer-Damgård-Schoenmakers (CDS) 1-of-2 Schnorr bit-range proofs.
//! 2. **Masked-Payload Consistency & Round 4 Homomorphic Sum Check**: Binds the $\mathbb{F}_p$-masked
//!    vector $y_u$ to $C_u$ via bounded wrap-quotient commitments $K_u$, self-mask commitment $B_u$,
//!    and pairwise mask commitments $M_{u,v}$, plus the Round 4 homomorphic sum check
//!    $\sum_{u \in U_3} C_u == \mathsf{Com}(\tilde{Q}_{\text{sum}}; R_{\text{sum}})$.

use std::sync::OnceLock;

use curve25519_dalek::{
    ristretto::{CompressedRistretto, RistrettoPoint},
    scalar::Scalar,
    traits::{Identity, MultiscalarMul},
};
use rand_chacha::ChaCha20Rng;
use rand_core::{RngCore, SeedableRng};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha512};

use crate::{
    crypto::shamir::{hex_decode_32, hex_encode, FP_MODULUS, QUANT_SCALE},
    FedLearnError,
};

/// Bit-width used for non-negative CDS bit-decomposition range proofs ($[0, 2^{96})$).
pub const RANGE_BITS: usize = 96;

/// Single 32-bit-weighted Fiat-Shamir random linear combination ruling out $\mathbb{F}_\ell$ wraparound
/// ($2^{-32}$ per-coordinate wraparound soundness with $1\times$ compact proof size).
const LINEAR_BOUND_CHECKS: usize = 1;

/// Shift $2^{93}$ applied before proving a signed linear combination lies in $[0, 2^{96})$.
const LINEAR_SHIFT: u128 = 1_u128 << 93;

const CACHED_G_COUNT: usize = 1024;

#[inline]
pub fn pedersen_generator_base() -> RistrettoPoint {
    static BASE: OnceLock<RistrettoPoint> = OnceLock::new();
    *BASE.get_or_init(|| {
        let mut h = Sha512::new();
        h.update(b"fedlearn-ristretto-gen-BASE-v2");
        let bytes: [u8; 64] = h.finalize().into();
        RistrettoPoint::from_uniform_bytes(&bytes)
    })
}

#[inline]
pub fn pedersen_generator_h() -> RistrettoPoint {
    static H_GEN: OnceLock<RistrettoPoint> = OnceLock::new();
    *H_GEN.get_or_init(|| {
        let mut h = Sha512::new();
        h.update(b"fedlearn-ristretto-gen-H-v2");
        let bytes: [u8; 64] = h.finalize().into();
        RistrettoPoint::from_uniform_bytes(&bytes)
    })
}

#[inline]
pub fn pedersen_generator_g(index: u32) -> RistrettoPoint {
    static G_TABLE: OnceLock<Vec<RistrettoPoint>> = OnceLock::new();
    if (index as usize) < CACHED_G_COUNT {
        let table = G_TABLE.get_or_init(|| {
            (0..CACHED_G_COUNT as u32)
                .map(|idx| {
                    let mut h = Sha512::new();
                    h.update(b"fedlearn-ristretto-gen-G-v2:");
                    h.update(idx.to_le_bytes());
                    let bytes: [u8; 64] = h.finalize().into();
                    RistrettoPoint::from_uniform_bytes(&bytes)
                })
                .collect()
        });
        return table[index as usize];
    }
    let mut h = Sha512::new();
    h.update(b"fedlearn-ristretto-gen-G-v2:");
    h.update(index.to_le_bytes());
    let bytes: [u8; 64] = h.finalize().into();
    RistrettoPoint::from_uniform_bytes(&bytes)
}

#[inline]
pub fn i64_to_scalar(v: i64) -> Scalar {
    if v >= 0 {
        Scalar::from(v as u64)
    } else {
        -Scalar::from(v.unsigned_abs())
    }
}

#[inline]
pub fn i128_to_scalar(v: i128) -> Scalar {
    if v >= 0 {
        Scalar::from(v as u128)
    } else {
        -Scalar::from(v.unsigned_abs())
    }
}

pub fn sample_scalar(rng: &mut ChaCha20Rng) -> Scalar {
    let mut wide = [0_u8; 64];
    rng.fill_bytes(&mut wide);
    Scalar::from_bytes_mod_order_wide(&wide)
}

pub fn random_test_scalar_from_seed_helper(tag: u8) -> Scalar {
    let mut seed = [0_u8; 32];
    seed[0] = tag;
    let mut rng = ChaCha20Rng::from_seed(seed);
    sample_scalar(&mut rng)
}

pub fn derive_deterministic_scalar(domain: &[u8], seed: &[u8; 32], context: &[u8]) -> Scalar {
    let mut h = Sha512::new();
    h.update(domain);
    h.update(b":");
    h.update(seed);
    h.update(b":");
    h.update(context);
    let wide: [u8; 64] = h.finalize().into();
    Scalar::from_bytes_mod_order_wide(&wide)
}

pub fn encode_point(pt: &RistrettoPoint) -> String {
    hex_encode(pt.compress().as_bytes())
}

pub fn decode_point(hex_str: &str) -> Result<RistrettoPoint, FedLearnError> {
    let bytes = hex_decode_32(hex_str)?;
    CompressedRistretto(bytes)
        .decompress()
        .ok_or_else(|| FedLearnError::Crypto {
            message: "invalid compressed Ristretto255 point".to_string(),
        })
}

pub fn encode_scalar(s: &Scalar) -> String {
    hex_encode(s.as_bytes())
}

pub fn decode_scalar(hex_str: &str) -> Result<Scalar, FedLearnError> {
    let bytes = hex_decode_32(hex_str)?;
    Option::from(Scalar::from_canonical_bytes(bytes)).ok_or_else(|| FedLearnError::Crypto {
        message: "non-canonical Ristretto255 scalar".to_string(),
    })
}

/// Computes $C = \sum_{i=0}^{d-1} v_i G_i + r H$ from signed integer coordinates.
pub fn commit_signed_vector(values: &[i64], blinding: &Scalar) -> RistrettoPoint {
    let mut scalars = Vec::with_capacity(values.len() + 1);
    let mut points = Vec::with_capacity(values.len() + 1);
    scalars.push(*blinding);
    points.push(pedersen_generator_h());
    for (idx, &v) in values.iter().enumerate() {
        scalars.push(i64_to_scalar(v));
        points.push(pedersen_generator_g(idx as u32));
    }
    RistrettoPoint::multiscalar_mul(&scalars, &points)
}

/// Computes $M = \sum_{i=0}^{d-1} m_i G_i + \mu H$ from unsigned $\mathbb{F}_p$ mask coordinates.
pub fn commit_fp_mask_vector(mask_fp: &[u64], blinding: &Scalar) -> RistrettoPoint {
    let mut scalars = Vec::with_capacity(mask_fp.len() + 1);
    let mut points = Vec::with_capacity(mask_fp.len() + 1);
    scalars.push(*blinding);
    points.push(pedersen_generator_h());
    for (idx, &m) in mask_fp.iter().enumerate() {
        scalars.push(Scalar::from(m));
        points.push(pedersen_generator_g(idx as u32));
    }
    RistrettoPoint::multiscalar_mul(&scalars, &points)
}

/// Computes max allowed squared quantized L2 norm $\lfloor (w_u \cdot C_{\max} \cdot Q + \text{rounding})^2 \rfloor$.
pub fn max_quantized_sq_norm(
    weight: f32,
    max_l2_norm: f32,
    dim: usize,
) -> Result<u128, FedLearnError> {
    if !weight.is_finite() || weight < 0.0 || !max_l2_norm.is_finite() || max_l2_norm <= 0.0 {
        return Err(FedLearnError::Crypto {
            message: format!(
                "invalid norm bound parameters: weight={weight}, max_l2_norm={max_l2_norm}"
            ),
        });
    }
    let bound_units = (weight as f64) * (max_l2_norm as f64) * QUANT_SCALE
        + 0.5 * (dim.max(1) as f64).sqrt()
        + 4.0;
    let sq = bound_units * bound_units;
    if !sq.is_finite() || sq >= ((1_u128 << (RANGE_BITS - 2)) as f64) {
        return Err(FedLearnError::Crypto {
            message: "max_l2_norm exceeds 94-bit quantized squared-norm range".to_string(),
        });
    }
    Ok(sq.ceil() as u128)
}

/// 1-of-2 CDS Schnorr OR-proof that $B_{\text{bit}} = b P + \gamma H$ with $b \in \{0, 1\}$.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BitOrProof {
    pub bit_commitment_hex: String,
    pub e0_hex: String,
    pub e1_hex: String,
    pub s0_hex: String,
    pub s1_hex: String,
}

/// Non-negativity proof showing a committed scalar $V \in [0, 2^{96})$ via 96-bit decomposition.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RangeProof96 {
    pub bits: Vec<BitOrProof>,
}

fn bit_or_challenge(
    context_label: &[u8],
    bit_index: u32,
    bit_comm: &RistrettoPoint,
    r0: &RistrettoPoint,
    r1: &RistrettoPoint,
) -> Scalar {
    let mut h = Sha512::new();
    h.update(b"fedlearn-cds-bitor-v2:");
    h.update(context_label);
    h.update(b":");
    h.update(bit_index.to_le_bytes());
    h.update(bit_comm.compress().as_bytes());
    h.update(r0.compress().as_bytes());
    h.update(r1.compress().as_bytes());
    let wide: [u8; 64] = h.finalize().into();
    Scalar::from_bytes_mod_order_wide(&wide)
}

fn prove_range_96(
    value: u128,
    total_blinding: &Scalar,
    context_label: &[u8],
    rng: &mut ChaCha20Rng,
) -> Result<RangeProof96, FedLearnError> {
    if value >= (1_u128 << RANGE_BITS) {
        return Err(FedLearnError::Crypto {
            message: "value exceeds [0, 2^96) range in range proof".to_string(),
        });
    }
    let p_gen = pedersen_generator_base();
    let h_gen = pedersen_generator_h();

    let mut gammas = vec![Scalar::ZERO; RANGE_BITS];
    let mut weighted_sum = Scalar::ZERO;
    let two = Scalar::from(2_u64);
    let mut pow2 = Scalar::ONE;
    for g in gammas.iter_mut().take(RANGE_BITS - 1) {
        *g = sample_scalar(rng);
        weighted_sum += pow2 * (*g);
        pow2 *= two;
    }
    gammas[RANGE_BITS - 1] = (*total_blinding - weighted_sum) * pow2.invert();

    let mut bits = Vec::with_capacity(RANGE_BITS);
    for (j, gamma_j) in gammas.iter().enumerate() {
        let b = ((value >> j) & 1) as u8;
        let b_comm = if b == 0 {
            (*gamma_j) * h_gen
        } else {
            p_gen + (*gamma_j) * h_gen
        };

        let (e0, e1, s0, s1) = if b == 0 {
            let k0 = sample_scalar(rng);
            let e1 = sample_scalar(rng);
            let s1 = sample_scalar(rng);
            let r0 = k0 * h_gen;
            let r1 = s1 * h_gen - e1 * (b_comm - p_gen);
            let e_total = bit_or_challenge(context_label, j as u32, &b_comm, &r0, &r1);
            let e0 = e_total - e1;
            let s0 = k0 + e0 * (*gamma_j);
            (e0, e1, s0, s1)
        } else {
            let e0 = sample_scalar(rng);
            let s0 = sample_scalar(rng);
            let k1 = sample_scalar(rng);
            let r0 = s0 * h_gen - e0 * b_comm;
            let r1 = k1 * h_gen;
            let e_total = bit_or_challenge(context_label, j as u32, &b_comm, &r0, &r1);
            let e1 = e_total - e0;
            let s1 = k1 + e1 * (*gamma_j);
            (e0, e1, s0, s1)
        };

        bits.push(BitOrProof {
            bit_commitment_hex: encode_point(&b_comm),
            e0_hex: encode_scalar(&e0),
            e1_hex: encode_scalar(&e1),
            s0_hex: encode_scalar(&s0),
            s1_hex: encode_scalar(&s1),
        });
    }

    Ok(RangeProof96 { bits })
}

fn verify_range_96(
    expected_commitment: &RistrettoPoint,
    proof: &RangeProof96,
    context_label: &[u8],
) -> Result<(), FedLearnError> {
    if proof.bits.len() != RANGE_BITS {
        return Err(FedLearnError::Crypto {
            message: format!(
                "invalid range proof bit count: got {}, expected {RANGE_BITS}",
                proof.bits.len()
            ),
        });
    }
    let p_gen = pedersen_generator_base();
    let h_gen = pedersen_generator_h();
    let two = Scalar::from(2_u64);
    let mut pow2 = Scalar::ONE;
    let mut sum_comm = RistrettoPoint::identity();

    for (j, bit) in proof.bits.iter().enumerate() {
        let b_comm = decode_point(&bit.bit_commitment_hex)?;
        let e0 = decode_scalar(&bit.e0_hex)?;
        let e1 = decode_scalar(&bit.e1_hex)?;
        let s0 = decode_scalar(&bit.s0_hex)?;
        let s1 = decode_scalar(&bit.s1_hex)?;

        let r0 = s0 * h_gen - e0 * b_comm;
        let r1 = s1 * h_gen - e1 * (b_comm - p_gen);
        let expected_e = bit_or_challenge(context_label, j as u32, &b_comm, &r0, &r1);
        if e0 + e1 != expected_e {
            return Err(FedLearnError::Crypto {
                message: format!("bit OR-proof challenge mismatch at bit {j}"),
            });
        }

        sum_comm += pow2 * b_comm;
        pow2 *= two;
    }

    if sum_comm != *expected_commitment {
        return Err(FedLearnError::Crypto {
            message: "bit-decomposition commitment sum mismatch in range proof".to_string(),
        });
    }
    Ok(())
}

/// Per-coordinate Chaum-Pedersen openings proving $D_i = q_i P + \alpha_i H$ and $E_i = q_i^2 P + \beta_i H$.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoordinateSquareProof {
    pub d_hex: String,
    pub e_hex: String,
    pub r_d_hex: String,
    pub r_e_hex: String,
    pub z_q_hex: String,
    pub z_alpha_hex: String,
    pub z_delta_hex: String,
}

/// Per-coordinate opening for bounded wrap-quotient $K_u = \sum_i k_i G_i + \kappa H$.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotientCoordProof {
    pub d_hex: String,
    pub r_d_hex: String,
    pub z_k_hex: String,
    pub z_alpha_hex: String,
}

/// Zero-knowledge L2-norm bound proof for a quantized vector committed in `vector_commitment_hex`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NormBoundProof {
    pub r_c_hex: String,
    pub z_r_hex: String,
    pub coords: Vec<CoordinateSquareProof>,
    pub slack_range: RangeProof96,
    pub linear_ranges: Vec<RangeProof96>,
}

/// Bounded integer proof on the $\mathbb{F}_p$-wraparound quotient commitment $K_u$.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotientBoundProof {
    pub k_commitment_hex: String,
    pub r_k_hex: String,
    pub z_kappa_hex: String,
    pub coords: Vec<QuotientCoordProof>,
    pub linear_ranges: Vec<RangeProof96>,
}

fn derive_linear_weights(seed_challenge: &Scalar, trial: u32, dim: usize) -> Vec<u64> {
    let mut out = Vec::with_capacity(dim);
    let mut counter = 0_u32;
    while out.len() < dim {
        let mut h = Sha512::new();
        h.update(b"fedlearn-linear-weights-v2:");
        h.update(seed_challenge.as_bytes());
        h.update(trial.to_le_bytes());
        h.update(counter.to_le_bytes());
        let block: [u8; 64] = h.finalize().into();
        for chunk in block.as_chunks::<4>().0 {
            if out.len() == dim {
                break;
            }
            let w = (u32::from_le_bytes(*chunk) as u64) + 1;
            out.push(w);
        }
        counter += 1;
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn norm_fiat_shamir_challenge(
    round_id: &str,
    device_id: &str,
    max_sq_norm: u128,
    c_u: &RistrettoPoint,
    r_c: &RistrettoPoint,
    d_pts: &[RistrettoPoint],
    e_pts: &[RistrettoPoint],
    rd_pts: &[RistrettoPoint],
    re_pts: &[RistrettoPoint],
) -> Scalar {
    let mut h = Sha512::new();
    h.update(b"fedlearn-normproof-fs-v2:");
    h.update(round_id.as_bytes());
    h.update(b":");
    h.update(device_id.as_bytes());
    h.update(b":");
    h.update(max_sq_norm.to_le_bytes());
    h.update(c_u.compress().as_bytes());
    h.update(r_c.compress().as_bytes());
    for i in 0..d_pts.len() {
        h.update(d_pts[i].compress().as_bytes());
        h.update(e_pts[i].compress().as_bytes());
        h.update(rd_pts[i].compress().as_bytes());
        h.update(re_pts[i].compress().as_bytes());
    }
    let wide: [u8; 64] = h.finalize().into();
    Scalar::from_bytes_mod_order_wide(&wide)
}

/// Generates a zero-knowledge proof that `quantized` satisfies $\sum_i q_i^2 \le \text{max\_sq\_norm}$
/// and opens `vector_commitment` under `blinding_r`.
pub fn prove_l2_norm_bound(
    round_id: &str,
    device_id: &str,
    quantized: &[i64],
    blinding_r: &Scalar,
    vector_commitment: &RistrettoPoint,
    max_sq_norm: u128,
    rng_seed: &[u8; 32],
) -> Result<NormBoundProof, FedLearnError> {
    if max_sq_norm >= (1_u128 << (RANGE_BITS - 1)) {
        return Err(FedLearnError::Crypto {
            message: "max_sq_norm out of range for 96-bit proof".to_string(),
        });
    }

    let mut sq_sum: u128 = 0;
    for &q in quantized {
        let q_abs = q.unsigned_abs() as u128;
        let q_sq = q_abs.checked_mul(q_abs).ok_or_else(|| FedLearnError::Crypto {
            message: "coordinate square overflow".to_string(),
        })?;
        sq_sum = sq_sum.checked_add(q_sq).ok_or_else(|| FedLearnError::Crypto {
            message: "squared norm sum overflow".to_string(),
        })?;
    }
    if sq_sum > max_sq_norm {
        return Err(FedLearnError::Crypto {
            message: format!(
                "client update L2 norm exceeds bound: sq_sum={sq_sum} > max_sq_norm={max_sq_norm}"
            ),
        });
    }

    let mut rng = ChaCha20Rng::from_seed(*rng_seed);
    let p_gen = pedersen_generator_base();
    let h_gen = pedersen_generator_h();
    let dim = quantized.len();

    let mut alphas = Vec::with_capacity(dim);
    let mut betas = Vec::with_capacity(dim);
    let mut k_qs = Vec::with_capacity(dim);
    let mut k_alphas = Vec::with_capacity(dim);
    let mut k_deltas = Vec::with_capacity(dim);

    let mut d_pts = Vec::with_capacity(dim);
    let mut e_pts = Vec::with_capacity(dim);
    let mut rd_pts = Vec::with_capacity(dim);
    let mut re_pts = Vec::with_capacity(dim);

    let k_r = sample_scalar(&mut rng);
    let mut r_c = k_r * h_gen;

    for (idx, &q) in quantized.iter().enumerate() {
        let q_s = i64_to_scalar(q);
        let q_sq_s = q_s * q_s;
        let alpha = sample_scalar(&mut rng);
        let beta = sample_scalar(&mut rng);
        let d_i = q_s * p_gen + alpha * h_gen;
        let e_i = q_sq_s * p_gen + beta * h_gen;

        let k_q = sample_scalar(&mut rng);
        let k_alpha = sample_scalar(&mut rng);
        let k_delta = sample_scalar(&mut rng);

        let r_d = k_q * p_gen + k_alpha * h_gen;
        let r_e = k_q * d_i + k_delta * h_gen;
        r_c += k_q * pedersen_generator_g(idx as u32);

        alphas.push(alpha);
        betas.push(beta);
        k_qs.push(k_q);
        k_alphas.push(k_alpha);
        k_deltas.push(k_delta);
        d_pts.push(d_i);
        e_pts.push(e_i);
        rd_pts.push(r_d);
        re_pts.push(r_e);
    }

    let challenge = norm_fiat_shamir_challenge(
        round_id,
        device_id,
        max_sq_norm,
        vector_commitment,
        &r_c,
        &d_pts,
        &e_pts,
        &rd_pts,
        &re_pts,
    );

    let mut coords = Vec::with_capacity(dim);
    let mut beta_sum = Scalar::ZERO;
    for idx in 0..dim {
        let q_s = i64_to_scalar(quantized[idx]);
        let z_q = k_qs[idx] + challenge * q_s;
        let z_alpha = k_alphas[idx] + challenge * alphas[idx];
        let delta_i = betas[idx] - q_s * alphas[idx];
        let z_delta = k_deltas[idx] + challenge * delta_i;
        beta_sum += betas[idx];

        coords.push(CoordinateSquareProof {
            d_hex: encode_point(&d_pts[idx]),
            e_hex: encode_point(&e_pts[idx]),
            r_d_hex: encode_point(&rd_pts[idx]),
            r_e_hex: encode_point(&re_pts[idx]),
            z_q_hex: encode_scalar(&z_q),
            z_alpha_hex: encode_scalar(&z_alpha),
            z_delta_hex: encode_scalar(&z_delta),
        });
    }
    let z_r = k_r + challenge * (*blinding_r);

    let slack_val = max_sq_norm - sq_sum;
    let slack_blinding = -beta_sum;
    let slack_ctx = format!("slack:{round_id}:{device_id}");
    let slack_range = prove_range_96(slack_val, &slack_blinding, slack_ctx.as_bytes(), &mut rng)?;

    let mut linear_ranges = Vec::with_capacity(LINEAR_BOUND_CHECKS);
    for trial in 0..LINEAR_BOUND_CHECKS {
        let weights = derive_linear_weights(&challenge, trial as u32, dim);
        let mut lin_val: i128 = LINEAR_SHIFT as i128;
        let mut lin_blind = Scalar::ZERO;
        for idx in 0..dim {
            lin_val += (weights[idx] as i128) * (quantized[idx] as i128);
            lin_blind += Scalar::from(weights[idx]) * alphas[idx];
        }
        if lin_val < 0 || (lin_val as u128) >= (1_u128 << RANGE_BITS) {
            return Err(FedLearnError::Crypto {
                message: "linear anti-wraparound combination out of range".to_string(),
            });
        }
        let lin_ctx = format!("lin:{round_id}:{device_id}:{trial}");
        linear_ranges.push(prove_range_96(
            lin_val as u128,
            &lin_blind,
            lin_ctx.as_bytes(),
            &mut rng,
        )?);
    }

    Ok(NormBoundProof {
        r_c_hex: encode_point(&r_c),
        z_r_hex: encode_scalar(&z_r),
        coords,
        slack_range,
        linear_ranges,
    })
}

/// Verifies a Round 2 `NormBoundProof` against `vector_commitment` and `max_sq_norm`.
pub fn verify_l2_norm_bound(
    round_id: &str,
    device_id: &str,
    dim: usize,
    vector_commitment: &RistrettoPoint,
    max_sq_norm: u128,
    proof: &NormBoundProof,
) -> Result<(), FedLearnError> {
    if proof.coords.len() != dim {
        return Err(FedLearnError::Crypto {
            message: format!(
                "norm proof dimension mismatch: got {}, expected {dim}",
                proof.coords.len()
            ),
        });
    }
    if proof.linear_ranges.len() != LINEAR_BOUND_CHECKS {
        return Err(FedLearnError::Crypto {
            message: "norm proof missing linear anti-wraparound checks".to_string(),
        });
    }
    if max_sq_norm >= (1_u128 << (RANGE_BITS - 1)) {
        return Err(FedLearnError::Crypto {
            message: "max_sq_norm exceeds allowed range".to_string(),
        });
    }

    let p_gen = pedersen_generator_base();
    let h_gen = pedersen_generator_h();
    let r_c = decode_point(&proof.r_c_hex)?;
    let z_r = decode_scalar(&proof.z_r_hex)?;

    let mut d_pts = Vec::with_capacity(dim);
    let mut e_pts = Vec::with_capacity(dim);
    let mut rd_pts = Vec::with_capacity(dim);
    let mut re_pts = Vec::with_capacity(dim);
    let mut z_qs = Vec::with_capacity(dim);
    let mut z_alphas = Vec::with_capacity(dim);
    let mut z_deltas = Vec::with_capacity(dim);

    for c in &proof.coords {
        d_pts.push(decode_point(&c.d_hex)?);
        e_pts.push(decode_point(&c.e_hex)?);
        rd_pts.push(decode_point(&c.r_d_hex)?);
        re_pts.push(decode_point(&c.r_e_hex)?);
        z_qs.push(decode_scalar(&c.z_q_hex)?);
        z_alphas.push(decode_scalar(&c.z_alpha_hex)?);
        z_deltas.push(decode_scalar(&c.z_delta_hex)?);
    }

    let challenge = norm_fiat_shamir_challenge(
        round_id,
        device_id,
        max_sq_norm,
        vector_commitment,
        &r_c,
        &d_pts,
        &e_pts,
        &rd_pts,
        &re_pts,
    );

    let mut lhs_c = z_r * h_gen;
    let mut e_sum = RistrettoPoint::identity();
    for idx in 0..dim {
        lhs_c += z_qs[idx] * pedersen_generator_g(idx as u32);

        let lhs_d = z_qs[idx] * p_gen + z_alphas[idx] * h_gen;
        let rhs_d = rd_pts[idx] + challenge * d_pts[idx];
        if lhs_d != rhs_d {
            return Err(FedLearnError::Crypto {
                message: format!("coordinate Pedersen proof failed at index {idx}"),
            });
        }

        let lhs_e = z_qs[idx] * d_pts[idx] + z_deltas[idx] * h_gen;
        let rhs_e = re_pts[idx] + challenge * e_pts[idx];
        if lhs_e != rhs_e {
            return Err(FedLearnError::Crypto {
                message: format!("coordinate square proof failed at index {idx}"),
            });
        }

        e_sum += e_pts[idx];
    }

    if lhs_c != r_c + challenge * (*vector_commitment) {
        return Err(FedLearnError::Crypto {
            message: "vector commitment linkage check failed in norm proof".to_string(),
        });
    }

    let c_slack = Scalar::from(max_sq_norm) * p_gen - e_sum;
    let slack_ctx = format!("slack:{round_id}:{device_id}");
    verify_range_96(&c_slack, &proof.slack_range, slack_ctx.as_bytes())?;

    let shift_pt = Scalar::from(LINEAR_SHIFT) * p_gen;
    for (trial, lin_proof) in proof.linear_ranges.iter().enumerate() {
        let weights = derive_linear_weights(&challenge, trial as u32, dim);
        let mut expected_lin_comm = shift_pt;
        for idx in 0..dim {
            expected_lin_comm += Scalar::from(weights[idx]) * d_pts[idx];
        }
        let lin_ctx = format!("lin:{round_id}:{device_id}:{trial}");
        verify_range_96(&expected_lin_comm, lin_proof, lin_ctx.as_bytes())?;
    }

    Ok(())
}

fn quotient_fiat_shamir_challenge(
    round_id: &str,
    device_id: &str,
    k_comm: &RistrettoPoint,
    r_k: &RistrettoPoint,
    d_pts: &[RistrettoPoint],
    rd_pts: &[RistrettoPoint],
) -> Scalar {
    let mut h = Sha512::new();
    h.update(b"fedlearn-quotproof-fs-v2:");
    h.update(round_id.as_bytes());
    h.update(b":");
    h.update(device_id.as_bytes());
    h.update(k_comm.compress().as_bytes());
    h.update(r_k.compress().as_bytes());
    for i in 0..d_pts.len() {
        h.update(d_pts[i].compress().as_bytes());
        h.update(rd_pts[i].compress().as_bytes());
    }
    let wide: [u8; 64] = h.finalize().into();
    Scalar::from_bytes_mod_order_wide(&wide)
}

/// Proves that $K_u = \sum_i k_i G_i + \kappa H$ opens to small integer quotients $|k_i| \ll \ell / p$.
pub fn prove_quotient_bound(
    round_id: &str,
    device_id: &str,
    quotients: &[i64],
    blinding_kappa: &Scalar,
    rng_seed: &[u8; 32],
) -> Result<(RistrettoPoint, QuotientBoundProof), FedLearnError> {
    let mut rng = ChaCha20Rng::from_seed(*rng_seed);
    let p_gen = pedersen_generator_base();
    let h_gen = pedersen_generator_h();
    let dim = quotients.len();

    let k_comm = commit_signed_vector(quotients, blinding_kappa);
    let k_kappa = sample_scalar(&mut rng);
    let mut r_k = k_kappa * h_gen;

    let mut alphas = Vec::with_capacity(dim);
    let mut k_ks = Vec::with_capacity(dim);
    let mut k_alphas = Vec::with_capacity(dim);
    let mut d_pts = Vec::with_capacity(dim);
    let mut rd_pts = Vec::with_capacity(dim);

    for (idx, &kv) in quotients.iter().enumerate() {
        let k_s = i64_to_scalar(kv);
        let alpha = sample_scalar(&mut rng);
        let d_i = k_s * p_gen + alpha * h_gen;
        let n_k = sample_scalar(&mut rng);
        let n_a = sample_scalar(&mut rng);
        let r_d = n_k * p_gen + n_a * h_gen;
        r_k += n_k * pedersen_generator_g(idx as u32);

        alphas.push(alpha);
        k_ks.push(n_k);
        k_alphas.push(n_a);
        d_pts.push(d_i);
        rd_pts.push(r_d);
    }

    let challenge =
        quotient_fiat_shamir_challenge(round_id, device_id, &k_comm, &r_k, &d_pts, &rd_pts);

    let mut coords = Vec::with_capacity(dim);
    for idx in 0..dim {
        let k_s = i64_to_scalar(quotients[idx]);
        coords.push(QuotientCoordProof {
            d_hex: encode_point(&d_pts[idx]),
            r_d_hex: encode_point(&rd_pts[idx]),
            z_k_hex: encode_scalar(&(k_ks[idx] + challenge * k_s)),
            z_alpha_hex: encode_scalar(&(k_alphas[idx] + challenge * alphas[idx])),
        });
    }
    let z_kappa = k_kappa + challenge * (*blinding_kappa);

    let mut linear_ranges = Vec::with_capacity(LINEAR_BOUND_CHECKS);
    for trial in 0..LINEAR_BOUND_CHECKS {
        let weights = derive_linear_weights(&challenge, (100 + trial) as u32, dim);
        let mut lin_val: i128 = LINEAR_SHIFT as i128;
        let mut lin_blind = Scalar::ZERO;
        for idx in 0..dim {
            lin_val += (weights[idx] as i128) * (quotients[idx] as i128);
            lin_blind += Scalar::from(weights[idx]) * alphas[idx];
        }
        if lin_val < 0 || (lin_val as u128) >= (1_u128 << RANGE_BITS) {
            return Err(FedLearnError::Crypto {
                message: "quotient linear bound out of range".to_string(),
            });
        }
        let ctx = format!("quotlin:{round_id}:{device_id}:{trial}");
        linear_ranges.push(prove_range_96(
            lin_val as u128,
            &lin_blind,
            ctx.as_bytes(),
            &mut rng,
        )?);
    }

    Ok((
        k_comm,
        QuotientBoundProof {
            k_commitment_hex: encode_point(&k_comm),
            r_k_hex: encode_point(&r_k),
            z_kappa_hex: encode_scalar(&z_kappa),
            coords,
            linear_ranges,
        },
    ))
}

/// Verifies `QuotientBoundProof` and returns the validated commitment $K_u$.
pub fn verify_quotient_bound(
    round_id: &str,
    device_id: &str,
    dim: usize,
    proof: &QuotientBoundProof,
) -> Result<RistrettoPoint, FedLearnError> {
    if proof.coords.len() != dim || proof.linear_ranges.len() != LINEAR_BOUND_CHECKS {
        return Err(FedLearnError::Crypto {
            message: "invalid quotient bound proof structure".to_string(),
        });
    }
    let p_gen = pedersen_generator_base();
    let h_gen = pedersen_generator_h();
    let k_comm = decode_point(&proof.k_commitment_hex)?;
    let r_k = decode_point(&proof.r_k_hex)?;
    let z_kappa = decode_scalar(&proof.z_kappa_hex)?;

    let mut d_pts = Vec::with_capacity(dim);
    let mut rd_pts = Vec::with_capacity(dim);
    let mut z_ks = Vec::with_capacity(dim);
    let mut z_alphas = Vec::with_capacity(dim);
    for c in &proof.coords {
        d_pts.push(decode_point(&c.d_hex)?);
        rd_pts.push(decode_point(&c.r_d_hex)?);
        z_ks.push(decode_scalar(&c.z_k_hex)?);
        z_alphas.push(decode_scalar(&c.z_alpha_hex)?);
    }

    let challenge =
        quotient_fiat_shamir_challenge(round_id, device_id, &k_comm, &r_k, &d_pts, &rd_pts);

    let mut lhs_k = z_kappa * h_gen;
    for idx in 0..dim {
        lhs_k += z_ks[idx] * pedersen_generator_g(idx as u32);
        if z_ks[idx] * p_gen + z_alphas[idx] * h_gen != rd_pts[idx] + challenge * d_pts[idx] {
            return Err(FedLearnError::Crypto {
                message: format!("quotient coordinate proof failed at index {idx}"),
            });
        }
    }
    if lhs_k != r_k + challenge * k_comm {
        return Err(FedLearnError::Crypto {
            message: "quotient vector commitment linkage failed".to_string(),
        });
    }

    let shift_pt = Scalar::from(LINEAR_SHIFT) * p_gen;
    for (trial, lin_proof) in proof.linear_ranges.iter().enumerate() {
        let weights = derive_linear_weights(&challenge, (100 + trial) as u32, dim);
        let mut expected_comm = shift_pt;
        for idx in 0..dim {
            expected_comm += Scalar::from(weights[idx]) * d_pts[idx];
        }
        let ctx = format!("quotlin:{round_id}:{device_id}:{trial}");
        verify_range_96(&expected_comm, lin_proof, ctx.as_bytes())?;
    }

    Ok(k_comm)
}

/// Checks per-client algebraic consistency between masked vector $y_u$ and commitments:
/// $\sum_i y_{u,i} G_i + \sigma_u H == C_u + B_u - p K_u + \sum_{u < v} M_{u,v} - \sum_{u > v} M_{v,u}$.
pub fn verify_masked_commitment_relation(
    masked_vector: &[u64],
    sigma_u: &Scalar,
    c_u: &RistrettoPoint,
    b_u: &RistrettoPoint,
    k_u: &RistrettoPoint,
    added_peer_masks: &[RistrettoPoint],
    subtracted_peer_masks: &[RistrettoPoint],
) -> Result<(), FedLearnError> {
    let lhs = commit_fp_mask_vector(masked_vector, sigma_u);
    let mut rhs = *c_u + *b_u - Scalar::from(FP_MODULUS) * (*k_u);
    for m in added_peer_masks {
        rhs += *m;
    }
    for m in subtracted_peer_masks {
        rhs -= *m;
    }
    if lhs != rhs {
        return Err(FedLearnError::Crypto {
            message: "masked vector does not match committed input and mask commitments".to_string(),
        });
    }
    Ok(())
}

/// Verifies the Round 4 aggregate homomorphic Pedersen sum check:
/// $\sum_{u \in U_3} C_u == \sum_i \text{centered}(\tilde{Q}_{\text{sum}, i}) G_i + R_{\text{sum}} H$.
pub fn verify_aggregate_pedersen_sum(
    survivor_commitments: &[RistrettoPoint],
    unmasked_centered_sum: &[i64],
    unmasked_blinding_sum: &Scalar,
) -> Result<(), FedLearnError> {
    let mut lhs = RistrettoPoint::identity();
    for c in survivor_commitments {
        lhs += *c;
    }
    let rhs = commit_signed_vector(unmasked_centered_sum, unmasked_blinding_sum);
    if lhs != rhs {
        return Err(FedLearnError::Crypto {
            message: "Round 4 homomorphic Pedersen sum check failed".to_string(),
        });
    }
    Ok(())
}
