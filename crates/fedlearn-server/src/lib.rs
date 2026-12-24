//! FedLearn aggregation server library and Axum HTTP router.
//!
//! Secure aggregation endpoints (`/secagg/round/*`) implement the 5-round
//! Bonawitz et al. (CCS 2017) protocol with separate Layer A Pedersen norm-bound
//! proofs and Layer B cohort Geometric Median + proxy-loss gating.
//! See `docs/secagg-threat-model.md` for the complete threat model and residual risks.

pub mod byzantine;
pub mod round;
pub mod secagg_round;
pub mod trust;

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use fedlearn_core::crypto::{
    secagg::{
        ConsistencySignature, KeyAdvertisement, Round1SharePackage, Round2MaskedInput,
        Round4UnmaskSubmission,
    },
    shamir::hex_encode,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    round::{DeviceSubmission, RoundManager},
    secagg_round::{SecAggCoordinator, SecAggFinalResult, SecAggPhase, SecAggRoundError, StartSecAggConfig},
    trust::TrustRegistry,
};

#[derive(Clone)]
pub struct AppState {
    pub round: Arc<Mutex<RoundManager>>,
    pub secagg: Arc<Mutex<SecAggCoordinator>>,
    pub trust: Arc<Mutex<TrustRegistry>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

impl AppState {
    pub fn new() -> Self {
        Self {
            round: Arc::new(Mutex::new(RoundManager::new())),
            secagg: Arc::new(Mutex::new(SecAggCoordinator::new())),
            trust: Arc::new(Mutex::new(TrustRegistry::new())),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ApiErrorBody {
    pub ok: bool,
    pub error: String,
}

fn map_secagg_err(err: SecAggRoundError) -> Response {
    let status = match &err {
        SecAggRoundError::WrongPhase { .. } | SecAggRoundError::InsufficientParticipants { .. } => {
            StatusCode::CONFLICT
        }
        SecAggRoundError::BannedOrUnknownDevice(_) => StatusCode::FORBIDDEN,
        SecAggRoundError::InvalidCrypto(_) | SecAggRoundError::RejectedSubmission { .. } => {
            StatusCode::BAD_REQUEST
        }
        SecAggRoundError::Quarantined(_) | SecAggRoundError::RejectedByProxyGate(_) => {
            StatusCode::UNPROCESSABLE_ENTITY
        }
    };
    (
        status,
        Json(ApiErrorBody {
            ok: false,
            error: err.to_string(),
        }),
    )
        .into_response()
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        // Legacy plaintext / distillation scaffold routes
        .route("/round/start", post(start_round))
        .route("/round/register", post(register))
        .route("/round/submit", post(submit))
        .route("/distillation/submit", post(submit_distillation))
        // Plan 2 Bonawitz et al. SecAgg routes (`secure_aggregation: true`)
        .route("/secagg/identity/pin", post(secagg_pin_identity))
        .route("/secagg/identity/directory", get(secagg_get_identities))
        .route("/secagg/trust/update", post(secagg_update_trust))
        .route("/secagg/round/start", post(secagg_start_round))
        .route("/secagg/round/advertise", post(secagg_advertise))
        .route("/secagg/round/close-advertise", post(secagg_close_advertise))
        .route("/secagg/round/directory/:device_id", get(secagg_get_directory))
        .route("/secagg/round/share-keys", post(secagg_share_keys))
        .route("/secagg/round/close-share-keys", post(secagg_close_share_keys))
        .route("/secagg/round/mailbox/:device_id", get(secagg_get_mailbox))
        .route("/secagg/round/submit", post(secagg_submit_masked))
        .route("/secagg/round/close-collection", post(secagg_close_collection))
        .route(
            "/secagg/round/consistency/:device_id",
            get(secagg_get_consistency_proposal),
        )
        .route("/secagg/round/consistency", post(secagg_submit_consistency))
        .route(
            "/secagg/round/close-consistency",
            post(secagg_close_consistency),
        )
        .route(
            "/secagg/round/consistency-bundle/:device_id",
            get(secagg_get_consistency_bundle),
        )
        .route("/secagg/round/unmask", post(secagg_submit_unmask))
        .route("/secagg/round/aggregate", post(secagg_finalize_aggregate))
        .route("/secagg/round/result", get(secagg_get_result))
        .with_state(state)
}

#[derive(Debug, Serialize)]
struct StartRoundResponse {
    round_id: Uuid,
}

#[derive(Debug, Deserialize)]
struct RegisterRequest {
    device_id: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct OkResponse {
    pub ok: bool,
}

#[derive(Debug, Deserialize)]
struct DistillationSubmitRequest {
    device_id: String,
    soft_labels: Vec<f32>,
}

async fn start_round(State(state): State<AppState>) -> Json<StartRoundResponse> {
    let mut round = state.round.lock().expect("round lock");
    let round_id = round.start_round();
    Json(StartRoundResponse { round_id })
}

async fn register(
    State(state): State<AppState>,
    Json(req): Json<RegisterRequest>,
) -> Json<OkResponse> {
    let mut round = state.round.lock().expect("round lock");
    round.register_device(&req.device_id);
    Json(OkResponse { ok: true })
}

async fn submit(
    State(state): State<AppState>,
    Json(submission): Json<DeviceSubmission>,
) -> Json<OkResponse> {
    let mut round = state.round.lock().expect("round lock");
    round.submit_update(submission);
    Json(OkResponse { ok: true })
}

async fn submit_distillation(
    State(state): State<AppState>,
    Json(req): Json<DistillationSubmitRequest>,
) -> Json<OkResponse> {
    let mut round = state.round.lock().expect("round lock");
    round.submit_soft_labels(req.device_id, req.soft_labels);
    Json(OkResponse { ok: true })
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PinIdentityRequest {
    pub device_id: String,
    pub id_pk_hex: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct UpdateTrustRequest {
    pub device_id: String,
    pub delta_loss_sign: f32,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct UpdateTrustResponse {
    pub ok: bool,
    pub device_id: String,
    pub score: f32,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SecAggStartResponse {
    pub round_id: String,
    pub phase: SecAggPhase,
    pub secure_aggregation: bool,
    pub max_l2_norm: f32,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SecAggCountResponse {
    pub ok: bool,
    pub phase: SecAggPhase,
    pub count: usize,
    pub secure_aggregation: bool,
}

async fn secagg_pin_identity(
    State(state): State<AppState>,
    Json(req): Json<PinIdentityRequest>,
) -> Response {
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.pin_identity(req.device_id, &req.id_pk_hex) {
        Ok(()) => Json(OkResponse { ok: true }).into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_get_identities(State(state): State<AppState>) -> Json<BTreeMap<String, String>> {
    let secagg = state.secagg.lock().expect("secagg lock");
    let map = secagg
        .pinned_identities
        .iter()
        .map(|(k, v)| (k.clone(), hex_encode(v)))
        .collect();
    Json(map)
}

async fn secagg_update_trust(
    State(state): State<AppState>,
    Json(req): Json<UpdateTrustRequest>,
) -> Json<UpdateTrustResponse> {
    let mut trust = state.trust.lock().expect("trust lock");
    let score = trust.update(&req.device_id, req.delta_loss_sign);
    Json(UpdateTrustResponse {
        ok: true,
        device_id: req.device_id,
        score,
    })
}

async fn secagg_start_round(
    State(state): State<AppState>,
    body: Option<Json<StartSecAggConfig>>,
) -> Json<SecAggStartResponse> {
    let cfg = body.map(|Json(c)| c).unwrap_or_default();
    let max_l2_norm = cfg.max_l2_norm;
    let mut secagg = state.secagg.lock().expect("secagg lock");
    let round_id = secagg.start_round(cfg);
    Json(SecAggStartResponse {
        round_id,
        phase: secagg.phase,
        secure_aggregation: true,
        max_l2_norm,
    })
}

async fn secagg_advertise(
    State(state): State<AppState>,
    Json(ad): Json<KeyAdvertisement>,
) -> Response {
    let trust = state.trust.lock().expect("trust lock");
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.submit_advertisement(ad, &trust) {
        Ok(count) => Json(SecAggCountResponse {
            ok: true,
            phase: secagg.phase,
            count,
            secure_aggregation: true,
        })
        .into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_close_advertise(State(state): State<AppState>) -> Response {
    let trust = state.trust.lock().expect("trust lock");
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.close_advertise(&trust) {
        Ok(cohorts) => Json(SecAggCountResponse {
            ok: true,
            phase: secagg.phase,
            count: cohorts,
            secure_aggregation: true,
        })
        .into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_get_directory(
    State(state): State<AppState>,
    Path(device_id): Path<String>,
) -> Response {
    let secagg = state.secagg.lock().expect("secagg lock");
    match secagg.directory_for_device(&device_id) {
        Ok(dir) => Json(dir.clone()).into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_share_keys(
    State(state): State<AppState>,
    Json(pkg): Json<Round1SharePackage>,
) -> Response {
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.submit_share_package(pkg) {
        Ok(count) => Json(SecAggCountResponse {
            ok: true,
            phase: secagg.phase,
            count,
            secure_aggregation: true,
        })
        .into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_close_share_keys(State(state): State<AppState>) -> Response {
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.close_share_keys() {
        Ok(()) => Json(SecAggCountResponse {
            ok: true,
            phase: secagg.phase,
            count: 0,
            secure_aggregation: true,
        })
        .into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_get_mailbox(
    State(state): State<AppState>,
    Path(device_id): Path<String>,
) -> Response {
    let secagg = state.secagg.lock().expect("secagg lock");
    match secagg.mailbox_for_device(&device_id) {
        Ok(mailbox) => Json(mailbox).into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_submit_masked(
    State(state): State<AppState>,
    Json(sub): Json<Round2MaskedInput>,
) -> Response {
    let mut trust = state.trust.lock().expect("trust lock");
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.submit_masked_input(sub, &mut trust) {
        Ok(count) => Json(SecAggCountResponse {
            ok: true,
            phase: secagg.phase,
            count,
            secure_aggregation: true,
        })
        .into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_close_collection(State(state): State<AppState>) -> Response {
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.close_collection() {
        Ok(()) => Json(SecAggCountResponse {
            ok: true,
            phase: secagg.phase,
            count: 0,
            secure_aggregation: true,
        })
        .into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_get_consistency_proposal(
    State(state): State<AppState>,
    Path(device_id): Path<String>,
) -> Response {
    let secagg = state.secagg.lock().expect("secagg lock");
    match secagg.consistency_proposal_for_device(&device_id) {
        Ok(proposal) => Json(proposal).into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_submit_consistency(
    State(state): State<AppState>,
    Json(sig): Json<ConsistencySignature>,
) -> Response {
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.submit_consistency_signature(sig) {
        Ok(count) => Json(SecAggCountResponse {
            ok: true,
            phase: secagg.phase,
            count,
            secure_aggregation: true,
        })
        .into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_close_consistency(State(state): State<AppState>) -> Response {
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.close_consistency() {
        Ok(()) => Json(SecAggCountResponse {
            ok: true,
            phase: secagg.phase,
            count: 0,
            secure_aggregation: true,
        })
        .into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_get_consistency_bundle(
    State(state): State<AppState>,
    Path(device_id): Path<String>,
) -> Response {
    let secagg = state.secagg.lock().expect("secagg lock");
    match secagg.consistency_bundle_for_device(&device_id) {
        Ok(bundle) => Json(bundle).into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_submit_unmask(
    State(state): State<AppState>,
    Json(unmask): Json<Round4UnmaskSubmission>,
) -> Response {
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.submit_unmask_shares(unmask) {
        Ok(count) => Json(SecAggCountResponse {
            ok: true,
            phase: secagg.phase,
            count,
            secure_aggregation: true,
        })
        .into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_finalize_aggregate(State(state): State<AppState>) -> Response {
    let mut trust = state.trust.lock().expect("trust lock");
    let mut secagg = state.secagg.lock().expect("secagg lock");
    match secagg.finalize_round(&mut trust) {
        Ok(res) => Json(res).into_response(),
        Err(e) => map_secagg_err(e),
    }
}

async fn secagg_get_result(State(state): State<AppState>) -> Response {
    let secagg = state.secagg.lock().expect("secagg lock");
    if let Some(res) = secagg.latest_result() {
        Json(res.clone()).into_response()
    } else {
        let placeholder = SecAggFinalResult {
            round_id: secagg.round_id.clone().unwrap_or_default(),
            phase: secagg.phase,
            secure_aggregation: true,
            cohort_count: 0,
            aggregate: None,
            accepted_devices: Vec::new(),
            dropped_or_excluded_devices: Vec::new(),
            rejected_round2_devices: Vec::new(),
            proxy_gate_verdict: None,
        };
        Json(placeholder).into_response()
    }
}
