//! Secure aggregation protocol based on **Bonawitz et al. (ACM CCS 2017)**, Section 4.2,
//! over $\mathbb{F}_p$ ($p = 2^{61} - 1$), paired with separate Layer A Ristretto255 Pedersen
//! norm-bound and masked-payload consistency proofs (`crate::crypto::norm_proof`).
//!
//! Full threat model, adversary classes, threshold bounds, why client sketches are retired
//! from security enforcement, and residual risks are documented in `docs/secagg-threat-model.md`.

use std::collections::{BTreeMap, BTreeSet};

use curve25519_dalek::{ristretto::RistrettoPoint, scalar::Scalar};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};

use crate::{
    crypto::{
        norm_proof::{
            commit_fp_mask_vector, commit_signed_vector, decode_point, decode_scalar,
            derive_deterministic_scalar, encode_point, encode_scalar, max_quantized_sq_norm,
            prove_l2_norm_bound, prove_quotient_bound, verify_aggregate_pedersen_sum,
            verify_l2_norm_bound, verify_masked_commitment_relation, verify_quotient_bound,
            NormBoundProof, QuotientBoundProof,
        },
        shamir::{
            decrypt_share_envelope, dequantize_weighted_sum, encrypt_share_envelope,
            expand_fp_mask, fp_add, fp_sub, fp_to_centered_i64, hex_decode, hex_decode_32,
            hex_encode, quantize_weighted, reconstruct_secret_32, serde_fp_vec, split_secret_32,
            EncryptedShareEnvelope, PeerSharePlaintext, SecretShare32, FP_MODULUS,
        },
    },
    FedLearnError,
};

/// Threshold selection policy for Shamir $(t, N)$ reconstruction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ThresholdPolicy {
    /// Active-server resilient threshold ($t = \lfloor 2N/3 \rfloor + 1$ for $N \ge 4$,
    /// and $t = 2$ for $N \in \{2, 3\}$ so 3-device cohorts tolerate 1 dropout/exclusion
    /// while overlapping survivor quorums still prevent split-view signing among honest peers).
    ActiveServerDefault,
    /// Strict $\lfloor 2N/3 \rfloor + 1$ for every $N \ge 1$.
    ActiveServerStrict,
    /// Semi-honest server threshold $t = \lfloor N/2 \rfloor + 1$.
    HonestButCurious,
    /// Explicit caller-specified threshold $t$.
    Custom(usize),
}

impl ThresholdPolicy {
    pub fn compute_threshold(self, n: usize) -> Result<usize, FedLearnError> {
        if n < 2 {
            return Err(FedLearnError::Crypto {
                message: format!("SecAgg requires at least 2 participants, got {n}"),
            });
        }
        let t = match self {
            ThresholdPolicy::ActiveServerDefault => {
                if n <= 3 {
                    2
                } else {
                    (2 * n) / 3 + 1
                }
            }
            ThresholdPolicy::ActiveServerStrict => (2 * n) / 3 + 1,
            ThresholdPolicy::HonestButCurious => (n / 2) + 1,
            ThresholdPolicy::Custom(custom) => custom,
        };
        if t < 2 || t > n {
            return Err(FedLearnError::Crypto {
                message: format!("invalid SecAgg threshold t={t} for n={n}"),
            });
        }
        Ok(t)
    }
}

/// Pinned mapping of `device_id` -> 32-byte Ed25519 verifying key (`[u8; 32]`).
pub type IdentityDirectory = BTreeMap<String, [u8; 32]>;

/// Round 0 (`AdvertiseKeys`): signed public key advertisement from one device.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyAdvertisement {
    pub round_id: String,
    pub device_id: String,
    pub id_pk_hex: String,
    pub c_pk_hex: String,
    pub s_pk_hex: String,
    pub signature_hex: String,
}

/// Broadcast entry in the Round 0 key directory ($U_1$).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdvertisedPeer {
    pub shamir_index: u32,
    pub device_id: String,
    pub weight: f32,
    pub id_pk_hex: String,
    pub c_pk_hex: String,
    pub s_pk_hex: String,
    pub signature_hex: String,
}

/// Broadcast directory published by the server at the end of Round 0.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Round0Directory {
    pub round_id: String,
    pub threshold: usize,
    pub max_l2_norm: f32,
    pub participants: Vec<AdvertisedPeer>,
}

/// Round 1 (`ShareKeys`) message sent from a client in $U_1$ to the server.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Round1SharePackage {
    pub round_id: String,
    pub device_id: String,
    /// SHA-256 commitment to `b_seed` (`SHA256("fedlearn-bseed-commit-v2:" || round_id || ":" || device_id || ":" || b_seed)`).
    pub b_seed_hash_hex: String,
    pub envelopes: Vec<EncryptedShareEnvelope>,
}

/// Server mailbox delivered to each $u \in U_2$ before Round 2 (`MaskedInputCollection`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Round1Mailbox {
    pub round_id: String,
    pub u2_members: Vec<String>,
    pub envelopes_for_device: Vec<EncryptedShareEnvelope>,
}

/// Peer pairwise mask commitment entry $(v, M_{u,v})$ included in Round 2.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerMaskCommitment {
    pub peer_id: String,
    pub commitment_hex: String,
}

/// Round 2 (`MaskedInputCollection`) payload submitted by client $u \in U_2$.
///
/// Note: Contains **no** `sketch` field. Input norm validity is proven via `norm_proof`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Round2MaskedInput {
    pub round_id: String,
    pub device_id: String,
    #[serde(with = "serde_fp_vec")]
    pub masked_vector: Vec<u64>,
    /// Masked scalar $r^{\text{masked}}_u \in \mathbb{F}_\ell$ for Round 4 homomorphic sum verification.
    pub r_masked_hex: String,
    /// Combined scalar $\sigma_u \in \mathbb{F}_\ell$ binding $y_u$ to $C_u, B_u, K_u, M_{u,v}$.
    pub sigma_hex: String,
    /// Homomorphic Pedersen vector commitment $C_u = \sum_i \tilde{q}_{u,i} G_i + r_u H$.
    pub vector_commitment_hex: String,
    /// Self-mask Pedersen commitment $B_u = \sum_i b_{u,i} G_i + \rho_u H$.
    pub self_mask_commitment_hex: String,
    /// Per-peer pairwise mask Pedersen commitments $M_{u,v}$ for $v \in U_2 \setminus \{u\}$.
    pub peer_mask_commitments: Vec<PeerMaskCommitment>,
    /// Zero-knowledge proof that $\|\tilde{q}_u\|_2^2 \le B_{\max}$.
    pub norm_proof: NormBoundProof,
    /// Bounded wraparound quotient proof for $K_u$.
    pub quotient_proof: QuotientBoundProof,
}

/// Round 3 (`ConsistencyCheck`) survivor proposal sent by server to $U_3$.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsistencyProposal {
    pub round_id: String,
    pub u3_members: Vec<String>,
}

/// Round 3 signature returned by client $u \in U_3$.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsistencySignature {
    pub round_id: String,
    pub device_id: String,
    pub u3_members: Vec<String>,
    pub signature_hex: String,
}

/// Round 3 signature bundle broadcast by server to $U_4$ to authorize Round 4 unmasking.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsistencyBundle {
    pub round_id: String,
    pub u3_members: Vec<String>,
    pub signatures: Vec<ConsistencySignature>,
}

/// Disjoint share disclosure from client $u \in U_4$ in Round 4 (`Unmasking`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Round4UnmaskSubmission {
    pub round_id: String,
    pub device_id: String,
    /// Shares of `b_seed_v` ONLY for surviving peers $v \in U_3$.
    pub survivor_b_shares: BTreeMap<String, SecretShare32>,
    /// Shares of `s_sk_d` ONLY for dropped/excluded peers $d \in U_2 \setminus U_3$.
    pub dropout_s_sk_shares: BTreeMap<String, SecretShare32>,
}

fn expand_subseed(master_seed: &[u8; 32], label: &[u8]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(b"fedlearn-secagg-client-v2"), master_seed);
    let mut out = [0_u8; 32];
    hk.expand(label, &mut out).expect("subseed expand");
    out
}

pub fn r0_signing_message(round_id: &str, device_id: &str, c_pk_hex: &str, s_pk_hex: &str) -> Vec<u8> {
    format!("fedlearn-secagg-r0:{round_id}:{device_id}:{c_pk_hex}:{s_pk_hex}").into_bytes()
}

pub fn r3_signing_message(round_id: &str, sorted_u3: &[String]) -> Vec<u8> {
    format!("fedlearn-secagg-r3:{round_id}:{}", sorted_u3.join(",")).into_bytes()
}

pub fn compute_b_seed_hash(round_id: &str, device_id: &str, b_seed: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"fedlearn-bseed-commit-v2:");
    h.update(round_id.as_bytes());
    h.update(b":");
    h.update(device_id.as_bytes());
    h.update(b":");
    h.update(b_seed);
    h.finalize().into()
}

pub fn canonical_pair_context(round_id: &str, id_a: &str, id_b: &str) -> String {
    let (lo, hi) = if id_a < id_b {
        (id_a, id_b)
    } else {
        (id_b, id_a)
    };
    format!("pair:{round_id}:{lo}:{hi}")
}

pub fn self_mask_fp(round_id: &str, device_id: &str, b_seed: &[u8; 32], dim: usize) -> Vec<u64> {
    let ctx = format!("self-fp:{round_id}:{device_id}");
    expand_fp_mask(b_seed, ctx.as_bytes(), dim)
}

pub fn self_mask_rho(round_id: &str, device_id: &str, b_seed: &[u8; 32]) -> Scalar {
    let ctx = format!("{round_id}:{device_id}");
    derive_deterministic_scalar(b"self-rho-v2", b_seed, ctx.as_bytes())
}

pub fn self_r_mask(round_id: &str, device_id: &str, b_seed: &[u8; 32]) -> Scalar {
    let ctx = format!("{round_id}:{device_id}");
    derive_deterministic_scalar(b"r-self-mask-v2", b_seed, ctx.as_bytes())
}

pub fn pairwise_mask_components(
    round_id: &str,
    id_a: &str,
    id_b: &str,
    dh_shared: &[u8; 32],
    dim: usize,
) -> (Vec<u64>, Scalar, Scalar, RistrettoPoint) {
    let pair_ctx = canonical_pair_context(round_id, id_a, id_b);
    let m_fp = expand_fp_mask(dh_shared, pair_ctx.as_bytes(), dim);
    let mu = derive_deterministic_scalar(b"pair-mu-v2", dh_shared, pair_ctx.as_bytes());
    let r_pair = derive_deterministic_scalar(b"r-pair-mask-v2", dh_shared, pair_ctx.as_bytes());
    let m_comm = commit_fp_mask_vector(&m_fp, &mu);
    (m_fp, mu, r_pair, m_comm)
}

pub fn verify_key_advertisement(
    ad: &KeyAdvertisement,
    pinned_identities: Option<&IdentityDirectory>,
) -> Result<(), FedLearnError> {
    let id_pk_bytes = hex_decode_32(&ad.id_pk_hex)?;
    let _c_pk_bytes = hex_decode_32(&ad.c_pk_hex)?;
    let _s_pk_bytes = hex_decode_32(&ad.s_pk_hex)?;

    if let Some(dir) = pinned_identities {
        let expected = dir.get(&ad.device_id).ok_or_else(|| FedLearnError::Crypto {
            message: format!("unpinned device identity in SecAgg: {}", ad.device_id),
        })?;
        if expected != &id_pk_bytes {
            return Err(FedLearnError::Crypto {
                message: format!("Ed25519 identity key mismatch for {}", ad.device_id),
            });
        }
    }

    let vk = VerifyingKey::from_bytes(&id_pk_bytes).map_err(|_| FedLearnError::Crypto {
        message: format!("invalid Ed25519 public key for {}", ad.device_id),
    })?;
    let sig_raw = hex_decode(&ad.signature_hex)?;
    let sig = Signature::from_slice(&sig_raw).map_err(|_| FedLearnError::Crypto {
        message: format!("invalid Ed25519 signature bytes for {}", ad.device_id),
    })?;
    let msg = r0_signing_message(&ad.round_id, &ad.device_id, &ad.c_pk_hex, &ad.s_pk_hex);
    vk.verify(&msg, &sig).map_err(|_| FedLearnError::Crypto {
        message: format!("Round 0 signature verification failed for {}", ad.device_id),
    })
}

/// Private per-device state machine for one Bonawitz SecAgg round.
///
/// Private keys and seeds remain strictly inside this struct and are never exposed
/// in peer broadcast structs.
pub struct SecAggClient {
    pub device_id: String,
    id_signing_key: SigningKey,
    c_sk: StaticSecret,
    s_sk: StaticSecret,
    s_sk_bytes: [u8; 32],
    b_seed: [u8; 32],
    master_seed: [u8; 32],
    cached_directory: Option<Round0Directory>,
    cached_u2: Option<BTreeSet<String>>,
    decrypted_shares: BTreeMap<String, PeerSharePlaintext>,
    signed_u3: Option<Vec<String>>,
    unmasked: bool,
}

impl SecAggClient {
    /// Creates a client with deterministic identity key (from `identity_seed`) and fresh
    /// per-round ephemeral secrets (from `ephemeral_round_seed`).
    pub fn new(
        device_id: impl Into<String>,
        identity_seed: &[u8; 32],
        ephemeral_round_seed: &[u8; 32],
    ) -> Self {
        let id_signing_key = SigningKey::from_bytes(identity_seed);
        let c_bytes = expand_subseed(ephemeral_round_seed, b"c-sk");
        let s_bytes = expand_subseed(ephemeral_round_seed, b"s-sk");
        let b_seed = expand_subseed(ephemeral_round_seed, b"b-seed");
        let c_sk = StaticSecret::from(c_bytes);
        let s_sk = StaticSecret::from(s_bytes);
        // Store the exact clamped/raw bytes that StaticSecret::from reconstructs identically.
        let s_sk_bytes = s_sk.to_bytes();

        Self {
            device_id: device_id.into(),
            id_signing_key,
            c_sk,
            s_sk,
            s_sk_bytes,
            b_seed,
            master_seed: *ephemeral_round_seed,
            cached_directory: None,
            cached_u2: None,
            decrypted_shares: BTreeMap::new(),
            signed_u3: None,
            unmasked: false,
        }
    }

    pub fn identity_public_key(&self) -> [u8; 32] {
        self.id_signing_key.verifying_key().to_bytes()
    }

    pub fn c_public_key(&self) -> [u8; 32] {
        *PublicKey::from(&self.c_sk).as_bytes()
    }

    pub fn s_public_key(&self) -> [u8; 32] {
        *PublicKey::from(&self.s_sk).as_bytes()
    }

    /// Round 0 (`AdvertiseKeys`): Signs and emits ephemeral public keys.
    pub fn advertise_keys(&self, round_id: &str) -> KeyAdvertisement {
        let id_pk_hex = hex_encode(&self.identity_public_key());
        let c_pk_hex = hex_encode(&self.c_public_key());
        let s_pk_hex = hex_encode(&self.s_public_key());
        let msg = r0_signing_message(round_id, &self.device_id, &c_pk_hex, &s_pk_hex);
        let sig = self.id_signing_key.sign(&msg);
        KeyAdvertisement {
            round_id: round_id.to_string(),
            device_id: self.device_id.clone(),
            id_pk_hex,
            c_pk_hex,
            s_pk_hex,
            signature_hex: hex_encode(&sig.to_bytes()),
        }
    }

    /// Round 1 (`ShareKeys`): Verifies peer key signatures in `directory`, generates $(t, |U_1|)$
    /// Shamir shares of `s_sk` and `b_seed`, and encrypts each share envelope via `ChaCha20Poly1305`.
    pub fn create_share_package(
        &mut self,
        directory: &Round0Directory,
        pinned_identities: &IdentityDirectory,
    ) -> Result<Round1SharePackage, FedLearnError> {
        let n = directory.participants.len();
        if directory.threshold < 2 || directory.threshold > n {
            return Err(FedLearnError::Crypto {
                message: "invalid threshold in Round 0 directory".to_string(),
            });
        }

        let mut seen_ids = BTreeSet::new();
        let mut found_self = false;
        for (idx, peer) in directory.participants.iter().enumerate() {
            if peer.shamir_index != (idx as u32 + 1) {
                return Err(FedLearnError::Crypto {
                    message: "non-canonical Shamir index in Round 0 directory".to_string(),
                });
            }
            if !seen_ids.insert(peer.device_id.clone()) {
                return Err(FedLearnError::Crypto {
                    message: "duplicate device_id in Round 0 directory".to_string(),
                });
            }
            let ad = KeyAdvertisement {
                round_id: directory.round_id.clone(),
                device_id: peer.device_id.clone(),
                id_pk_hex: peer.id_pk_hex.clone(),
                c_pk_hex: peer.c_pk_hex.clone(),
                s_pk_hex: peer.s_pk_hex.clone(),
                signature_hex: peer.signature_hex.clone(),
            };
            verify_key_advertisement(&ad, Some(pinned_identities))?;
            if peer.device_id == self.device_id {
                if peer.c_pk_hex != hex_encode(&self.c_public_key())
                    || peer.s_pk_hex != hex_encode(&self.s_public_key())
                {
                    return Err(FedLearnError::Crypto {
                        message: "server substituted own advertised public keys".to_string(),
                    });
                }
                found_self = true;
            }
        }
        if !found_self {
            return Err(FedLearnError::Crypto {
                message: "self not present in Round 0 directory".to_string(),
            });
        }

        let s_rng_seed = expand_subseed(&self.master_seed, b"shamir-s-sk");
        let b_rng_seed = expand_subseed(&self.master_seed, b"shamir-b-seed");
        let s_shares = split_secret_32(&self.s_sk_bytes, directory.threshold, n, &s_rng_seed)?;
        let b_shares = split_secret_32(&self.b_seed, directory.threshold, n, &b_rng_seed)?;

        let mut envelopes = Vec::with_capacity(n);
        for (idx, peer) in directory.participants.iter().enumerate() {
            let recipient_c_pk = PublicKey::from(hex_decode_32(&peer.c_pk_hex)?);
            let plaintext = PeerSharePlaintext {
                round_id: directory.round_id.clone(),
                sender_id: self.device_id.clone(),
                recipient_id: peer.device_id.clone(),
                s_sk_share: s_shares[idx].clone(),
                b_seed_share: b_shares[idx].clone(),
            };
            envelopes.push(encrypt_share_envelope(
                &self.c_sk,
                &recipient_c_pk,
                &plaintext,
            )?);
        }

        self.cached_directory = Some(directory.clone());
        let b_hash = compute_b_seed_hash(&directory.round_id, &self.device_id, &self.b_seed);
        Ok(Round1SharePackage {
            round_id: directory.round_id.clone(),
            device_id: self.device_id.clone(),
            b_seed_hash_hex: hex_encode(&b_hash),
            envelopes,
        })
    }

    /// Round 2 (`MaskedInputCollection`): Decrypts peer share envelopes from $U_2$, pre-scales
    /// `update` by the server-assigned public weight $w_u$, applies full-domain $\mathbb{F}_p$
    /// self + pairwise masks, and attaches Layer A Pedersen norm and consistency proofs.
    pub fn create_masked_input(
        &mut self,
        mailbox: &Round1Mailbox,
        update: &[f32],
    ) -> Result<Round2MaskedInput, FedLearnError> {
        if update.is_empty() {
            return Err(FedLearnError::Crypto {
                message: "cannot mask empty update vector".to_string(),
            });
        }
        let dir = self.cached_directory.as_ref().ok_or_else(|| FedLearnError::Crypto {
            message: "Round 1 must complete before Round 2".to_string(),
        })?;
        if mailbox.round_id != dir.round_id {
            return Err(FedLearnError::Crypto {
                message: "round_id mismatch in Round 1 mailbox".to_string(),
            });
        }

        let peer_by_id: BTreeMap<&str, &AdvertisedPeer> = dir
            .participants
            .iter()
            .map(|p| (p.device_id.as_str(), p))
            .collect();

        let u2_set: BTreeSet<String> = mailbox.u2_members.iter().cloned().collect();
        if u2_set.len() < dir.threshold || !u2_set.contains(&self.device_id) {
            return Err(FedLearnError::Crypto {
                message: "insufficient or invalid U_2 set in Round 1 mailbox".to_string(),
            });
        }
        for id in &u2_set {
            if !peer_by_id.contains_key(id.as_str()) {
                return Err(FedLearnError::Crypto {
                    message: format!("unknown device {id} in U_2"),
                });
            }
        }

        // Decrypt and authenticate share envelopes from every member of U_2.
        let mut shares_map = BTreeMap::new();
        for env in &mailbox.envelopes_for_device {
            if env.recipient_id != self.device_id {
                return Err(FedLearnError::Crypto {
                    message: "received share envelope addressed to wrong recipient".to_string(),
                });
            }
            if !u2_set.contains(&env.sender_id) {
                continue;
            }
            let sender_peer = peer_by_id.get(env.sender_id.as_str()).ok_or_else(|| {
                FedLearnError::Crypto {
                    message: format!("unknown sender {} in envelope", env.sender_id),
                }
            })?;
            let sender_c_pk = PublicKey::from(hex_decode_32(&sender_peer.c_pk_hex)?);
            let decrypted =
                decrypt_share_envelope(&self.c_sk, &sender_c_pk, &dir.round_id, env)?;
            shares_map.insert(env.sender_id.clone(), decrypted);
        }
        for member in &u2_set {
            if !shares_map.contains_key(member) {
                return Err(FedLearnError::Crypto {
                    message: format!("missing authenticated share envelope from U_2 peer {member}"),
                });
            }
        }

        let my_peer = peer_by_id[self.device_id.as_str()];
        let dim = update.len();
        let (q_signed, _q_fp) = quantize_weighted(update, my_peer.weight)?;

        let r_u = derive_deterministic_scalar(
            b"input-r-blind-v2",
            &self.master_seed,
            dir.round_id.as_bytes(),
        );
        let kappa_u = derive_deterministic_scalar(
            b"quot-kappa-blind-v2",
            &self.master_seed,
            dir.round_id.as_bytes(),
        );
        let c_u = commit_signed_vector(&q_signed, &r_u);

        let b_fp = self_mask_fp(&dir.round_id, &self.device_id, &self.b_seed, dim);
        let rho_u = self_mask_rho(&dir.round_id, &self.device_id, &self.b_seed);
        let b_comm = commit_fp_mask_vector(&b_fp, &rho_u);
        let mut r_masked = r_u + self_r_mask(&dir.round_id, &self.device_id, &self.b_seed);
        let mut sigma_u = r_u + rho_u - Scalar::from(FP_MODULUS) * kappa_u;

        let mut sum_int: Vec<i128> = (0..dim)
            .map(|i| (q_signed[i] as i128) + (b_fp[i] as i128))
            .collect();
        let mut peer_mask_commitments = Vec::with_capacity(u2_set.len().saturating_sub(1));

        for peer_id in &u2_set {
            if peer_id == &self.device_id {
                continue;
            }
            let peer_info = peer_by_id[peer_id.as_str()];
            let peer_s_pk = PublicKey::from(hex_decode_32(&peer_info.s_pk_hex)?);
            let dh = self.s_sk.diffie_hellman(&peer_s_pk);
            let (m_fp, mu_uv, r_pair_uv, m_comm) = pairwise_mask_components(
                &dir.round_id,
                &self.device_id,
                peer_id,
                dh.as_bytes(),
                dim,
            );
            if self.device_id < *peer_id {
                for i in 0..dim {
                    sum_int[i] += m_fp[i] as i128;
                }
                sigma_u += mu_uv;
                r_masked += r_pair_uv;
            } else {
                for i in 0..dim {
                    sum_int[i] -= m_fp[i] as i128;
                }
                sigma_u -= mu_uv;
                r_masked -= r_pair_uv;
            }
            peer_mask_commitments.push(PeerMaskCommitment {
                peer_id: peer_id.clone(),
                commitment_hex: encode_point(&m_comm),
            });
        }

        let p_i128 = FP_MODULUS as i128;
        let mut masked_vector = Vec::with_capacity(dim);
        let mut quotients = Vec::with_capacity(dim);
        for &raw in &sum_int {
            let y_i = raw.rem_euclid(p_i128);
            let k_i = (raw - y_i) / p_i128;
            masked_vector.push(y_i as u64);
            quotients.push(k_i as i64);
        }

        let max_sq_norm = max_quantized_sq_norm(my_peer.weight, dir.max_l2_norm, dim)?;
        let norm_seed = expand_subseed(&self.master_seed, b"norm-proof-rng");
        let norm_proof = prove_l2_norm_bound(
            &dir.round_id,
            &self.device_id,
            &q_signed,
            &r_u,
            &c_u,
            max_sq_norm,
            &norm_seed,
        )?;

        let quot_seed = expand_subseed(&self.master_seed, b"quot-proof-rng");
        let (_k_comm, quotient_proof) =
            prove_quotient_bound(&dir.round_id, &self.device_id, &quotients, &kappa_u, &quot_seed)?;

        self.cached_u2 = Some(u2_set);
        self.decrypted_shares = shares_map;

        Ok(Round2MaskedInput {
            round_id: dir.round_id.clone(),
            device_id: self.device_id.clone(),
            masked_vector,
            r_masked_hex: encode_scalar(&r_masked),
            sigma_hex: encode_scalar(&sigma_u),
            vector_commitment_hex: encode_point(&c_u),
            self_mask_commitment_hex: encode_point(&b_comm),
            peer_mask_commitments,
            norm_proof,
            quotient_proof,
        })
    }

    /// Round 3 (`ConsistencyCheck`): Verifies survivor proposal $U_3 \subseteq U_2$, $|U_3| \ge t$,
    /// refuses equivocating re-proposals, and signs canonical $U_3$ with Ed25519.
    pub fn sign_consistency_proposal(
        &mut self,
        proposal: &ConsistencyProposal,
    ) -> Result<ConsistencySignature, FedLearnError> {
        let dir = self.cached_directory.as_ref().ok_or_else(|| FedLearnError::Crypto {
            message: "missing Round 0 directory in Round 3".to_string(),
        })?;
        let u2 = self.cached_u2.as_ref().ok_or_else(|| FedLearnError::Crypto {
            message: "Round 2 must complete before Round 3".to_string(),
        })?;
        if proposal.round_id != dir.round_id {
            return Err(FedLearnError::Crypto {
                message: "round_id mismatch in Round 3 consistency proposal".to_string(),
            });
        }

        let u3_set: BTreeSet<String> = proposal.u3_members.iter().cloned().collect();
        if u3_set.len() != proposal.u3_members.len() {
            return Err(FedLearnError::Crypto {
                message: "duplicate members in Round 3 survivor set".to_string(),
            });
        }
        if u3_set.len() < dir.threshold {
            return Err(FedLearnError::Crypto {
                message: format!(
                    "survivor set U_3 size {} below threshold {}",
                    u3_set.len(),
                    dir.threshold
                ),
            });
        }
        if !u3_set.is_subset(u2) {
            return Err(FedLearnError::Crypto {
                message: "U_3 contains devices outside U_2".to_string(),
            });
        }
        if !u3_set.contains(&self.device_id) {
            return Err(FedLearnError::Crypto {
                message: "honest survivor refuses to sign U_3 excluding itself".to_string(),
            });
        }

        let canonical_u3: Vec<String> = u3_set.into_iter().collect();
        if let Some(existing) = &self.signed_u3 {
            if existing != &canonical_u3 {
                return Err(FedLearnError::Crypto {
                    message: "server equivocation detected: conflicting U_3 proposal in Round 3"
                        .to_string(),
                });
            }
        } else {
            self.signed_u3 = Some(canonical_u3.clone());
        }

        let msg = r3_signing_message(&dir.round_id, &canonical_u3);
        let sig = self.id_signing_key.sign(&msg);
        Ok(ConsistencySignature {
            round_id: dir.round_id.clone(),
            device_id: self.device_id.clone(),
            u3_members: canonical_u3,
            signature_hex: hex_encode(&sig.to_bytes()),
        })
    }

    /// Round 4 (`Unmasking`): Verifies $\ge t$ distinct valid Ed25519 signatures on the identical
    /// canonical $U_3$ and releases disjoint Shamir shares (`b_seed` for $U_3$, `s_sk` for $U_2 \setminus U_3$).
    pub fn unmask(
        &mut self,
        bundle: &ConsistencyBundle,
        pinned_identities: &IdentityDirectory,
    ) -> Result<Round4UnmaskSubmission, FedLearnError> {
        if self.unmasked {
            return Err(FedLearnError::Crypto {
                message: "Round 4 unmasking already executed for this round".to_string(),
            });
        }
        let dir = self.cached_directory.as_ref().ok_or_else(|| FedLearnError::Crypto {
            message: "missing Round 0 directory in Round 4".to_string(),
        })?;
        let u2 = self.cached_u2.as_ref().ok_or_else(|| FedLearnError::Crypto {
            message: "missing U_2 state in Round 4".to_string(),
        })?;
        let signed_u3 = self.signed_u3.as_ref().ok_or_else(|| FedLearnError::Crypto {
            message: "Round 3 consistency check must succeed before Round 4 unmasking".to_string(),
        })?;
        if bundle.round_id != dir.round_id {
            return Err(FedLearnError::Crypto {
                message: "round_id mismatch in Round 4 consistency bundle".to_string(),
            });
        }

        let u3_set: BTreeSet<String> = bundle.u3_members.iter().cloned().collect();
        let canonical_u3: Vec<String> = u3_set.iter().cloned().collect();
        if &canonical_u3 != signed_u3 {
            return Err(FedLearnError::Crypto {
                message: "server equivocation detected: Round 4 U_3 differs from signed Round 3 U_3"
                    .to_string(),
            });
        }
        if canonical_u3.len() < dir.threshold {
            return Err(FedLearnError::Crypto {
                message: "U_3 smaller than threshold in Round 4".to_string(),
            });
        }

        let msg = r3_signing_message(&dir.round_id, &canonical_u3);
        let mut valid_signers = BTreeSet::new();
        for sig_entry in &bundle.signatures {
            if sig_entry.round_id != dir.round_id || !u3_set.contains(&sig_entry.device_id) {
                return Err(FedLearnError::Crypto {
                    message: "invalid signer in Round 4 consistency bundle".to_string(),
                });
            }
            let entry_canonical: Vec<String> = sig_entry
                .u3_members
                .iter()
                .cloned()
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            if entry_canonical != canonical_u3 {
                return Err(FedLearnError::Crypto {
                    message: "conflicting U_3 list inside Round 4 signature bundle".to_string(),
                });
            }
            let id_pk_bytes = pinned_identities
                .get(&sig_entry.device_id)
                .ok_or_else(|| FedLearnError::Crypto {
                    message: format!("unpinned signer {} in Round 4", sig_entry.device_id),
                })?;
            let vk = VerifyingKey::from_bytes(id_pk_bytes).map_err(|_| FedLearnError::Crypto {
                message: "invalid pinned Ed25519 key".to_string(),
            })?;
            let sig_bytes = hex_decode(&sig_entry.signature_hex)?;
            let sig = Signature::from_slice(&sig_bytes).map_err(|_| FedLearnError::Crypto {
                message: "invalid signature encoding in Round 4".to_string(),
            })?;
            vk.verify(&msg, &sig).map_err(|_| FedLearnError::Crypto {
                message: format!(
                    "Round 3 consistency signature verification failed for {}",
                    sig_entry.device_id
                ),
            })?;
            valid_signers.insert(sig_entry.device_id.clone());
        }

        if valid_signers.len() < dir.threshold {
            return Err(FedLearnError::Crypto {
                message: format!(
                    "insufficient valid U_3 signatures in Round 4: got {}, need {}",
                    valid_signers.len(),
                    dir.threshold
                ),
            });
        }

        let mut survivor_b_shares = BTreeMap::new();
        let mut dropout_s_sk_shares = BTreeMap::new();
        for peer_id in u2 {
            let share_pkg = self.decrypted_shares.get(peer_id).ok_or_else(|| {
                FedLearnError::Crypto {
                    message: format!("missing decrypted share for {peer_id}"),
                }
            })?;
            if u3_set.contains(peer_id) {
                survivor_b_shares.insert(peer_id.clone(), share_pkg.b_seed_share.clone());
            } else {
                dropout_s_sk_shares.insert(peer_id.clone(), share_pkg.s_sk_share.clone());
            }
        }

        // Strict disjointness assertion: never reveal both shares for any device.
        debug_assert!(survivor_b_shares
            .keys()
            .all(|k| !dropout_s_sk_shares.contains_key(k)));

        self.unmasked = true;
        Ok(Round4UnmaskSubmission {
            round_id: dir.round_id.clone(),
            device_id: self.device_id.clone(),
            survivor_b_shares,
            dropout_s_sk_shares,
        })
    }
}

/// Validates a single client's Round 2 submission (L2 norm bound + quotient bound +
/// local commitment parsing) prior to admitting the client into $U_3$.
pub fn validate_round2_submission_standalone(
    directory: &Round0Directory,
    u2_members: &BTreeSet<String>,
    expected_dim: Option<usize>,
    submission: &Round2MaskedInput,
) -> Result<(), FedLearnError> {
    if submission.round_id != directory.round_id {
        return Err(FedLearnError::Crypto {
            message: "round_id mismatch in Round 2 submission".to_string(),
        });
    }
    if !u2_members.contains(&submission.device_id) {
        return Err(FedLearnError::Crypto {
            message: format!("device {} is not in U_2", submission.device_id),
        });
    }
    let dim = submission.masked_vector.len();
    if dim == 0 {
        return Err(FedLearnError::Crypto {
            message: "empty masked_vector".to_string(),
        });
    }
    if let Some(exp) = expected_dim {
        if dim != exp {
            return Err(FedLearnError::DimensionMismatch);
        }
    }
    for &v in &submission.masked_vector {
        if v >= FP_MODULUS {
            return Err(FedLearnError::Crypto {
                message: "masked coordinate outside F_p".to_string(),
            });
        }
    }

    let peer = directory
        .participants
        .iter()
        .find(|p| p.device_id == submission.device_id)
        .ok_or_else(|| FedLearnError::Crypto {
            message: "unknown participant in directory".to_string(),
        })?;

    let c_u = decode_point(&submission.vector_commitment_hex)?;
    let b_u = decode_point(&submission.self_mask_commitment_hex)?;
    let sigma_u = decode_scalar(&submission.sigma_hex)?;
    let _r_masked = decode_scalar(&submission.r_masked_hex)?;

    let max_sq_norm = max_quantized_sq_norm(peer.weight, directory.max_l2_norm, dim)?;
    verify_l2_norm_bound(
        &directory.round_id,
        &submission.device_id,
        dim,
        &c_u,
        max_sq_norm,
        &submission.norm_proof,
    )?;

    let k_u = verify_quotient_bound(
        &directory.round_id,
        &submission.device_id,
        dim,
        &submission.quotient_proof,
    )?;

    let expected_peer_count = u2_members.len().saturating_sub(1);
    if submission.peer_mask_commitments.len() != expected_peer_count {
        return Err(FedLearnError::Crypto {
            message: "peer_mask_commitments count mismatch for U_2".to_string(),
        });
    }

    let mut seen_peers = BTreeSet::new();
    let mut added_masks = Vec::new();
    let mut subtracted_masks = Vec::new();
    for pm in &submission.peer_mask_commitments {
        if pm.peer_id == submission.device_id || !u2_members.contains(&pm.peer_id) {
            return Err(FedLearnError::Crypto {
                message: "invalid peer_id in peer_mask_commitments".to_string(),
            });
        }
        if !seen_peers.insert(pm.peer_id.clone()) {
            return Err(FedLearnError::Crypto {
                message: "duplicate peer_id in peer_mask_commitments".to_string(),
            });
        }
        let pt = decode_point(&pm.commitment_hex)?;
        if submission.device_id < pm.peer_id {
            added_masks.push(pt);
        } else {
            subtracted_masks.push(pt);
        }
    }

    verify_masked_commitment_relation(
        &submission.masked_vector,
        &sigma_u,
        &c_u,
        &b_u,
        &k_u,
        &added_masks,
        &subtracted_masks,
    )
}

/// Output of Round 4 unmasking and weighted aggregation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnmaskedAggregateResult {
    pub aggregate: Vec<f32>,
    pub accepted_devices: Vec<String>,
    pub dropped_or_excluded_devices: Vec<String>,
    pub total_weight: f64,
}

/// Executes Round 4 server unmasking, verifies `b_seed` hashes, `s_sk` public keys,
/// pairwise commitment symmetry, self-mask commitments $B_v$, and the aggregate
/// homomorphic Pedersen sum check, returning the exact weighted mean.
pub fn server_unmask_and_aggregate(
    directory: &Round0Directory,
    u2_packages: &BTreeMap<String, Round1SharePackage>,
    u3_submissions: &BTreeMap<String, Round2MaskedInput>,
    unmask_submissions: &[Round4UnmaskSubmission],
) -> Result<UnmaskedAggregateResult, FedLearnError> {
    if unmask_submissions.len() < directory.threshold {
        return Err(FedLearnError::Crypto {
            message: format!(
                "insufficient Round 4 unmasking responses: got {}, need {}",
                unmask_submissions.len(),
                directory.threshold
            ),
        });
    }
    if u3_submissions.len() < directory.threshold {
        return Err(FedLearnError::Crypto {
            message: "U_3 size below threshold".to_string(),
        });
    }

    let peer_by_id: BTreeMap<&str, &AdvertisedPeer> = directory
        .participants
        .iter()
        .map(|p| (p.device_id.as_str(), p))
        .collect();

    let u2_ids: BTreeSet<String> = u2_packages.keys().cloned().collect();
    let u3_ids: BTreeSet<String> = u3_submissions.keys().cloned().collect();
    let dropped_ids: BTreeSet<String> = u2_ids.difference(&u3_ids).cloned().collect();

    // Cross-check pairwise mask commitments M_{u,v} == M_{v,u} across all surviving pairs in U_3.
    for u in &u3_ids {
        let sub_u = &u3_submissions[u];
        for pm in &sub_u.peer_mask_commitments {
            if let Some(sub_v) = u3_submissions.get(&pm.peer_id) {
                let reverse = sub_v
                    .peer_mask_commitments
                    .iter()
                    .find(|x| &x.peer_id == u)
                    .ok_or_else(|| FedLearnError::Crypto {
                        message: format!("missing symmetric peer commitment between {u} and {}", pm.peer_id),
                    })?;
                if reverse.commitment_hex != pm.commitment_hex {
                    return Err(FedLearnError::Crypto {
                        message: format!(
                            "pairwise mask commitment dispute between {u} and {}",
                            pm.peer_id
                        ),
                    });
                }
            }
        }
    }

    let dim = u3_submissions
        .values()
        .next()
        .map(|s| s.masked_vector.len())
        .unwrap_or(0);

    let mut sum_fp = vec![0_u64; dim];
    let mut sum_r_masked = Scalar::ZERO;
    let mut survivor_commitments = Vec::with_capacity(u3_ids.len());
    let mut total_weight = 0.0_f64;

    for u in &u3_ids {
        let sub = &u3_submissions[u];
        for i in 0..dim {
            sum_fp[i] = fp_add(sum_fp[i], sub.masked_vector[i]);
        }
        sum_r_masked += decode_scalar(&sub.r_masked_hex)?;
        survivor_commitments.push(decode_point(&sub.vector_commitment_hex)?);
        total_weight += peer_by_id[u.as_str()].weight as f64;
    }

    // Reconstruct b_seed_v for every v in U_3, verify hash + B_v commitment, and subtract self-masks.
    for v in &u3_ids {
        let mut shares = Vec::new();
        let mut seen_x = BTreeSet::new();
        for resp in unmask_submissions {
            if let Some(sh) = resp.survivor_b_shares.get(v) {
                if seen_x.insert(sh.x) {
                    shares.push(sh.clone());
                }
            }
        }
        let b_seed = reconstruct_secret_32(&shares, directory.threshold)?;
        let expected_hash = hex_encode(&compute_b_seed_hash(&directory.round_id, v, &b_seed));
        let r1_pkg = u2_packages.get(v).ok_or_else(|| FedLearnError::Crypto {
            message: format!("missing Round 1 package for survivor {v}"),
        })?;
        if r1_pkg.b_seed_hash_hex != expected_hash {
            return Err(FedLearnError::Crypto {
                message: format!("tampered b_seed commitment detected for client {v}"),
            });
        }

        let b_fp = self_mask_fp(&directory.round_id, v, &b_seed, dim);
        let rho_v = self_mask_rho(&directory.round_id, v, &b_seed);
        let expected_b_comm = encode_point(&commit_fp_mask_vector(&b_fp, &rho_v));
        if u3_submissions[v].self_mask_commitment_hex != expected_b_comm {
            return Err(FedLearnError::Crypto {
                message: format!(
                    "malicious masked-input mismatch: self-mask commitment forged by client {v}"
                ),
            });
        }

        for i in 0..dim {
            sum_fp[i] = fp_sub(sum_fp[i], b_fp[i]);
        }
        sum_r_masked -= self_r_mask(&directory.round_id, v, &b_seed);
    }

    // Reconstruct s_sk_d for every dropped/excluded client d in U_2 \ U_3, verify public key,
    // verify survivors' M_{u,d} commitments, and cancel dangling pairwise masks.
    for d in &dropped_ids {
        let mut shares = Vec::new();
        let mut seen_x = BTreeSet::new();
        for resp in unmask_submissions {
            if let Some(sh) = resp.dropout_s_sk_shares.get(d) {
                if seen_x.insert(sh.x) {
                    shares.push(sh.clone());
                }
            }
        }
        let s_sk_bytes = reconstruct_secret_32(&shares, directory.threshold)?;
        let s_sk_d = StaticSecret::from(s_sk_bytes);
        let derived_pk_hex = hex_encode(PublicKey::from(&s_sk_d).as_bytes());
        let expected_pk_hex = &peer_by_id[d.as_str()].s_pk_hex;
        if &derived_pk_hex != expected_pk_hex {
            return Err(FedLearnError::Crypto {
                message: format!("reconstructed s_sk does not match advertised s_pk for {d}"),
            });
        }

        for u in &u3_ids {
            let u_peer = peer_by_id[u.as_str()];
            let u_s_pk = PublicKey::from(hex_decode_32(&u_peer.s_pk_hex)?);
            let dh = s_sk_d.diffie_hellman(&u_s_pk);
            let (m_fp, _mu_ud, r_pair_ud, m_comm) =
                pairwise_mask_components(&directory.round_id, u, d, dh.as_bytes(), dim);

            let reported_m = u3_submissions[u]
                .peer_mask_commitments
                .iter()
                .find(|x| &x.peer_id == d)
                .ok_or_else(|| FedLearnError::Crypto {
                    message: format!("missing pairwise commitment from {u} for dropped peer {d}"),
                })?;
            if reported_m.commitment_hex != encode_point(&m_comm) {
                return Err(FedLearnError::Crypto {
                    message: format!(
                        "survivor {u} forged pairwise mask commitment for dropped peer {d}"
                    ),
                });
            }

            // Survivor u added +m_{u,d} when u < d, or subtracted -m_{d,u} when u > d.
            if u < d {
                for i in 0..dim {
                    sum_fp[i] = fp_sub(sum_fp[i], m_fp[i]);
                }
                sum_r_masked -= r_pair_ud;
            } else {
                for i in 0..dim {
                    sum_fp[i] = fp_add(sum_fp[i], m_fp[i]);
                }
                sum_r_masked += r_pair_ud;
            }
        }
    }

    let centered_sum: Vec<i64> = sum_fp.iter().map(|&x| fp_to_centered_i64(x)).collect();
    verify_aggregate_pedersen_sum(&survivor_commitments, &centered_sum, &sum_r_masked)?;

    let aggregate = dequantize_weighted_sum(&sum_fp, total_weight)?;
    Ok(UnmaskedAggregateResult {
        aggregate,
        accepted_devices: u3_ids.into_iter().collect(),
        dropped_or_excluded_devices: dropped_ids.into_iter().collect(),
        total_weight,
    })
}
