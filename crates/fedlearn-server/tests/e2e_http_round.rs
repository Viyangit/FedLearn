//! Loopback HTTP integration tests for the plaintext-DP `/round/*` lifecycle (no secure aggregation).

use axum::body::Body;
use axum::http::{Request, StatusCode};
use fedlearn_server::{build_router, AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn call(app: &axum::Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    let payload = match body {
        Some(b) => {
            builder = builder.header("content-type", "application/json");
            serde_json::to_vec(&b).expect("serialize")
        }
        None => Vec::new(),
    };
    let resp = app
        .clone()
        .oneshot(builder.body(Body::from(payload)).expect("request"))
        .await
        .expect("oneshot");
    let status = resp.status();
    let bytes = resp.into_body().collect().await.expect("body").to_bytes();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

#[tokio::test]
async fn plaintext_round_lifecycle_over_loopback() {
    let app = build_router(AppState::new());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    assert!(addr.ip().is_loopback());
    let serve_app = app.clone();
    let server = tokio::spawn(async move {
        axum::serve(listener, serve_app).await.expect("serve");
    });

    // Nothing is possible before a round starts.
    let (st, _) = call(&app, "POST", "/round/register", Some(json!({"device_id": "dev-a"}))).await;
    assert_eq!(st, StatusCode::CONFLICT);
    let (st, _) = call(&app, "GET", "/round/result", None).await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, started) = call(&app, "POST", "/round/start", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(started["secure_aggregation"], json!(false));
    assert_eq!(started["state"], json!("Registering"));
    let round_id = started["round_id"].as_str().expect("round_id").to_string();

    // Collect with nobody registered is a conflict, not a silent no-op.
    let (st, _) = call(&app, "POST", "/round/collect", None).await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, reg) = call(&app, "POST", "/round/register", Some(json!({"device_id": "dev-a"}))).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reg["participant_count"], json!(1));
    assert_eq!(reg["round_id"], json!(round_id));
    let (_, reg) = call(&app, "POST", "/round/register", Some(json!({"device_id": "dev-b"}))).await;
    assert_eq!(reg["participant_count"], json!(2));

    // Submitting before collection opens is a state error.
    let (st, _) = call(
        &app,
        "POST",
        "/round/submit",
        Some(json!({"device_id": "dev-a", "dp_update": [1.0, 2.0]})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, collecting) = call(&app, "POST", "/round/collect", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(collecting["state"], json!("Collecting"));

    // Unregistered device -> 400, never 200.
    let (st, _) = call(
        &app,
        "POST",
        "/round/submit",
        Some(json!({"device_id": "intruder", "dp_update": [1.0, 2.0]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Aggregating with no submissions -> 409 and the round stays open.
    let (st, _) = call(&app, "POST", "/round/aggregate", None).await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, s1) = call(
        &app,
        "POST",
        "/round/submit",
        Some(json!({"device_id": "dev-a", "dp_update": [1.0, 2.0, 3.0], "clip_norm_hint": 1.0})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s1["submission_count"], json!(1));

    // Dimension mismatch -> 400.
    let (st, _) = call(
        &app,
        "POST",
        "/round/submit",
        Some(json!({"device_id": "dev-b", "dp_update": [1.0, 2.0]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, s2) = call(
        &app,
        "POST",
        "/round/submit",
        Some(json!({"device_id": "dev-b", "dp_update": [3.0, 4.0, 5.0]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s2["submission_count"], json!(2));

    let (st, status) = call(&app, "GET", "/round/status", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status["secure_aggregation"], json!(false));
    assert_eq!(status["aggregation_mode"], json!("plaintext_dp"));
    assert_eq!(status["submission_count"], json!(2));

    let (st, agg) = call(&app, "POST", "/round/aggregate", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(agg["secure_aggregation"], json!(false));
    assert_eq!(agg["aggregation_mode"], json!("plaintext_dp"));
    assert_eq!(agg["submission_count"], json!(2));
    assert_eq!(agg["state"], json!("Complete"));
    let aggregate: Vec<f64> = agg["aggregate"]
        .as_array()
        .expect("aggregate")
        .iter()
        .map(|v| v.as_f64().expect("num"))
        .collect();
    for (got, want) in aggregate.iter().zip([2.0, 3.0, 4.0]) {
        assert!((got - want).abs() < 1e-5, "got {got}, want {want}");
    }

    // Late submissions after completion are rejected.
    let (st, _) = call(
        &app,
        "POST",
        "/round/submit",
        Some(json!({"device_id": "dev-a", "dp_update": [9.0, 9.0, 9.0]})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Fetch the cached result through a real TCP socket.
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(addr).await.expect("connect");
    let req = format!("GET /round/result HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).await.expect("write");
    let mut raw = String::new();
    stream.read_to_string(&mut raw).await.expect("read");
    assert!(raw.starts_with("HTTP/1.1 200"), "unexpected response: {raw}");
    assert!(raw.contains("\"secure_aggregation\":false"));
    assert!(raw.contains("\"aggregation_mode\":\"plaintext_dp\""));
    server.abort();
}

#[tokio::test]
async fn distillation_aggregate_endpoint_returns_mean_and_errors_cleanly() {
    let app = build_router(AppState::new());
    call(&app, "POST", "/round/start", None).await;
    call(&app, "POST", "/round/register", Some(json!({"device_id": "dev-a"}))).await;
    call(&app, "POST", "/round/register", Some(json!({"device_id": "dev-b"}))).await;
    call(&app, "POST", "/round/collect", None).await;

    let (st, _) = call(&app, "POST", "/distillation/aggregate", None).await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, _) = call(
        &app,
        "POST",
        "/distillation/submit",
        Some(json!({"device_id": "ghost", "soft_labels": [0.5, 0.5]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    call(&app, "POST", "/distillation/submit", Some(json!({"device_id": "dev-a", "soft_labels": [0.2, 0.8]}))).await;
    call(&app, "POST", "/distillation/submit", Some(json!({"device_id": "dev-b", "soft_labels": [0.4, 0.6]}))).await;
    let (st, agg) = call(&app, "POST", "/distillation/aggregate", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(agg["secure_aggregation"], json!(false));
    let a: Vec<f64> = agg["aggregate"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
    assert!((a[0] - 0.3).abs() < 1e-6 && (a[1] - 0.7).abs() < 1e-6);
}
