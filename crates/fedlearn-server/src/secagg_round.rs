//! 5-round Bonawitz et al. (CCS 2017) Secure Aggregation server state machine
//! with multi-cohort bucketing, Layer A Round 2 norm-proof enforcement, and
//! Layer B Geometric Median + proxy-loss validation gating.

use std::collections::{BTreeMap, BTreeSet};

use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use fedlearn_core::crypto::{
    secagg::{
        r3_signing_message, server_unmask_and_aggregate, validate_round2_submission_standalone,
        verify_key_advertisement, AdvertisedPeer, ConsistencyBundle, ConsistencyProposal,
        ConsistencySignature, IdentityDirectory, KeyAdvertisement, Round0Directory,
        Round1Mailbox, Round1SharePackage, Round2MaskedInput, Round4UnmaskSubmission,
        ThresholdPolicy,
    },
    shamir::{hex_decode, hex_decode_32},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    byzantine::{
        geometric_median_weiszfeld, partition_into_cohorts, ProxyGateVerdict, ProxyValidationGate,
    },
    trust::TrustRegistry,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SecAggPhase {
    Waiting,
    AdvertiseKeys,
    ShareKeys,
    MaskedInputCollection,
    ConsistencyCheck,
    Unmasking,
    Complete,
    RejectedByProxyGate,
    Quarantined,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartSecAggConfig {
    #[serde(default = "default_max_l2_norm")]
    pub max_l2_norm: f32,
    #[serde(default = "default_min_cohort_size")]
    pub min_cohort_size: usize,
    #[serde(default = "default_temperature")]
    pub trust_temperature: f32,
    #[serde(default)]
    pub threshold_override: Option<usize>,
    #[serde(default)]
    pub equal_weights: bool,
    #[serde(default)]
    pub proxy_gate: Option<ProxyValidationGate>,
}

fn default_max_l2_norm() -> f32 {
    10.0
}

fn default_min_cohort_size() -> usize {
    4
}

fn default_temperature() -> f32 {
    0.5
}

impl Default for StartSecAggConfig {
    fn default() -> Self {
        Self {
            max_l2_norm: default_max_l2_norm(),
            min_cohort_size: default_min_cohort_size(),
            trust_temperature: default_temperature(),
            threshold_override: None,
            equal_weights: false,
            proxy_gate: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecAggRoundError {
    WrongPhase {
        expected: SecAggPhase,
        actual: SecAggPhase,
    },
    BannedOrUnknownDevice(String),
    InvalidCrypto(String),
    InsufficientParticipants {
        got: usize,
        need: usize,
    },
    RejectedSubmission {
        device_id: String,
        reason: String,
    },
    Quarantined(String),
    RejectedByProxyGate(String),
}

impl std::fmt::Display for SecAggRoundError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SecAggRoundError::WrongPhase { expected, actual } => {
                write!(f, "wrong SecAgg phase: expected {expected:?}, got {actual:?}")
            }
            SecAggRoundError::BannedOrUnknownDevice(id) => {
                write!(f, "banned or unknown device: {id}")
            }
            SecAggRoundError::InvalidCrypto(msg) => write!(f, "crypto verification error: {msg}"),
            SecAggRoundError::InsufficientParticipants { got, need } => {
                write!(f, "insufficient participants: got {got}, need {need}")
            }
            SecAggRoundError::RejectedSubmission { device_id, reason } => {
                write!(f, "rejected submission from {device_id}: {reason}")
            }
            SecAggRoundError::Quarantined(msg) => write!(f, "round quarantined: {msg}"),
            SecAggRoundError::RejectedByProxyGate(msg) => {
                write!(f, "aggregate rejected by proxy validation gate: {msg}")
            }
        }
    }
}

impl std::error::Error for SecAggRoundError {}

#[derive(Debug, Clone)]
struct CohortState {
    directory: Round0Directory,
    r1_packages: BTreeMap<String, Round1SharePackage>,
    u2_members: BTreeSet<String>,
    r2_submissions: BTreeMap<String, Round2MaskedInput>,
    u3_members: Vec<String>,
    r3_signatures: BTreeMap<String, ConsistencySignature>,
    r4_submissions: BTreeMap<String, Round4UnmaskSubmission>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecAggFinalResult {
    pub round_id: String,
    pub phase: SecAggPhase,
    pub secure_aggregation: bool,
    pub cohort_count: usize,
    pub aggregate: Option<Vec<f32>>,
    pub accepted_devices: Vec<String>,
    pub dropped_or_excluded_devices: Vec<String>,
    pub rejected_round2_devices: Vec<String>,
    pub proxy_gate_verdict: Option<ProxyGateVerdict>,
}

pub struct SecAggCoordinator {
    pub round_id: Option<String>,
    pub phase: SecAggPhase,
    pub pinned_identities: IdentityDirectory,
    config: StartSecAggConfig,
    advertisements: BTreeMap<String, KeyAdvertisement>,
    cohorts: Vec<CohortState>,
    device_to_cohort: BTreeMap<String, usize>,
    expected_dim: Option<usize>,
    rejected_round2_devices: BTreeSet<String>,
    last_result: Option<SecAggFinalResult>,
}

impl Default for SecAggCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl SecAggCoordinator {
    pub fn new() -> Self {
        Self {
            round_id: None,
            phase: SecAggPhase::Waiting,
            pinned_identities: IdentityDirectory::new(),
            config: StartSecAggConfig::default(),
            advertisements: BTreeMap::new(),
            cohorts: Vec::new(),
            device_to_cohort: BTreeMap::new(),
            expected_dim: None,
            rejected_round2_devices: BTreeSet::new(),
            last_result: None,
        }
    }

    pub fn pin_identity(&mut self, device_id: impl Into<String>, id_pk_hex: &str) -> Result<(), SecAggRoundError> {
        let pk = hex_decode_32(id_pk_hex).map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
        VerifyingKey::from_bytes(&pk)
            .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
        self.pinned_identities.insert(device_id.into(), pk);
        Ok(())
    }

    pub fn start_round(&mut self, config: StartSecAggConfig) -> String {
        let round_id = Uuid::new_v4().to_string();
        self.round_id = Some(round_id.clone());
        self.phase = SecAggPhase::AdvertiseKeys;
        self.config = config;
        self.advertisements.clear();
        self.cohorts.clear();
        self.device_to_cohort.clear();
        self.expected_dim = None;
        self.rejected_round2_devices.clear();
        self.last_result = None;
        round_id
    }

    /// Round 0 (`AdvertiseKeys`): Registers a client's signed ephemeral public keys.
    pub fn submit_advertisement(
        &mut self,
        ad: KeyAdvertisement,
        trust: &TrustRegistry,
    ) -> Result<usize, SecAggRoundError> {
        if self.phase != SecAggPhase::AdvertiseKeys {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::AdvertiseKeys,
                actual: self.phase,
            });
        }
        let round_id = self.round_id.as_deref().unwrap_or_default();
        if ad.round_id != round_id {
            return Err(SecAggRoundError::InvalidCrypto("round_id mismatch".into()));
        }
        if trust.is_banned(&ad.device_id) {
            return Err(SecAggRoundError::BannedOrUnknownDevice(ad.device_id));
        }

        // If device wasn't pre-pinned yet, require valid Ed25519 self-signature and pin on first sight
        // (TOFU), while strictly enforcing key match for all already-pinned identities.
        if !self.pinned_identities.contains_key(&ad.device_id) {
            verify_key_advertisement(&ad, None)
                .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
            let pk = hex_decode_32(&ad.id_pk_hex)
                .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
            self.pinned_identities.insert(ad.device_id.clone(), pk);
        } else {
            verify_key_advertisement(&ad, Some(&self.pinned_identities))
                .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
        }

        self.advertisements.insert(ad.device_id.clone(), ad);
        Ok(self.advertisements.len())
    }

    /// Closes Round 0 (`AdvertiseKeys -> ShareKeys`), partitions participants into cohorts,
    /// and freezes public `TrustRegistry` weights per cohort.
    pub fn close_advertise(&mut self, trust: &TrustRegistry) -> Result<usize, SecAggRoundError> {
        if self.phase != SecAggPhase::AdvertiseKeys {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::AdvertiseKeys,
                actual: self.phase,
            });
        }
        let total_n = self.advertisements.len();
        if total_n < 2 {
            return Err(SecAggRoundError::InsufficientParticipants {
                got: total_n,
                need: 2,
            });
        }

        let round_id = self.round_id.clone().unwrap_or_default();
        let mut seed_hasher = Sha256::new();
        seed_hasher.update(b"fedlearn-cohort-partition-v2:");
        seed_hasher.update(round_id.as_bytes());
        let partition_seed: [u8; 32] = seed_hasher.finalize().into();

        let all_ids: Vec<String> = self.advertisements.keys().cloned().collect();
        let groups = partition_into_cohorts(&all_ids, self.config.min_cohort_size, &partition_seed);

        let policy = match self.config.threshold_override {
            Some(t) => ThresholdPolicy::Custom(t),
            None => ThresholdPolicy::ActiveServerDefault,
        };

        self.cohorts.clear();
        self.device_to_cohort.clear();

        for (cohort_idx, mut member_ids) in groups.into_iter().enumerate() {
            member_ids.sort();
            let threshold = policy
                .compute_threshold(member_ids.len())
                .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
            let weights = if self.config.equal_weights {
                let w = 1.0_f32 / (member_ids.len() as f32);
                member_ids.iter().map(|id| (id.clone(), w)).collect()
            } else {
                trust.normalized_weights(&member_ids, self.config.trust_temperature)
            };

            let mut participants = Vec::with_capacity(member_ids.len());
            for (idx, id) in member_ids.iter().enumerate() {
                let ad = &self.advertisements[id];
                let weight = *weights.get(id).unwrap_or(&1.0);
                participants.push(AdvertisedPeer {
                    shamir_index: (idx as u32) + 1,
                    device_id: id.clone(),
                    weight,
                    id_pk_hex: ad.id_pk_hex.clone(),
                    c_pk_hex: ad.c_pk_hex.clone(),
                    s_pk_hex: ad.s_pk_hex.clone(),
                    signature_hex: ad.signature_hex.clone(),
                });
                self.device_to_cohort.insert(id.clone(), cohort_idx);
            }

            let directory = Round0Directory {
                round_id: round_id.clone(),
                threshold,
                max_l2_norm: self.config.max_l2_norm,
                participants,
            };
            self.cohorts.push(CohortState {
                directory,
                r1_packages: BTreeMap::new(),
                u2_members: BTreeSet::new(),
                r2_submissions: BTreeMap::new(),
                u3_members: Vec::new(),
                r3_signatures: BTreeMap::new(),
                r4_submissions: BTreeMap::new(),
            });
        }

        self.phase = SecAggPhase::ShareKeys;
        Ok(self.cohorts.len())
    }

    pub fn directory_for_device(&self, device_id: &str) -> Result<&Round0Directory, SecAggRoundError> {
        let &idx = self
            .device_to_cohort
            .get(device_id)
            .ok_or_else(|| SecAggRoundError::BannedOrUnknownDevice(device_id.to_string()))?;
        Ok(&self.cohorts[idx].directory)
    }

    /// Round 1 (`ShareKeys`): Stores encrypted Shamir share envelopes from client `device_id`.
    pub fn submit_share_package(&mut self, pkg: Round1SharePackage) -> Result<usize, SecAggRoundError> {
        if self.phase != SecAggPhase::ShareKeys {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::ShareKeys,
                actual: self.phase,
            });
        }
        let &cohort_idx = self
            .device_to_cohort
            .get(&pkg.device_id)
            .ok_or_else(|| SecAggRoundError::BannedOrUnknownDevice(pkg.device_id.clone()))?;
        let cohort = &mut self.cohorts[cohort_idx];
        if pkg.round_id != cohort.directory.round_id {
            return Err(SecAggRoundError::InvalidCrypto("round_id mismatch in Round 1".into()));
        }
        let _ = hex_decode_32(&pkg.b_seed_hash_hex)
            .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
        if pkg.envelopes.len() != cohort.directory.participants.len() {
            return Err(SecAggRoundError::InvalidCrypto(
                "Round 1 envelope count does not match cohort size".into(),
            ));
        }

        cohort.r1_packages.insert(pkg.device_id.clone(), pkg);
        Ok(cohort.r1_packages.len())
    }

    /// Closes Round 1 (`ShareKeys -> MaskedInputCollection`), forming $U_2$ per cohort.
    pub fn close_share_keys(&mut self) -> Result<(), SecAggRoundError> {
        if self.phase != SecAggPhase::ShareKeys {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::ShareKeys,
                actual: self.phase,
            });
        }
        for cohort in &mut self.cohorts {
            if cohort.r1_packages.len() < cohort.directory.threshold {
                return Err(SecAggRoundError::InsufficientParticipants {
                    got: cohort.r1_packages.len(),
                    need: cohort.directory.threshold,
                });
            }
            cohort.u2_members = cohort.r1_packages.keys().cloned().collect();
        }
        self.phase = SecAggPhase::MaskedInputCollection;
        Ok(())
    }

    pub fn mailbox_for_device(&self, device_id: &str) -> Result<Round1Mailbox, SecAggRoundError> {
        if self.phase != SecAggPhase::MaskedInputCollection {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::MaskedInputCollection,
                actual: self.phase,
            });
        }
        let &cohort_idx = self
            .device_to_cohort
            .get(device_id)
            .ok_or_else(|| SecAggRoundError::BannedOrUnknownDevice(device_id.to_string()))?;
        let cohort = &self.cohorts[cohort_idx];
        if !cohort.u2_members.contains(device_id) {
            return Err(SecAggRoundError::BannedOrUnknownDevice(device_id.to_string()));
        }

        let envelopes_for_device = cohort
            .r1_packages
            .values()
            .flat_map(|p| p.envelopes.iter())
            .filter(|e| e.recipient_id == device_id)
            .cloned()
            .collect();

        Ok(Round1Mailbox {
            round_id: cohort.directory.round_id.clone(),
            u2_members: cohort.u2_members.iter().cloned().collect(),
            envelopes_for_device,
        })
    }

    /// Round 2 (`MaskedInputCollection`): Validates Layer A Pedersen L2-norm and quotient proofs
    /// before admitting `submission` into $U_3$. Invalid/out-of-norm submissions are rejected
    /// immediately and treated as $U_2 \setminus U_3$ exclusions during unmasking.
    pub fn submit_masked_input(
        &mut self,
        submission: Round2MaskedInput,
        trust: &mut TrustRegistry,
    ) -> Result<usize, SecAggRoundError> {
        if self.phase != SecAggPhase::MaskedInputCollection {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::MaskedInputCollection,
                actual: self.phase,
            });
        }
        let &cohort_idx = self
            .device_to_cohort
            .get(&submission.device_id)
            .ok_or_else(|| SecAggRoundError::BannedOrUnknownDevice(submission.device_id.clone()))?;
        let cohort = &mut self.cohorts[cohort_idx];

        if let Err(err) = validate_round2_submission_standalone(
            &cohort.directory,
            &cohort.u2_members,
            self.expected_dim,
            &submission,
        ) {
            self.rejected_round2_devices
                .insert(submission.device_id.clone());
            trust.update(&submission.device_id, -1.0);
            return Err(SecAggRoundError::RejectedSubmission {
                device_id: submission.device_id,
                reason: err.to_string(),
            });
        }

        if self.expected_dim.is_none() {
            self.expected_dim = Some(submission.masked_vector.len());
        }
        cohort
            .r2_submissions
            .insert(submission.device_id.clone(), submission);
        Ok(cohort.r2_submissions.len())
    }

    /// Closes Round 2 (`MaskedInputCollection -> ConsistencyCheck`), locking $U_3$ per cohort.
    pub fn close_collection(&mut self) -> Result<(), SecAggRoundError> {
        if self.phase != SecAggPhase::MaskedInputCollection {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::MaskedInputCollection,
                actual: self.phase,
            });
        }
        for cohort in &mut self.cohorts {
            if cohort.r2_submissions.len() < cohort.directory.threshold {
                return Err(SecAggRoundError::InsufficientParticipants {
                    got: cohort.r2_submissions.len(),
                    need: cohort.directory.threshold,
                });
            }
            cohort.u3_members = cohort.r2_submissions.keys().cloned().collect();
        }
        self.phase = SecAggPhase::ConsistencyCheck;
        Ok(())
    }

    pub fn consistency_proposal_for_device(
        &self,
        device_id: &str,
    ) -> Result<ConsistencyProposal, SecAggRoundError> {
        if self.phase != SecAggPhase::ConsistencyCheck {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::ConsistencyCheck,
                actual: self.phase,
            });
        }
        let &cohort_idx = self
            .device_to_cohort
            .get(device_id)
            .ok_or_else(|| SecAggRoundError::BannedOrUnknownDevice(device_id.to_string()))?;
        let cohort = &self.cohorts[cohort_idx];
        if !cohort.r2_submissions.contains_key(device_id) {
            return Err(SecAggRoundError::BannedOrUnknownDevice(device_id.to_string()));
        }
        Ok(ConsistencyProposal {
            round_id: cohort.directory.round_id.clone(),
            u3_members: cohort.u3_members.clone(),
        })
    }

    /// Round 3 (`ConsistencyCheck`): Verifies and stores a survivor's Ed25519 signature over $U_3$.
    pub fn submit_consistency_signature(
        &mut self,
        sig_msg: ConsistencySignature,
    ) -> Result<usize, SecAggRoundError> {
        if self.phase != SecAggPhase::ConsistencyCheck {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::ConsistencyCheck,
                actual: self.phase,
            });
        }
        let &cohort_idx = self
            .device_to_cohort
            .get(&sig_msg.device_id)
            .ok_or_else(|| SecAggRoundError::BannedOrUnknownDevice(sig_msg.device_id.clone()))?;
        let cohort = &mut self.cohorts[cohort_idx];
        if sig_msg.round_id != cohort.directory.round_id
            || !cohort.r2_submissions.contains_key(&sig_msg.device_id)
        {
            return Err(SecAggRoundError::BannedOrUnknownDevice(sig_msg.device_id));
        }
        if sig_msg.u3_members != cohort.u3_members {
            return Err(SecAggRoundError::InvalidCrypto(
                "client signed mismatched U_3 list".into(),
            ));
        }

        let pk_bytes = self
            .pinned_identities
            .get(&sig_msg.device_id)
            .ok_or_else(|| SecAggRoundError::BannedOrUnknownDevice(sig_msg.device_id.clone()))?;
        let vk = VerifyingKey::from_bytes(pk_bytes)
            .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
        let raw_sig = hex_decode(&sig_msg.signature_hex)
            .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
        let signature = Signature::from_slice(&raw_sig)
            .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;
        let expected_msg = r3_signing_message(&cohort.directory.round_id, &cohort.u3_members);
        vk.verify(&expected_msg, &signature)
            .map_err(|e| SecAggRoundError::InvalidCrypto(e.to_string()))?;

        cohort
            .r3_signatures
            .insert(sig_msg.device_id.clone(), sig_msg);
        Ok(cohort.r3_signatures.len())
    }

    /// Closes Round 3 (`ConsistencyCheck -> Unmasking`) once every cohort has `>= threshold` signatures.
    pub fn close_consistency(&mut self) -> Result<(), SecAggRoundError> {
        if self.phase != SecAggPhase::ConsistencyCheck {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::ConsistencyCheck,
                actual: self.phase,
            });
        }
        for cohort in &self.cohorts {
            if cohort.r3_signatures.len() < cohort.directory.threshold {
                return Err(SecAggRoundError::InsufficientParticipants {
                    got: cohort.r3_signatures.len(),
                    need: cohort.directory.threshold,
                });
            }
        }
        self.phase = SecAggPhase::Unmasking;
        Ok(())
    }

    pub fn consistency_bundle_for_device(
        &self,
        device_id: &str,
    ) -> Result<ConsistencyBundle, SecAggRoundError> {
        if self.phase != SecAggPhase::Unmasking {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::Unmasking,
                actual: self.phase,
            });
        }
        let &cohort_idx = self
            .device_to_cohort
            .get(device_id)
            .ok_or_else(|| SecAggRoundError::BannedOrUnknownDevice(device_id.to_string()))?;
        let cohort = &self.cohorts[cohort_idx];
        if !cohort.r3_signatures.contains_key(device_id) {
            return Err(SecAggRoundError::BannedOrUnknownDevice(device_id.to_string()));
        }
        Ok(ConsistencyBundle {
            round_id: cohort.directory.round_id.clone(),
            u3_members: cohort.u3_members.clone(),
            signatures: cohort.r3_signatures.values().cloned().collect(),
        })
    }

    /// Round 4 (`Unmasking`): Collects disjoint Shamir shares from verified $U_4$ members.
    pub fn submit_unmask_shares(
        &mut self,
        unmask: Round4UnmaskSubmission,
    ) -> Result<usize, SecAggRoundError> {
        if self.phase != SecAggPhase::Unmasking {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::Unmasking,
                actual: self.phase,
            });
        }
        let &cohort_idx = self
            .device_to_cohort
            .get(&unmask.device_id)
            .ok_or_else(|| SecAggRoundError::BannedOrUnknownDevice(unmask.device_id.clone()))?;
        let cohort = &mut self.cohorts[cohort_idx];
        if unmask.round_id != cohort.directory.round_id
            || !cohort.r3_signatures.contains_key(&unmask.device_id)
        {
            return Err(SecAggRoundError::BannedOrUnknownDevice(unmask.device_id));
        }

        // Enforce server-side disjointness check as well.
        if unmask
            .survivor_b_shares
            .keys()
            .any(|k| unmask.dropout_s_sk_shares.contains_key(k))
        {
            return Err(SecAggRoundError::InvalidCrypto(
                "non-disjoint share disclosure in Round 4".into(),
            ));
        }

        cohort
            .r4_submissions
            .insert(unmask.device_id.clone(), unmask);
        Ok(cohort.r4_submissions.len())
    }

    /// Unmasks all cohorts, applies Weiszfeld Geometric Median across cohort aggregates,
    /// runs `ProxyValidationGate` if configured, and updates `TrustRegistry`.
    pub fn finalize_round(
        &mut self,
        trust: &mut TrustRegistry,
    ) -> Result<SecAggFinalResult, SecAggRoundError> {
        if self.phase != SecAggPhase::Unmasking {
            return Err(SecAggRoundError::WrongPhase {
                expected: SecAggPhase::Unmasking,
                actual: self.phase,
            });
        }

        let round_id = self.round_id.clone().unwrap_or_default();
        let mut cohort_aggregates = Vec::new();
        let mut all_accepted = Vec::new();
        let mut all_dropped = Vec::new();
        let mut quarantine_errors = Vec::new();

        for cohort in &self.cohorts {
            let r4_vec: Vec<Round4UnmaskSubmission> =
                cohort.r4_submissions.values().cloned().collect();
            match server_unmask_and_aggregate(
                &cohort.directory,
                &cohort.r1_packages,
                &cohort.r2_submissions,
                &r4_vec,
            ) {
                Ok(unmasked) => {
                    cohort_aggregates.push(unmasked.aggregate);
                    all_accepted.extend(unmasked.accepted_devices);
                    all_dropped.extend(unmasked.dropped_or_excluded_devices);
                }
                Err(err) => {
                    let msg = err.to_string();
                    // If a specific client forged its self-mask commitment, ban it immediately.
                    for id in cohort.r2_submissions.keys() {
                        if msg.contains(&format!("client {id}")) {
                            for _ in 0..10 {
                                trust.update(id, -1.0);
                            }
                        }
                    }
                    quarantine_errors.push(msg);
                }
            }
        }

        all_accepted.sort();
        all_dropped.sort();
        let rejected_round2: Vec<String> = self.rejected_round2_devices.iter().cloned().collect();

        if cohort_aggregates.is_empty() {
            self.phase = SecAggPhase::Quarantined;
            let reason = quarantine_errors.join("; ");
            let res = SecAggFinalResult {
                round_id,
                phase: self.phase,
                secure_aggregation: true,
                cohort_count: self.cohorts.len(),
                aggregate: None,
                accepted_devices: Vec::new(),
                dropped_or_excluded_devices: all_dropped,
                rejected_round2_devices: rejected_round2,
                proxy_gate_verdict: None,
            };
            self.last_result = Some(res);
            return Err(SecAggRoundError::Quarantined(reason));
        }

        let combined = geometric_median_weiszfeld(&cohort_aggregates, 100, 1e-6);

        if let Some(gate) = &self.config.proxy_gate {
            let verdict = gate.evaluate_delta(&combined);
            if !verdict.accepted {
                self.phase = SecAggPhase::RejectedByProxyGate;
                for id in &all_accepted {
                    trust.update(id, -1.0);
                }
                let res = SecAggFinalResult {
                    round_id,
                    phase: self.phase,
                    secure_aggregation: true,
                    cohort_count: cohort_aggregates.len(),
                    aggregate: None,
                    accepted_devices: all_accepted,
                    dropped_or_excluded_devices: all_dropped,
                    rejected_round2_devices: rejected_round2,
                    proxy_gate_verdict: Some(verdict.clone()),
                };
                self.last_result = Some(res);
                return Err(SecAggRoundError::RejectedByProxyGate(format!(
                    "loss_before={} -> loss_after={}",
                    verdict.loss_before, verdict.loss_after
                )));
            }

            let sign = if verdict.loss_improvement > 0.0 {
                1.0
            } else {
                0.0
            };
            for id in &all_accepted {
                trust.update(id, sign);
            }
            self.phase = SecAggPhase::Complete;
            let res = SecAggFinalResult {
                round_id,
                phase: self.phase,
                secure_aggregation: true,
                cohort_count: cohort_aggregates.len(),
                aggregate: Some(combined),
                accepted_devices: all_accepted,
                dropped_or_excluded_devices: all_dropped,
                rejected_round2_devices: rejected_round2,
                proxy_gate_verdict: Some(verdict),
            };
            self.last_result = Some(res.clone());
            return Ok(res);
        }

        for id in &all_accepted {
            trust.update(id, 1.0);
        }
        self.phase = SecAggPhase::Complete;
        let res = SecAggFinalResult {
            round_id,
            phase: self.phase,
            secure_aggregation: true,
            cohort_count: cohort_aggregates.len(),
            aggregate: Some(combined),
            accepted_devices: all_accepted,
            dropped_or_excluded_devices: all_dropped,
            rejected_round2_devices: rejected_round2,
            proxy_gate_verdict: None,
        };
        self.last_result = Some(res.clone());
        Ok(res)
    }

    pub fn latest_result(&self) -> Option<&SecAggFinalResult> {
        self.last_result.as_ref()
    }
}
