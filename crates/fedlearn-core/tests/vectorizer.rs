use fedlearn_core::adapter::cold_start::svd_style_cold_start;
use fedlearn_core::adapter::lora::LoraAdapter;
use fedlearn_core::session::session::Interaction;
use fedlearn_core::session::vectorizer::embed_text;

/// Reference values produced by `embedText("hello world", 16)` in `packages/fedlearn-js/src/vectorizer.ts`.
const HELLO_WORLD_16: [f32; 16] = [
    -1.33333, 0.0, -0.66667, 0.66667, -1.33333, 0.66667, 0.0, 1.33333, -1.33333, 1.33333, -1.33333,
    0.0, -1.33333, 0.66667, 0.0, 1.33333,
];

#[test]
fn rust_vectorizer_matches_typescript_reference() {
    let v = embed_text("hello world", 16);
    for (got, want) in v.iter().zip(HELLO_WORLD_16.iter()) {
        assert!((got - want).abs() < 1e-4, "got {got}, want {want}");
    }
}

#[test]
fn vectorizer_is_case_and_punctuation_insensitive_and_unit_rms() {
    let a = embed_text("Hello, WORLD!", 64);
    let b = embed_text("hello world", 64);
    assert_eq!(a, b);
    let rms = (a.iter().map(|x| x * x).sum::<f32>() / a.len() as f32).sqrt();
    assert!((rms - 1.0).abs() < 1e-4);
    assert!(embed_text("", 8).iter().all(|x| *x == 0.0));
}

fn adapter() -> LoraAdapter {
    let mut layer = svd_style_cold_start(0, 16, 16, 4).expect("layer");
    // Non-zero B so both factors receive gradient.
    for (i, v) in layer.b.data.iter_mut().enumerate() {
        *v = 0.05 * ((i % 7) as f32 - 3.0);
    }
    LoraAdapter {
        rank: 4,
        layers: vec![layer],
        user_id: "u".to_string(),
        session_count: 0,
        budget_remaining: 8.0,
    }
}

fn layer_loss(adapter: &LoraAdapter, x: &[f32], y: &[f32]) -> f32 {
    let l = &adapter.layers[0];
    let d = l.a.rows;
    let mut loss = 0.0;
    for j in 0..d {
        let mut pred = 0.0;
        for k in 0..l.a.cols {
            let mut h = 0.0;
            for i in 0..d {
                h += x[i] * l.a.get(i, k);
            }
            pred += h * l.b.get(k, j);
        }
        loss += (pred - y[j]).powi(2);
    }
    loss / d as f32
}

#[test]
fn session_delta_applied_via_apply_delta_reduces_loss() {
    let mut a = adapter();
    let d = a.layers[0].a.rows;
    let x = embed_text("how do i reset my password", d);
    let y = embed_text("open settings then choose reset password", d);
    let before = layer_loss(&a, &x, &y);

    let mut session = a.begin_session("s1");
    session
        .learn(&[Interaction {
            input: "how do i reset my password".to_string(),
            output: "open settings then choose reset password".to_string(),
            loss: Some(0.3),
        }])
        .expect("learn");
    let delta = session.close().expect("close");
    assert!(delta.layers[0].da.data.iter().any(|v| *v != 0.0));
    assert!(delta.layers[0].db.data.iter().any(|v| *v != 0.0));
    a.apply_delta(&delta).expect("apply");

    let after = layer_loss(&a, &x, &y);
    assert!(after < before, "loss should drop: {before} -> {after}");
}

#[test]
fn apply_delta_rejects_mismatched_layers_without_mutating() {
    let mut a = adapter();
    let snapshot = a.clone();
    let mut bad = a.begin_session("bad").close().expect("close");
    bad.layers[0].da.rows += 1;
    assert!(a.apply_delta(&bad).is_err());
    assert_eq!(a.layers, snapshot.layers);
}
