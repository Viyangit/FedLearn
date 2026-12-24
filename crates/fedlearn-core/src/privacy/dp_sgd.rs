use rand_chacha::ChaCha20Rng;
use rand_core::{RngCore, SeedableRng};
use serde::{Deserialize, Serialize};

use crate::determinism::deterministic_rng;
use crate::FedLearnError;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DpSgdStepResult {
    pub clipped_average: Vec<f32>,
    pub epsilon_cost_hint: f64,
}

/// Uniform sample in the open interval (0, 1) with 53 bits of randomness.
fn uniform_open01(rng: &mut ChaCha20Rng) -> f64 {
    let bits = rng.next_u64() >> 11; // 53 bits
    (bits as f64 + 0.5) / 9_007_199_254_740_992.0
}

/// Fill `out` with i.i.d. N(0, 1) samples using Box-Muller.
fn fill_standard_normal(rng: &mut ChaCha20Rng, out: &mut [f64]) {
    let mut i = 0;
    while i < out.len() {
        let u1 = uniform_open01(rng);
        let u2 = uniform_open01(rng);
        let r = (-2.0 * u1.ln()).sqrt();
        let theta = 2.0 * std::f64::consts::PI * u2;
        out[i] = r * theta.cos();
        if i + 1 < out.len() {
            out[i + 1] = r * theta.sin();
        }
        i += 2;
    }
}

fn clip_and_average(
    gradients: &[Vec<f32>],
    clip_norm: f32,
) -> Result<Vec<f32>, FedLearnError> {
    let dim = gradients[0].len();
    let mut accum = vec![0.0_f32; dim];
    for g in gradients {
        if g.len() != dim {
            return Err(FedLearnError::DimensionMismatch);
        }
        let norm = g.iter().map(|v| v * v).sum::<f32>().sqrt();
        let scale = (clip_norm / (norm + 1e-8)).min(1.0);
        for (i, val) in g.iter().enumerate() {
            accum[i] += val * scale;
        }
    }
    let n = gradients.len() as f32;
    for a in &mut accum {
        *a /= n;
    }
    Ok(accum)
}

fn validate(clip_norm: f32, noise_multiplier: f32) -> Result<(), FedLearnError> {
    if !(clip_norm > 0.0) || !clip_norm.is_finite() {
        return Err(FedLearnError::InvalidClipNorm { clip_norm });
    }
    if !(noise_multiplier >= 0.0) || !noise_multiplier.is_finite() {
        return Err(FedLearnError::InvalidNoiseMultiplier { noise_multiplier });
    }
    Ok(())
}

fn dp_sgd_with_rng(
    gradients: &[Vec<f32>],
    clip_norm: f32,
    noise_multiplier: f32,
    rng: &mut ChaCha20Rng,
) -> Result<DpSgdStepResult, FedLearnError> {
    validate(clip_norm, noise_multiplier)?;
    if gradients.is_empty() {
        return Ok(DpSgdStepResult {
            clipped_average: vec![],
            epsilon_cost_hint: 0.0,
        });
    }

    let mut avg = clip_and_average(gradients, clip_norm)?;

    if noise_multiplier > 0.0 {
        // Gaussian mechanism on the average of n clipped gradients: sensitivity = clip_norm / n.
        let sigma = (noise_multiplier as f64 * clip_norm as f64) / gradients.len() as f64;
        let mut noise = vec![0.0_f64; avg.len()];
        fill_standard_normal(rng, &mut noise);
        for (a, z) in avg.iter_mut().zip(noise.iter()) {
            *a += (sigma * z) as f32;
        }
    }

    Ok(DpSgdStepResult {
        clipped_average: avg,
        epsilon_cost_hint: (noise_multiplier as f64 + 1.0) / 100.0,
    })
}

/// DP-SGD step with noise seeded from `(device_secret, round)` (reproducible per device and round).
pub fn dp_sgd_step_seeded(
    gradients: &[Vec<f32>],
    clip_norm: f32,
    noise_multiplier: f32,
    device_secret: &[u8],
    round: u64,
) -> Result<DpSgdStepResult, FedLearnError> {
    let mut rng = deterministic_rng(device_secret, round)?;
    dp_sgd_with_rng(gradients, clip_norm, noise_multiplier, &mut rng)
}

/// DP-SGD step with a fresh random seed from the OS CSPRNG.
#[cfg(not(target_arch = "wasm32"))]
pub fn dp_sgd_step(
    gradients: &[Vec<f32>],
    clip_norm: f32,
    noise_multiplier: f32,
) -> Result<DpSgdStepResult, FedLearnError> {
    let mut seed = [0_u8; 32];
    getrandom::getrandom(&mut seed).map_err(|e| FedLearnError::Crypto {
        message: format!("OS randomness unavailable: {e}"),
    })?;
    let mut rng = ChaCha20Rng::from_seed(seed);
    dp_sgd_with_rng(gradients, clip_norm, noise_multiplier, &mut rng)
}

/// On wasm32 there is no implicit OS entropy source; use [`dp_sgd_step_seeded`] with host entropy.
#[cfg(target_arch = "wasm32")]
pub fn dp_sgd_step(
    gradients: &[Vec<f32>],
    clip_norm: f32,
    noise_multiplier: f32,
) -> Result<DpSgdStepResult, FedLearnError> {
    validate(clip_norm, noise_multiplier)?;
    if noise_multiplier > 0.0 {
        return Err(FedLearnError::Crypto {
            message: "dp_sgd_step needs host entropy on wasm32; call dp_sgd_step_seeded".into(),
        });
    }
    let mut rng = ChaCha20Rng::from_seed([0_u8; 32]);
    dp_sgd_with_rng(gradients, clip_norm, noise_multiplier, &mut rng)
}
