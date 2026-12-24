use fedlearn_server::{
    byzantine::{
        coordinate_trimmed_mean, geometric_median_weiszfeld, partition_into_cohorts, ProxyProbe,
        ProxyValidationGate,
    },
    trust::TrustRegistry,
};

#[test]
fn trust_registry_updates_and_ban_threshold() {
    let mut reg = TrustRegistry::new();
    let id = "poisoner";

    for _ in 0..20 {
        reg.update(id, -1.0);
    }
    assert!(reg.is_banned(id));
}

#[test]
fn trust_weights_sum_to_one() {
    let mut reg = TrustRegistry::new();
    reg.update("a", 1.0);
    reg.update("b", 0.0);
    reg.update("c", -1.0);

    let ids = vec!["a".to_string(), "b".to_string(), "c".to_string()];
    let weights = reg.normalized_weights(&ids, 0.1);
    let sum = weights.values().sum::<f32>();
    assert!((sum - 1.0).abs() < 1e-4);
}

#[test]
fn cohort_bucketing_and_robust_aggregators_resist_poisoned_cohort() {
    let devices: Vec<String> = (0..9).map(|i| format!("dev-{i}")).collect();
    let cohorts = partition_into_cohorts(&devices, 3, &[7_u8; 32]);
    assert_eq!(cohorts.len(), 3);
    for c in &cohorts {
        assert_eq!(c.len(), 3);
    }

    let cohort_means = vec![
        vec![1.0_f32, 1.0, 1.0],
        vec![1.01_f32, 0.99, 1.0],
        vec![0.99_f32, 1.01, 1.0],
        vec![1.0_f32, 1.0, 1.02],
        vec![-1.0_f32, -1.0, -1.0], // norm-bounded sign-flip cohort
    ];

    let gm = geometric_median_weiszfeld(&cohort_means, 150, 1e-6);
    let tm = coordinate_trimmed_mean(&cohort_means, 0.25);
    for idx in 0..3 {
        assert!((gm[idx] - 1.0).abs() < 0.03, "gm[{idx}] = {}", gm[idx]);
        assert!((tm[idx] - 1.0).abs() < 0.03, "tm[{idx}] = {}", tm[idx]);
    }

    let gate = ProxyValidationGate {
        current_weights: vec![0.0, 0.0, 0.0],
        probes: vec![ProxyProbe {
            features: vec![1.0, 1.0, 1.0],
            target: 3.0,
        }],
        max_loss_regression: 0.0,
    };
    assert!(gate.evaluate_delta(&gm).accepted);
    assert!(!gate.evaluate_delta(&[-1.0, -1.0, -1.0]).accepted);
}
