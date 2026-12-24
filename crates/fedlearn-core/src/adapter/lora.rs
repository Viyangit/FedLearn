use serde::{Deserialize, Serialize};
use nalgebra::DMatrix;

use crate::FedLearnError;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Matrix {
    pub rows: usize,
    pub cols: usize,
    pub data: Vec<f32>,
}

impl Matrix {
    pub fn zeros(rows: usize, cols: usize) -> Self {
        Self {
            rows,
            cols,
            data: vec![0.0; rows * cols],
        }
    }

    pub fn from_vec(rows: usize, cols: usize, data: Vec<f32>) -> Result<Self, FedLearnError> {
        if rows * cols != data.len() {
            return Err(FedLearnError::DimensionMismatch);
        }
        Ok(Self { rows, cols, data })
    }

    pub fn get(&self, r: usize, c: usize) -> f32 {
        self.data[r * self.cols + c]
    }

    pub fn set(&mut self, r: usize, c: usize, value: f32) {
        self.data[r * self.cols + c] = value;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LoraLayer {
    pub layer_idx: usize,
    pub a: Matrix,
    pub b: Matrix,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LoraAdapter {
    pub rank: usize,
    pub layers: Vec<LoraLayer>,
    pub user_id: String,
    pub session_count: u64,
    pub budget_remaining: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LayerDelta {
    pub layer_idx: usize,
    pub da: Matrix,
    pub db: Matrix,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LoraDelta {
    pub layers: Vec<LayerDelta>,
    pub session_id: String,
    pub privacy_cost: f64,
}

impl LoraLayer {
    /// Gradient of `mean((x A B - y)^2)` with respect to `A` and `B` for one example.
    ///
    /// `x` and `y` must have length `a.rows` (= `b.cols`). Returns `(dA, dB)` shaped like `A`, `B`.
    pub fn mse_gradient(&self, x: &[f32], y: &[f32]) -> Result<(Matrix, Matrix), FedLearnError> {
        let d = self.a.rows;
        let r = self.a.cols;
        if x.len() != d || y.len() != self.b.cols || self.b.rows != r || y.len() != d {
            return Err(FedLearnError::DimensionMismatch);
        }
        // h = x A  (1 x r)
        let mut h = vec![0.0_f32; r];
        for k in 0..r {
            let mut s = 0.0_f32;
            for i in 0..d {
                s += x[i] * self.a.get(i, k);
            }
            h[k] = s;
        }
        // e = h B - y  (1 x d)
        let mut e = vec![0.0_f32; d];
        for j in 0..d {
            let mut s = 0.0_f32;
            for k in 0..r {
                s += h[k] * self.b.get(k, j);
            }
            e[j] = s - y[j];
        }
        let scale = 2.0 / d as f32;
        let mut db = Matrix::zeros(r, d);
        for k in 0..r {
            for j in 0..d {
                db.set(k, j, scale * h[k] * e[j]);
            }
        }
        // g = e B^T  (1 x r);  dA = x^T g * scale
        let mut g = vec![0.0_f32; r];
        for k in 0..r {
            let mut s = 0.0_f32;
            for j in 0..d {
                s += e[j] * self.b.get(k, j);
            }
            g[k] = s;
        }
        let mut da = Matrix::zeros(d, r);
        for i in 0..d {
            for k in 0..r {
                da.set(i, k, scale * x[i] * g[k]);
            }
        }
        Ok((da, db))
    }
}

impl LoraAdapter {
    /// Add a session delta to the adapter weights, layer by layer (matched by `layer_idx`).
    ///
    /// Validates every layer before mutating anything.
    pub fn apply_delta(&mut self, delta: &LoraDelta) -> Result<(), FedLearnError> {
        for ld in &delta.layers {
            let layer = self
                .layers
                .iter()
                .find(|l| l.layer_idx == ld.layer_idx)
                .ok_or(FedLearnError::DimensionMismatch)?;
            if layer.a.rows != ld.da.rows
                || layer.a.cols != ld.da.cols
                || layer.b.rows != ld.db.rows
                || layer.b.cols != ld.db.cols
                || ld.da.data.len() != layer.a.data.len()
                || ld.db.data.len() != layer.b.data.len()
            {
                return Err(FedLearnError::DimensionMismatch);
            }
            if ld.da.data.iter().chain(ld.db.data.iter()).any(|v| !v.is_finite()) {
                return Err(FedLearnError::DimensionMismatch);
            }
        }
        for ld in &delta.layers {
            if let Some(layer) = self.layers.iter_mut().find(|l| l.layer_idx == ld.layer_idx) {
                for (w, d) in layer.a.data.iter_mut().zip(ld.da.data.iter()) {
                    *w += *d;
                }
                for (w, d) in layer.b.data.iter_mut().zip(ld.db.data.iter()) {
                    *w += *d;
                }
            }
        }
        Ok(())
    }
}

pub fn validate_rank(rank: usize) -> Result<(), FedLearnError> {
    if !(4..=16).contains(&rank) || rank % 2 != 0 {
        return Err(FedLearnError::InvalidRank { rank });
    }
    Ok(())
}

pub fn matmul(a: &Matrix, b: &Matrix) -> Result<Matrix, FedLearnError> {
    if a.cols != b.rows {
        return Err(FedLearnError::DimensionMismatch);
    }

    let mut out = Matrix::zeros(a.rows, b.cols);
    for r in 0..a.rows {
        for c in 0..b.cols {
            let mut sum = 0.0_f32;
            for k in 0..a.cols {
                sum += a.get(r, k) * b.get(k, c);
            }
            out.set(r, c, sum);
        }
    }
    Ok(out)
}

pub fn merge_weights(base_w: &Matrix, a: &Matrix, b: &Matrix) -> Result<Matrix, FedLearnError> {
    let ab = matmul(a, b)?;
    if ab.rows != base_w.rows || ab.cols != base_w.cols {
        return Err(FedLearnError::DimensionMismatch);
    }

    let mut out = Matrix::zeros(base_w.rows, base_w.cols);
    for r in 0..base_w.rows {
        for c in 0..base_w.cols {
            out.set(r, c, base_w.get(r, c) + ab.get(r, c));
        }
    }
    Ok(out)
}

pub fn expand_rank_svd(a: &Matrix, b: &Matrix, new_rank: usize) -> Result<(Matrix, Matrix), FedLearnError> {
    validate_rank(new_rank)?;
    if new_rank <= a.cols || a.cols != b.rows {
        return Err(FedLearnError::DimensionMismatch);
    }
    let old_rank = a.cols;
    let mut a_new = Matrix::zeros(a.rows, new_rank);
    let mut b_new = Matrix::zeros(new_rank, b.cols);

    for r in 0..a.rows {
        for c in 0..old_rank {
            a_new.set(r, c, a.get(r, c));
        }
    }
    for r in 0..old_rank {
        for c in 0..b.cols {
            b_new.set(r, c, b.get(r, c));
        }
    }

    let m = DMatrix::from_row_slice(a.rows, a.cols, &a.data);
    let svd = m.svd(true, false);
    if let Some(u) = svd.u {
        let add = new_rank - old_rank;
        for add_idx in 0..add {
            let src_col = add_idx.min(u.ncols().saturating_sub(1));
            for r in 0..a.rows {
                a_new.set(r, old_rank + add_idx, u[(r, src_col)] * 0.1);
            }
        }
    }

    Ok((a_new, b_new))
}

pub fn contract_rank_truncate(a: &Matrix, b: &Matrix, new_rank: usize) -> Result<(Matrix, Matrix), FedLearnError> {
    validate_rank(new_rank)?;
    if new_rank > a.cols || a.cols != b.rows {
        return Err(FedLearnError::DimensionMismatch);
    }
    let mut a_new = Matrix::zeros(a.rows, new_rank);
    let mut b_new = Matrix::zeros(new_rank, b.cols);
    for r in 0..a.rows {
        for c in 0..new_rank {
            a_new.set(r, c, a.get(r, c));
        }
    }
    for r in 0..new_rank {
        for c in 0..b.cols {
            b_new.set(r, c, b.get(r, c));
        }
    }
    Ok((a_new, b_new))
}

