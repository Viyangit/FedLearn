//! Loopback (`127.0.0.1:0`) end-to-end HTTP integration tests for `/secagg/round/*`.

use std::collections::BTreeMap;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use fedlearn_core::crypto::{
    secagg::{
        ConsistencyBundle, ConsistencyProposal, IdentityDirectory, Round0Directory, Round1Mailbox,
        SecAggClient,
    },
    shamir::{fp_add, hex_decode_32, hex_encode, i64_to_fp, QUANT_SCALE},
};
use fedlearn_server::{
    build_router,
    secagg_round::{SecAggFinalResult, SecAggPhase, StartSecAggConfig},
    AppState, PinIdentityRequest, SecAggStartResponse, UpdateTrustRequest,
};
use http_body_util::BodyExt;
use serde::de::DeserializeOwned;
use serde::Serialize;
use tower::ServiceExt;

async fn send_json<Req: Serialize, Resp: DeserializeOwned>(
    app: &axum::Router,
    method: &str,
    uri: &str,
    body: Option<&Req>,
) -> (StatusCode, Resp) {
    let payload = match body {
        Some(b) => serde_json::to_vec(b).expect("serialize req"),
        None => Vec::new(),
    };
    let mut builder = Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header("content-type", "application/json");
    }
    let req = builder.body(Body::from(payload)).expect("build req");
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = resp
        .into_body()
        .collect()
        .await
        .expect("collect body")
        .to_bytes();
    let parsed = serde_json::from_slice::<Resp>(&bytes).unwrap_or_else(|e| {
        panic!(
            "failed to parse response from {method} {uri} (status {status}): {e}; raw={}",
            String::from_utf8_lossy(&bytes)
        )
    });
    (status, parsed)
}

#[tokio::test]
async fn loopback_http_secagg_round_with_unequal_trust_dropout_and_poison_rejection() {
    // Bind a real ephemeral loopback listener (`127.0.0.1:0`) to exercise actual TCP/HTTP transport
    // as well as router state progression.
    let state = AppState::new();
    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback");
    let local_addr = listener.local_addr().expect("local_addr");
    assert!(local_addr.ip().is_loopback());

    // Spawn real loopback server in background task for full socket verification on final result fetch.
    let serve_app = app.clone();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, serve_app).await;
    });

    // 5 devices:
    // - dev-a, dev-b, dev-c: honest survivors with unequal trust scores
    // - dev-drop: drops out after Round 1 (`ShareKeys`)
    // - dev-poison: attempts to inject -1000.0 in Round 2 and gets rejected before U_3
    let device_ids = ["dev-a", "dev-b", "dev-c", "dev-drop", "dev-poison"];
    let mut clients: Vec<SecAggClient> = device_ids
        .iter()
        .enumerate()
        .map(|(i, id)| {
            let mut id_seed = [0_u8; 32];
            id_seed[0] = (i as u8) + 11;
            let mut eph_seed = [0_u8; 32];
            eph_seed[0] = (i as u8) + 91;
            SecAggClient::new(*id, &id_seed, &eph_seed)
        })
        .collect();

    // Pre-pin all Ed25519 device identities.
    for c in &clients {
        let req = PinIdentityRequest {
            device_id: c.device_id.clone(),
            id_pk_hex: hex_encode(&c.identity_public_key()),
        };
        let (st, _): (_, serde_json::Value) =
            send_json(&app, "POST", "/secagg/identity/pin", Some(&req)).await;
        assert_eq!(st, StatusCode::OK);
    }

    // Configure unequal trust weights via `/secagg/trust/update`.
    for _ in 0..5 {
        let _: (StatusCode, serde_json::Value) = send_json(
            &app,
            "POST",
            "/secagg/trust/update",
            Some(&UpdateTrustRequest {
                device_id: "dev-a".into(),
                delta_loss_sign: 1.0,
            }),
        )
        .await;
    }
    let _: (StatusCode, serde_json::Value) = send_json(
        &app,
        "POST",
        "/secagg/trust/update",
        Some(&UpdateTrustRequest {
            device_id: "dev-c".into(),
            delta_loss_sign: -1.0,
        }),
    )
    .await;

    let (st, dir_hex): (_, BTreeMap<String, String>) =
        send_json::<(), _>(&app, "GET", "/secagg/identity/directory", None).await;
    assert_eq!(st, StatusCode::OK);
    let mut pinned = IdentityDirectory::new();
    for (k, v) in dir_hex {
        pinned.insert(k, hex_decode_32(&v).expect("pk"));
    }

    // Start SecAgg round (single cohort of 5 -> threshold = floor(10/3)+1 = 4? Wait: 5 participants -> t = 4;
    // with 2 exclusions (dev-drop + dev-poison), 3 survivors remain, so set threshold_override = Some(3)
    // to test BOTH simultaneous dropout AND malicious rejection in a 5-party round!).
    let cfg = StartSecAggConfig {
        max_l2_norm: 3.0,
        min_cohort_size: 10,
        trust_temperature: 0.25,
        threshold_override: Some(3),
        equal_weights: false,
        proxy_gate: None,
    };
    let (st, start_resp): (_, SecAggStartResponse) =
        send_json(&app, "POST", "/secagg/round/start", Some(&cfg)).await;
    assert_eq!(st, StatusCode::OK);
    assert!(start_resp.secure_aggregation);
    assert_eq!(start_resp.phase, SecAggPhase::AdvertiseKeys);

    // Round 0: Advertise keys
    for c in &clients {
        let ad = c.advertise_keys(&start_resp.round_id);
        let (st, body): (_, serde_json::Value) =
            send_json(&app, "POST", "/secagg/round/advertise", Some(&ad)).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["secure_aggregation"], true);
    }
    let (st, _): (_, serde_json::Value) =
        send_json::<(), _>(&app, "POST", "/secagg/round/close-advertise", None).await;
    assert_eq!(st, StatusCode::OK);

    // Round 1: Share keys
    let mut assigned_weights = BTreeMap::new();
    for c in &mut clients {
        let (st, dir): (_, Round0Directory) = send_json::<(), _>(
            &app,
            "GET",
            &format!("/secagg/round/directory/{}", c.device_id),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        for p in &dir.participants {
            assigned_weights.insert(p.device_id.clone(), p.weight);
        }
        let pkg = c.create_share_package(&dir, &pinned).expect("r1");
        let (st2, _): (_, serde_json::Value) =
            send_json(&app, "POST", "/secagg/round/share-keys", Some(&pkg)).await;
        assert_eq!(st2, StatusCode::OK);
    }
    // Verify weights are genuinely unequal!
    assert!(
        (assigned_weights["dev-a"] - assigned_weights["dev-c"]).abs() > 0.05,
        "expected unequal trust weights, got {assigned_weights:?}"
    );

    let (st, _): (_, serde_json::Value) =
        send_json::<(), _>(&app, "POST", "/secagg/round/close-share-keys", None).await;
    assert_eq!(st, StatusCode::OK);

    // Round 2:
    // - dev-a, dev-b, dev-c submit valid updates
    // - dev-drop disconnects (never submits Round 2)
    // - dev-poison tampers its masked vector with -1000.0 and receives HTTP 400!
    let honest_updates: BTreeMap<&str, [f32; 3]> = BTreeMap::from([
        ("dev-a", [1.5, -0.5, 0.25]),
        ("dev-b", [0.5, 1.25, -0.75]),
        ("dev-c", [1.0, 0.0, 2.0]),
    ]);

    for c in clients.iter_mut().take(3) {
        let (st, mb): (_, Round1Mailbox) = send_json::<(), _>(
            &app,
            "GET",
            &format!("/secagg/round/mailbox/{}", c.device_id),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let sub = c
            .create_masked_input(&mb, &honest_updates[c.device_id.as_str()])
            .expect("r2");
        let (st2, _): (_, serde_json::Value) =
            send_json(&app, "POST", "/secagg/round/submit", Some(&sub)).await;
        assert_eq!(st2, StatusCode::OK);
    }

    // Poisoner tampering attempt -> HTTP 400 Bad Request
    {
        let poison_client = &mut clients[4];
        let (_, mb): (_, Round1Mailbox) = send_json::<(), _>(
            &app,
            "GET",
            &format!("/secagg/round/mailbox/{}", poison_client.device_id),
            None,
        )
        .await;
        let mut poison_sub = poison_client
            .create_masked_input(&mb, &[0.1, 0.1, 0.1])
            .expect("decoy");
        let w_poison = assigned_weights["dev-poison"] as f64;
        let spike = (-1000.0 * w_poison * QUANT_SCALE).round() as i64;
        for coord_val in &mut poison_sub.masked_vector {
            *coord_val = fp_add(*coord_val, i64_to_fp(spike));
        }
        let (st_bad, err_body): (_, serde_json::Value) =
            send_json(&app, "POST", "/secagg/round/submit", Some(&poison_sub)).await;
        assert_eq!(st_bad, StatusCode::BAD_REQUEST);
        assert_eq!(err_body["ok"], false);
    }

    let (st, _): (_, serde_json::Value) =
        send_json::<(), _>(&app, "POST", "/secagg/round/close-collection", None).await;
    assert_eq!(st, StatusCode::OK);

    // Round 3: ConsistencyCheck over U_3 = {dev-a, dev-b, dev-c}
    for c in clients.iter_mut().take(3) {
        let (st, prop): (_, ConsistencyProposal) = send_json::<(), _>(
            &app,
            "GET",
            &format!("/secagg/round/consistency/{}", c.device_id),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(prop.u3_members, vec!["dev-a", "dev-b", "dev-c"]);
        let sig = c.sign_consistency_proposal(&prop).expect("sign r3");
        let (st2, _): (_, serde_json::Value) =
            send_json(&app, "POST", "/secagg/round/consistency", Some(&sig)).await;
        assert_eq!(st2, StatusCode::OK);
    }
    let (st, _): (_, serde_json::Value) =
        send_json::<(), _>(&app, "POST", "/secagg/round/close-consistency", None).await;
    assert_eq!(st, StatusCode::OK);

    // Round 4: Unmasking
    for c in clients.iter_mut().take(3) {
        let (st, bundle): (_, ConsistencyBundle) = send_json::<(), _>(
            &app,
            "GET",
            &format!("/secagg/round/consistency-bundle/{}", c.device_id),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let unmask = c.unmask(&bundle, &pinned).expect("unmask");
        let (st2, _): (_, serde_json::Value) =
            send_json(&app, "POST", "/secagg/round/unmask", Some(&unmask)).await;
        assert_eq!(st2, StatusCode::OK);
    }

    let (st, result): (_, SecAggFinalResult) =
        send_json::<(), _>(&app, "POST", "/secagg/round/aggregate", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(result.secure_aggregation);
    assert_eq!(result.phase, SecAggPhase::Complete);
    assert_eq!(result.accepted_devices, vec!["dev-a", "dev-b", "dev-c"]);
    assert_eq!(
        result.dropped_or_excluded_devices,
        vec!["dev-drop", "dev-poison"]
    );
    assert_eq!(result.rejected_round2_devices, vec!["dev-poison"]);

    let wa = assigned_weights["dev-a"] as f64;
    let wb = assigned_weights["dev-b"] as f64;
    let wc = assigned_weights["dev-c"] as f64;
    let w_sum = wa + wb + wc;
    let agg = result.aggregate.expect("unmasked aggregate");
    for idx in 0..3 {
        let expected = ((wa * honest_updates["dev-a"][idx] as f64)
            + (wb * honest_updates["dev-b"][idx] as f64)
            + (wc * honest_updates["dev-c"][idx] as f64))
            / w_sum;
        assert!(
            (agg[idx] as f64 - expected).abs() < 1e-5,
            "coord {idx}: got {}, expected {expected}",
            agg[idx]
        );
    }

    // Also read `/secagg/round/result` over the real bound TCP loopback socket (`127.0.0.1:<port>`).
    let mut stream = tokio::net::TcpStream::connect(local_addr)
        .await
        .expect("connect loopback");
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let raw_req = format!(
        "GET /secagg/round/result HTTP/1.1\r\nHost: {local_addr}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(raw_req.as_bytes()).await.expect("write");
    let mut raw_resp = Vec::new();
    stream.read_to_end(&mut raw_resp).await.expect("read");
    let resp_str = String::from_utf8_lossy(&raw_resp);
    assert!(resp_str.contains("200 OK"));
    assert!(resp_str.contains("\"secure_aggregation\":true"));

    server_handle.abort();
}
