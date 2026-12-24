//! Layer B malicious-update defenses for Secure Aggregation (`docs/secagg-threat-model.md`, Section 6):
//! 1. Random per-round cohort bucketing so large rounds unmask multiple bounded cohort aggregates
//!    without exposing individual client updates.
//! 2. Smoothed Weiszfeld **Geometric Median** and coordinate-wise trimmed mean across cohort aggregates
//!    to suppress norm-bounded sign-flipping cohorts (`-C_max`).
//! 3. Non-private **held-out proxy validation loss gating** (`ProxyValidationGate`) to block
//!    rounds or cohorts whose aggregate degrades validation loss beyond tolerance.
//!
//! Note: Client-supplied `CountSketch` consensus filtering is retired from SecAgg security
//! enforcement because client sketches are forgeable without zero-knowledge proofs.

use std::collections::HashSet;

use fedlearn_core::crypto::sketch::cosine_similarity;
use rand_chacha::ChaCha20Rng;
use rand_core::{RngCore, SeedableRng};
use serde::{Deserialize, Serialize};

/// Randomly partitions `participant_ids` into balanced cohorts of size `>= min_cohort_size`
/// whenever `participant_ids.len() >= 2 * min_cohort_size`, else returns a single cohort.
pub fn partition_into_cohorts(
    participant_ids: &[String],
    min_cohort_size: usize,
    round_seed: &[u8; 32],
) -> Vec<Vec<String>> {
    let min_size = min_cohort_size.max(2);
    if participant_ids.is_empty() {
        return Vec::new();
    }
    let mut shuffled = participant_ids.to_vec();
    shuffled.sort();

    let mut rng = ChaCha20Rng::from_seed(*round_seed);
    for i in (1..shuffled.len()).rev() {
        let j = (rng.next_u64() as usize) % (i + 1);
        shuffled.swap(i, j);
    }

    let n = shuffled.len();
    if n < 2 * min_size {
        shuffled.sort();
        return vec![shuffled];
    }

    let num_cohorts = n / min_size;
    let base_size = n / num_cohorts;
    let remainder = n % num_cohorts;

    let mut cohorts = Vec::with_capacity(num_cohorts);
    let mut offset = 0;
    for k in 0..num_cohorts {
        let size = base_size + usize::from(k < remainder);
        let mut group = shuffled[offset..offset + size].to_vec();
        group.sort();
        cohorts.push(group);
        offset += size;
    }
    cohorts
}

/// Smoothed Weiszfeld Geometric Median over cohort aggregates $\bar{x}_1, \dots, \bar{x}_K$.
///
/// Minimizes $\sum_{k=1}^K \sqrt{\|z - \bar{x}_k\|_2^2 + \nu^2}$ so a minority of cohorts
/// skewed by norm-bounded directional poisoning (`-C_max`) cannot pull the global update
/// away from honest majority cohorts.
pub fn geometric_median_weiszfeld(
    cohort_aggregates: &[Vec<f32>],
    max_iters: usize,
    tol: f32,
) -> Vec<f32> {
    if cohort_aggregates.is_empty() {
        return Vec::new();
    }
    if cohort_aggregates.len() == 1 {
        return cohort_aggregates[0].clone();
    }
    let dim = cohort_aggregates[0].len();
    if dim == 0 {
        return Vec::new();
    }

    // Initialize at coordinate-wise mean.
    let k_f64 = cohort_aggregates.len() as f64;
    let mut est: Vec<f64> = (0..dim)
        .map(|i| cohort_aggregates.iter().map(|v| v[i] as f64).sum::<f64>() / k_f64)
        .collect();

    let smoothing = 1e-6_f64;
    let iters = max_iters.max(1);
    let tol_f64 = (tol.max(1e-8)) as f64;

    for _ in 0..iters {
        let mut num = vec![0.0_f64; dim];
        let mut den = 0.0_f64;

        for pt in cohort_aggregates {
            let sq_dist: f64 = (0..dim)
                .map(|i| {
                    let diff = est[i] - (pt[i] as f64);
                    diff * diff
                })
                .sum();
            let dist = (sq_dist + smoothing * smoothing).sqrt();
            let inv_d = 1.0 / dist;
            den += inv_d;
            for i in 0..dim {
                num[i] += (pt[i] as f64) * inv_d;
            }
        }

        if den <= 0.0 {
            break;
        }
        let mut shift_sq = 0.0_f64;
        for i in 0..dim {
            let next_i = num[i] / den;
            let diff = next_i - est[i];
            shift_sq += diff * diff;
            est[i] = next_i;
        }
        if shift_sq.sqrt() <= tol_f64 {
            break;
        }
    }

    est.into_iter().map(|x| x as f32).collect()
}

/// Coordinate-wise $\beta$-trimmed mean across cohort aggregates (`trim_fraction` in `[0.0, 0.49)`).
pub fn coordinate_trimmed_mean(cohort_aggregates: &[Vec<f32>], trim_fraction: f32) -> Vec<f32> {
    if cohort_aggregates.is_empty() {
        return Vec::new();
    }
    let k = cohort_aggregates.len();
    let dim = cohort_aggregates[0].len();
    let trim = ((k as f32 * trim_fraction.clamp(0.0, 0.49)).floor() as usize).min((k - 1) / 2);
    let keep = k - 2 * trim;

    let mut out = vec![0.0_f32; dim];
    let mut col = Vec::with_capacity(k);
    for i in 0..dim {
        col.clear();
        for v in cohort_aggregates {
            col.push(v[i]);
        }
        col.sort_by(|a, b| a.total_cmp(b));
        let sum: f32 = col[trim..(k - trim)].iter().sum();
        out[i] = sum / (keep as f32);
    }
    out
}

/// One non-private linear regression / probe sample in the server's held-out proxy validation set.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyProbe {
    pub features: Vec<f32>,
    pub target: f32,
}

/// Held-out public proxy validation gate preventing poisoned aggregates from degrading global loss.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyValidationGate {
    pub current_weights: Vec<f32>,
    pub probes: Vec<ProxyProbe>,
    /// Maximum tolerated increase in proxy MSE (`0.0` requires non-increasing validation loss).
    pub max_loss_regression: f32,
}

/// Verdict returned by `ProxyValidationGate::evaluate_delta`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProxyGateVerdict {
    pub accepted: bool,
    pub loss_before: f32,
    pub loss_after: f32,
    /// `loss_before - loss_after` (positive indicates improvement).
    pub loss_improvement: f32,
}

impl ProxyValidationGate {
    pub fn mse_loss(&self, weights: &[f32]) -> f32 {
        if self.probes.is_empty() {
            return 0.0;
        }
        let mut total = 0.0_f64;
        for probe in &self.probes {
            let len = weights.len().min(probe.features.len());
            let pred: f64 = (0..len)
                .map(|i| (weights[i] as f64) * (probe.features[i] as f64))
                .sum();
            let err = pred - (probe.target as f64);
            total += err * err;
        }
        (total / self.probes.len() as f64) as f32
    }

    pub fn evaluate_delta(&self, candidate_delta: &[f32]) -> ProxyGateVerdict {
        if candidate_delta.len() != self.current_weights.len()
            || candidate_delta.iter().any(|v| !v.is_finite())
        {
            return ProxyGateVerdict {
                accepted: false,
                loss_before: self.mse_loss(&self.current_weights),
                loss_after: f32::INFINITY,
                loss_improvement: f32::NEG_INFINITY,
            };
        }
        let loss_before = self.mse_loss(&self.current_weights);
        let updated: Vec<f32> = self
            .current_weights
            .iter()
            .zip(candidate_delta.iter())
            .map(|(w, d)| w + d)
            .collect();
        let loss_after = self.mse_loss(&updated);
        let loss_improvement = loss_before - loss_after;
        let accepted =
            loss_after.is_finite() && (loss_after <= loss_before + self.max_loss_regression);
        ProxyGateVerdict {
            accepted,
            loss_before,
            loss_after,
            loss_improvement,
        }
    }
}

/// Upper bound $\frac{2 f C_{\max}}{m}$ on L2 drift caused by $f$ norm-bounded Byzantine
/// clients inside a single SecAgg cohort of $m$ equal-weight survivors.
pub fn single_cohort_norm_bounded_drift_cap(
    byzantine_count: usize,
    survivor_count: usize,
    max_l2_norm: f32,
) -> f32 {
    if survivor_count == 0 {
        return 0.0;
    }
    (2.0 * (byzantine_count as f32) * max_l2_norm) / (survivor_count as f32)
}

/// Legacy plaintext-mode helper retained only for non-SecAgg unit compatibility.
/// **Not** used in `secagg_round` (client-supplied sketches are forgeable).
pub fn filter_by_sketch_consensus(
    device_ids: &[String],
    sketches: &[Vec<f32>],
    threshold: f32,
) -> HashSet<String> {
    let mut allowed = HashSet::new();
    if device_ids.is_empty() || sketches.is_empty() || device_ids.len() != sketches.len() {
        return allowed;
    }

    for i in 0..device_ids.len() {
        let mut sum = 0.0_f32;
        let mut count = 0_u32;
        for j in 0..device_ids.len() {
            if i == j {
                continue;
            }
            sum += cosine_similarity(&sketches[i], &sketches[j]);
            count += 1;
        }
        let mean = if count == 0 { 1.0 } else { sum / count as f32 };
        if mean >= threshold {
            allowed.insert(device_ids[i].clone());
        }
    }

    allowed
}
