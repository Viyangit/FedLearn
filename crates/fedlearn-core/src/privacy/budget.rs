use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::privacy::renyi::{RenyiAccountant, DEFAULT_ORDERS};
use crate::FedLearnError;

type HmacSha256 = Hmac<Sha256>;

pub const DEFAULT_DELTA: f64 = 1e-5;

/// Cumulative Renyi-DP budget, protected by an HMAC-SHA256 tag.
///
/// `consumed_epsilon` is the cumulative epsilon of the composed Renyi `moments` at `delta`
/// (not a linear sum of per-round costs).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BudgetState {
    #[serde(default)]
    pub user_id: String,
    pub total_epsilon: f64,
    pub consumed_epsilon: f64,
    pub round_count: u64,
    #[serde(default = "default_orders")]
    pub orders: Vec<u32>,
    #[serde(default = "default_moments")]
    pub moments: Vec<f64>,
    #[serde(default = "default_delta")]
    pub delta: f64,
    pub hmac: [u8; 32],
}

fn default_orders() -> Vec<u32> {
    DEFAULT_ORDERS.to_vec()
}

fn default_moments() -> Vec<f64> {
    vec![0.0; DEFAULT_ORDERS.len()]
}

fn default_delta() -> f64 {
    DEFAULT_DELTA
}

#[derive(Clone, Debug)]
pub struct BudgetPreview {
    pub current_epsilon: f64,
    pub next_epsilon: f64,
    pub next_moments: Vec<f64>,
}

impl BudgetState {
    pub fn new(total_epsilon: f64) -> Self {
        Self::new_for_user("", total_epsilon)
    }

    pub fn new_for_user(user_id: impl Into<String>, total_epsilon: f64) -> Self {
        Self {
            user_id: user_id.into(),
            total_epsilon,
            consumed_epsilon: 0.0,
            round_count: 0,
            orders: default_orders(),
            moments: default_moments(),
            delta: DEFAULT_DELTA,
            hmac: [0; 32],
        }
    }

    /// Canonical signed byte layout; identical to `budgetSigningBytes` in TypeScript.
    pub fn signing_bytes(&self) -> Vec<u8> {
        let user = self.user_id.as_bytes();
        let mut out = Vec::with_capacity(4 + user.len() + 36 + self.orders.len() * 12);
        out.extend_from_slice(&(user.len() as u32).to_le_bytes());
        out.extend_from_slice(user);
        out.extend_from_slice(&self.total_epsilon.to_le_bytes());
        out.extend_from_slice(&self.consumed_epsilon.to_le_bytes());
        out.extend_from_slice(&self.round_count.to_le_bytes());
        out.extend_from_slice(&self.delta.to_le_bytes());
        out.extend_from_slice(&(self.orders.len() as u32).to_le_bytes());
        for (order, moment) in self.orders.iter().zip(self.moments.iter()) {
            out.extend_from_slice(&order.to_le_bytes());
            out.extend_from_slice(&moment.to_le_bytes());
        }
        out
    }

    pub fn sign(&mut self, secret: &[u8]) {
        let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC key");
        mac.update(&self.signing_bytes());
        let out = mac.finalize().into_bytes();
        self.hmac.copy_from_slice(&out[..32]);
    }

    pub fn verify(&self, secret: &[u8]) -> Result<(), FedLearnError> {
        let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC key");
        mac.update(&self.signing_bytes());
        mac.verify_slice(&self.hmac)
            .map_err(|_| FedLearnError::BudgetTampered)
    }

    /// Current cumulative epsilon implied by the stored moments.
    pub fn current_epsilon(&self) -> f64 {
        RenyiAccountant::epsilon_for(&self.orders, &self.moments, self.delta)
    }

    /// Preview one more Gaussian release (`sigma` = noise multiplier) without mutating state.
    pub fn preview(&self, sigma: f64, sampling_rate: f64) -> Result<BudgetPreview, FedLearnError> {
        if !(sigma > 0.0) || !sigma.is_finite() {
            return Err(FedLearnError::InvalidNoiseMultiplier {
                noise_multiplier: sigma as f32,
            });
        }
        let acc = RenyiAccountant::from_parts(self.orders.clone(), self.moments.clone());
        let next_moments = acc.preview_moments(sigma, sampling_rate);
        Ok(BudgetPreview {
            current_epsilon: self.current_epsilon(),
            next_epsilon: RenyiAccountant::epsilon_for(&self.orders, &next_moments, self.delta),
            next_moments,
        })
    }

    /// Verify the HMAC, compose one more Gaussian release, and re-sign.
    ///
    /// Fails with [`FedLearnError::BudgetExhausted`] *before* any field is mutated if the
    /// cumulative epsilon would exceed `total_epsilon`.
    pub fn try_consume(
        &mut self,
        secret: &[u8],
        sigma: f64,
        sampling_rate: f64,
    ) -> Result<f64, FedLearnError> {
        self.verify(secret)?;
        let preview = self.preview(sigma, sampling_rate)?;
        if preview.next_epsilon > self.total_epsilon {
            return Err(FedLearnError::BudgetExhausted {
                next_epsilon: preview.next_epsilon,
                total_epsilon: self.total_epsilon,
            });
        }
        self.moments = preview.next_moments;
        self.consumed_epsilon = preview.next_epsilon;
        self.round_count += 1;
        self.sign(secret);
        Ok(self.consumed_epsilon)
    }
}
