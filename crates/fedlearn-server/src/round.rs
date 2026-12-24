//! Plaintext-DP (`secure_aggregation: false`) round manager.
//!
//! Clients submit locally clipped + Gaussian-noised updates in the clear
//! (`aggregation_mode: "plaintext_dp"`). The server sees each individual DP update, so privacy
//! relies solely on client-side differential privacy; it provides **no** secure aggregation.
//! Secure aggregation (`secure_aggregation: true`) lives in `crate::secagg_round::SecAggCoordinator`.

use std::collections::{HashMap, HashSet};

use crate::trust::TrustRegistry;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

pub const AGGREGATION_MODE_PLAINTEXT_DP: &str = "plaintext_dp";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum RoundState {
    Waiting,
    Registering,
    Collecting,
    Filtering,
    Aggregating,
    Distributing,
    Complete,
}

#[derive(Debug, Clone, PartialEq, Error)]
pub enum RoundError {
    #[error("device '{0}' is not registered for this round")]
    UnregisteredDevice(String),
    #[error("round is in state {actual:?}; this operation requires {expected:?}")]
    WrongState {
        expected: RoundState,
        actual: RoundState,
    },
    #[error("update has dimension {got} but this round expects {expected}")]
    DimensionMismatch { expected: usize, got: usize },
    #[error("update contains a non-finite value at index {0}")]
    NonFinite(usize),
    #[error("update is empty")]
    EmptyUpdate,
    #[error("no devices are registered for this round")]
    NoParticipants,
    #[error("no submissions have been received")]
    NoSubmissions,
    #[error("every submission was excluded by the trust filter")]
    NoEligibleSubmissions,
    #[error("no aggregate is available yet")]
    NoResult,
}

/// A client's locally clipped and noised update, sent in plaintext.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaintextDpSubmission {
    pub device_id: String,
    pub dp_update: Vec<f32>,
    #[serde(default)]
    pub clip_norm_hint: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaintextAggregateResult {
    pub round_id: Uuid,
    pub state: RoundState,
    pub secure_aggregation: bool,
    pub aggregation_mode: String,
    pub submission_count: usize,
    pub aggregate: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoundManager {
    pub round_id: Option<Uuid>,
    pub state: RoundState,
    participants: HashSet<String>,
    submissions: HashMap<String, PlaintextDpSubmission>,
    soft_labels: HashMap<String, Vec<f32>>,
    round_dim: Option<usize>,
    cached_result: Option<PlaintextAggregateResult>,
}

impl Default for RoundManager {
    fn default() -> Self {
        Self::new()
    }
}

impl RoundManager {
    pub fn new() -> Self {
        Self {
            round_id: None,
            state: RoundState::Waiting,
            participants: HashSet::new(),
            submissions: HashMap::new(),
            soft_labels: HashMap::new(),
            round_dim: None,
            cached_result: None,
        }
    }

    fn require_state(&self, expected: RoundState) -> Result<(), RoundError> {
        if self.state == expected {
            Ok(())
        } else {
            Err(RoundError::WrongState {
                expected,
                actual: self.state,
            })
        }
    }

    pub fn start_round(&mut self) -> Uuid {
        let round_id = Uuid::new_v4();
        self.round_id = Some(round_id);
        self.state = RoundState::Registering;
        self.participants.clear();
        self.submissions.clear();
        self.soft_labels.clear();
        self.round_dim = None;
        self.cached_result = None;
        round_id
    }

    pub fn register_device(&mut self, device_id: &str) -> Result<usize, RoundError> {
        self.require_state(RoundState::Registering)?;
        self.participants.insert(device_id.to_string());
        Ok(self.participants.len())
    }

    pub fn begin_collection(&mut self) -> Result<(), RoundError> {
        self.require_state(RoundState::Registering)?;
        if self.participants.is_empty() {
            return Err(RoundError::NoParticipants);
        }
        self.state = RoundState::Collecting;
        Ok(())
    }

    /// Validate and store one plaintext DP update. Returns the new submission count.
    pub fn submit_update(&mut self, submission: PlaintextDpSubmission) -> Result<usize, RoundError> {
        self.require_state(RoundState::Collecting)?;
        if !self.participants.contains(&submission.device_id) {
            return Err(RoundError::UnregisteredDevice(submission.device_id));
        }
        if submission.dp_update.is_empty() {
            return Err(RoundError::EmptyUpdate);
        }
        if let Some(idx) = submission.dp_update.iter().position(|v| !v.is_finite()) {
            return Err(RoundError::NonFinite(idx));
        }
        if let Some(hint) = submission.clip_norm_hint {
            if !hint.is_finite() || hint <= 0.0 {
                return Err(RoundError::NonFinite(0));
            }
        }
        let expected = *self.round_dim.get_or_insert(submission.dp_update.len());
        if submission.dp_update.len() != expected {
            return Err(RoundError::DimensionMismatch {
                expected,
                got: submission.dp_update.len(),
            });
        }
        self.submissions
            .insert(submission.device_id.clone(), submission);
        Ok(self.submissions.len())
    }

    pub fn begin_filtering(&mut self) -> Result<(), RoundError> {
        self.require_state(RoundState::Collecting)?;
        if self.submissions.is_empty() {
            return Err(RoundError::NoSubmissions);
        }
        self.state = RoundState::Filtering;
        Ok(())
    }

    pub fn begin_aggregation(&mut self) -> Result<(), RoundError> {
        self.require_state(RoundState::Filtering)?;
        self.state = RoundState::Aggregating;
        Ok(())
    }

    pub fn begin_distribution(&mut self) -> Result<(), RoundError> {
        self.require_state(RoundState::Aggregating)?;
        self.state = RoundState::Distributing;
        Ok(())
    }

    pub fn complete_round(&mut self) -> Result<(), RoundError> {
        self.require_state(RoundState::Distributing)?;
        self.state = RoundState::Complete;
        Ok(())
    }

    pub fn submission_count(&self) -> usize {
        self.submissions.len()
    }

    pub fn participant_count(&self) -> usize {
        self.participants.len()
    }

    /// Trust-weighted mean of the submitted DP updates (banned devices are excluded).
    ///
    /// Does not change round state; see [`RoundManager::aggregate_plaintext`].
    pub fn weighted_mean(
        &self,
        trust: &TrustRegistry,
        temperature: f32,
    ) -> Result<Vec<f32>, RoundError> {
        if self.submissions.is_empty() {
            return Err(RoundError::NoSubmissions);
        }
        let mut ids: Vec<String> = self
            .submissions
            .keys()
            .filter(|id| !trust.is_banned(id))
            .cloned()
            .collect();
        ids.sort();
        if ids.is_empty() {
            return Err(RoundError::NoEligibleSubmissions);
        }
        let weights = trust.normalized_weights(&ids, temperature);
        let len = self.round_dim.unwrap_or(0);
        let mut out = vec![0.0_f32; len];
        for id in &ids {
            let w = *weights.get(id).unwrap_or(&0.0);
            if let Some(sub) = self.submissions.get(id) {
                for (o, v) in out.iter_mut().zip(sub.dp_update.iter()) {
                    *o += w * v;
                }
            }
        }
        Ok(out)
    }

    /// Collecting -> Filtering -> Aggregating -> Distributing -> Complete, caching the result.
    ///
    /// On error the round state is left unchanged.
    pub fn aggregate_plaintext(
        &mut self,
        trust: &TrustRegistry,
        temperature: f32,
    ) -> Result<PlaintextAggregateResult, RoundError> {
        self.require_state(RoundState::Collecting)?;
        if self.submissions.is_empty() {
            return Err(RoundError::NoSubmissions);
        }
        let aggregate = self.weighted_mean(trust, temperature)?;
        let submission_count = self
            .submissions
            .keys()
            .filter(|id| !trust.is_banned(id))
            .count();
        self.begin_filtering()?;
        self.begin_aggregation()?;
        self.begin_distribution()?;
        self.complete_round()?;
        let result = PlaintextAggregateResult {
            round_id: self.round_id.unwrap_or_else(Uuid::nil),
            state: self.state,
            secure_aggregation: false,
            aggregation_mode: AGGREGATION_MODE_PLAINTEXT_DP.to_string(),
            submission_count,
            aggregate,
        };
        self.cached_result = Some(result.clone());
        Ok(result)
    }

    pub fn cached_result(&self) -> Result<&PlaintextAggregateResult, RoundError> {
        self.cached_result.as_ref().ok_or(RoundError::NoResult)
    }

    pub fn submit_soft_labels(
        &mut self,
        device_id: String,
        labels: Vec<f32>,
    ) -> Result<usize, RoundError> {
        self.require_state(RoundState::Collecting)?;
        if !self.participants.contains(&device_id) {
            return Err(RoundError::UnregisteredDevice(device_id));
        }
        if labels.is_empty() {
            return Err(RoundError::EmptyUpdate);
        }
        if let Some(idx) = labels.iter().position(|v| !v.is_finite()) {
            return Err(RoundError::NonFinite(idx));
        }
        if let Some(existing) = self.soft_labels.values().next() {
            if existing.len() != labels.len() {
                return Err(RoundError::DimensionMismatch {
                    expected: existing.len(),
                    got: labels.len(),
                });
            }
        }
        self.soft_labels.insert(device_id, labels);
        Ok(self.soft_labels.len())
    }

    pub fn aggregate_soft_labels(&self) -> Result<Vec<f32>, RoundError> {
        let len = match self.soft_labels.values().next() {
            Some(first) => first.len(),
            None => return Err(RoundError::NoSubmissions),
        };
        let mut out = vec![0.0_f32; len];
        for labels in self.soft_labels.values() {
            for (i, v) in labels.iter().enumerate() {
                out[i] += *v;
            }
        }
        let n = self.soft_labels.len() as f32;
        for v in &mut out {
            *v /= n;
        }
        Ok(out)
    }
}
