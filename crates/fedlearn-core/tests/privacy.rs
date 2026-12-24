use fedlearn_core::privacy::budget::BudgetState;
use fedlearn_core::privacy::dp_sgd::{dp_sgd_step, dp_sgd_step_seeded};
use fedlearn_core::FedLearnError;
use fedlearn_core::privacy::he::{dequantize_from_he, quantize_for_he};
use fedlearn_core::privacy::renyi::RenyiAccountant;

#[test]
fn dp_sgd_rejects_invalid_clip_norm() {
    let gradients = vec![vec![1.0, 2.0]];
    let result = dp_sgd_step(&gradients, 0.0, 1.0);
    assert!(result.is_err());
}

#[test]
fn dp_sgd_returns_clipped_average() {
    let gradients = vec![vec![3.0, 4.0], vec![0.0, 0.0]];
    let result = dp_sgd_step(&gradients, 1.0, 1.0).expect("dp result");
    assert_eq!(result.clipped_average.len(), 2);
}

#[test]
fn renyi_accountant_increases_after_steps() {
    let mut accountant = RenyiAccountant::new_default();
    let before = accountant.compute_epsilon(1e-5);
    accountant.step(1.1, 0.01);
    accountant.step(1.1, 0.01);
    let after = accountant.compute_epsilon(1e-5);
    assert!(after > before);
}

#[test]
fn budget_sign_and_verify_detects_tampering() {
    let secret = b"device-secret";
    let mut state = BudgetState::new(8.0);
    state.consumed_epsilon = 1.2;
    state.round_count = 4;
    state.sign(secret);
    assert!(state.verify(secret).is_ok());

    state.consumed_epsilon = 9.0;
    assert!(state.verify(secret).is_err());
}

#[test]
fn he_quantize_roundtrip_is_reasonable() {
    let g = vec![0.12, -0.33, 1.0];
    let q = quantize_for_he(&g, 1024.0);
    let out = dequantize_from_he(&q);
    assert_eq!(out.len(), g.len());
    for (a, b) in out.iter().zip(g.iter()) {
        assert!((a - b).abs() < 0.01);
    }
}


#[test]
fn dp_sgd_adds_gaussian_noise_when_multiplier_positive() {
    let gradients = vec![vec![0.0_f32; 2048]; 4];
    let quiet = dp_sgd_step(&gradients, 1.0, 0.0).expect("quiet");
    assert!(quiet.clipped_average.iter().all(|v| *v == 0.0));

    let noisy = dp_sgd_step(&gradients, 1.0, 100.0).expect("noisy");
    // sigma = 100 * 1 / 4 = 25 per coordinate.
    let n = noisy.clipped_average.len() as f64;
    let mean = noisy.clipped_average.iter().map(|v| *v as f64).sum::<f64>() / n;
    let var = noisy
        .clipped_average
        .iter()
        .map(|v| (*v as f64 - mean).powi(2))
        .sum::<f64>()
        / n;
    assert!(mean.abs() < 3.0, "mean {mean}");
    assert!((var.sqrt() - 25.0).abs() < 3.0, "std {}", var.sqrt());
}

#[test]
fn dp_sgd_seeded_is_deterministic_per_secret_and_round() {
    let gradients = vec![vec![0.5_f32; 64]; 2];
    let a = dp_sgd_step_seeded(&gradients, 1.0, 2.0, b"secret", 1).unwrap();
    let b = dp_sgd_step_seeded(&gradients, 1.0, 2.0, b"secret", 1).unwrap();
    let c = dp_sgd_step_seeded(&gradients, 1.0, 2.0, b"secret", 2).unwrap();
    let d = dp_sgd_step_seeded(&gradients, 1.0, 2.0, b"other", 1).unwrap();
    assert_eq!(a.clipped_average, b.clipped_average);
    assert_ne!(a.clipped_average, c.clipped_average);
    assert_ne!(a.clipped_average, d.clipped_average);
    assert!(matches!(
        dp_sgd_step_seeded(&gradients, 1.0, 2.0, b"", 1),
        Err(FedLearnError::InvalidSeedMaterial)
    ));
}

#[test]
fn budget_try_consume_composes_renyi_moments_and_signs() {
    let secret = b"device-secret";
    let mut state = BudgetState::new_for_user("alice", 8.0);
    state.sign(secret);

    let eps1 = state.try_consume(secret, 1.0, 1.0).expect("first");
    let eps2 = state.try_consume(secret, 1.0, 1.0).expect("second");
    assert!(eps2 > eps1);
    assert_eq!(state.round_count, 2);
    assert!(state.verify(secret).is_ok());
    // Cumulative RDP is sub-additive vs. naive linear composition of per-round epsilons.
    assert!(eps2 < 2.0 * eps1);
    assert!((state.consumed_epsilon - state.current_epsilon()).abs() < 1e-12);

    // Tampering with moments breaks the HMAC.
    let mut forged = state.clone();
    forged.moments[0] = 0.0;
    assert!(forged.verify(secret).is_err());
    assert!(forged.try_consume(secret, 1.0, 1.0).is_err());
}

#[test]
fn budget_exhaustion_fails_before_mutating_state() {
    let secret = b"device-secret";
    let mut state = BudgetState::new_for_user("bob", 1.0);
    state.sign(secret);
    let before = state.clone();
    let err = state.try_consume(secret, 0.5, 1.0).unwrap_err();
    assert!(matches!(err, FedLearnError::BudgetExhausted { .. }));
    assert_eq!(state.moments, before.moments);
    assert_eq!(state.consumed_epsilon, before.consumed_epsilon);
    assert_eq!(state.round_count, before.round_count);
    assert_eq!(state.hmac, before.hmac);

    // A zero / negative noise multiplier is rejected rather than treated as free.
    assert!(state.try_consume(secret, 0.0, 1.0).is_err());
}

#[test]
fn budget_signing_bytes_layout_is_stable() {
    let mut state = BudgetState::new_for_user("u", 8.0);
    state.consumed_epsilon = 0.5;
    state.round_count = 3;
    let bytes = state.signing_bytes();
    // 4 (len) + 1 (user) + 8*4 + 8 (round) ... + 4 (n) + 7 * 12
    assert_eq!(bytes.len(), 4 + 1 + 8 + 8 + 8 + 8 + 4 + 7 * 12);
    assert_eq!(&bytes[0..4], &1u32.to_le_bytes());
    assert_eq!(bytes[4], b'u');
}
