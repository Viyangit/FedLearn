use serde::{Deserialize, Serialize};

/// Default Renyi orders; mirrored by `packages/fedlearn-js/src/privacy_budget.ts`.
pub const DEFAULT_ORDERS: [u32; 7] = [2, 4, 8, 16, 32, 64, 128];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RenyiAccountant {
    pub orders: Vec<u32>,
    pub moments: Vec<f64>,
}

impl RenyiAccountant {
    pub fn new_default() -> Self {
        let orders = DEFAULT_ORDERS.to_vec();
        Self {
            moments: vec![0.0; orders.len()],
            orders,
        }
    }

    pub fn from_parts(orders: Vec<u32>, moments: Vec<f64>) -> Self {
        debug_assert_eq!(orders.len(), moments.len());
        Self { orders, moments }
    }

    /// RDP of one Gaussian release at order `alpha`: `q^2 * alpha / (2 sigma^2)`.
    pub fn increment(alpha: u32, sigma: f64, sampling_rate: f64) -> f64 {
        let q = sampling_rate.clamp(1e-8, 1.0);
        (q * q) * (alpha as f64) / (2.0 * sigma.max(1e-8).powi(2))
    }

    pub fn step(&mut self, sigma: f64, sampling_rate: f64) {
        for (i, alpha) in self.orders.iter().enumerate() {
            self.moments[i] += Self::increment(*alpha, sigma, sampling_rate);
        }
    }

    /// Moments after one more release, without mutating `self`.
    pub fn preview_moments(&self, sigma: f64, sampling_rate: f64) -> Vec<f64> {
        self.orders
            .iter()
            .zip(self.moments.iter())
            .map(|(alpha, m)| m + Self::increment(*alpha, sigma, sampling_rate))
            .collect()
    }

    pub fn compute_epsilon(&self, delta: f64) -> f64 {
        Self::epsilon_for(&self.orders, &self.moments, delta)
    }

    /// `epsilon = min_alpha (moment_alpha - ln(delta)) / (alpha - 1)`.
    pub fn epsilon_for(orders: &[u32], moments: &[f64], delta: f64) -> f64 {
        orders
            .iter()
            .zip(moments.iter())
            .map(|(alpha, m)| (m - delta.ln()) / (*alpha as f64 - 1.0))
            .fold(f64::INFINITY, f64::min)
    }
}
