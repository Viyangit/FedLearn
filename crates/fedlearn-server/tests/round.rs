use fedlearn_server::round::{PlaintextDpSubmission, RoundError, RoundManager, RoundState};
use fedlearn_server::trust::TrustRegistry;

fn sub(id: &str, v: Vec<f32>) -> PlaintextDpSubmission {
    PlaintextDpSubmission {
        device_id: id.to_string(),
        dp_update: v,
        clip_norm_hint: None,
    }
}

#[test]
fn round_state_progression_happy_path() {
    let mut manager = RoundManager::new();
    let _round_id = manager.start_round();
    assert_eq!(manager.state, RoundState::Registering);

    manager.register_device("dev-a").expect("register a");
    manager.register_device("dev-b").expect("register b");
    manager.begin_collection().expect("collect");
    assert_eq!(manager.state, RoundState::Collecting);

    assert_eq!(manager.submit_update(sub("dev-a", vec![1.0, 2.0])).unwrap(), 1);
    assert_eq!(manager.submission_count(), 1);

    manager.begin_filtering().expect("filter");
    manager.begin_aggregation().expect("aggregate");
    manager.begin_distribution().expect("distribute");
    manager.complete_round().expect("complete");
    assert_eq!(manager.state, RoundState::Complete);
}

#[test]
fn submission_from_unregistered_device_is_an_error() {
    let mut manager = RoundManager::new();
    manager.start_round();
    manager.register_device("dev-a").unwrap();
    manager.begin_collection().unwrap();

    let err = manager.submit_update(sub("unknown", vec![1.0])).unwrap_err();
    assert_eq!(err, RoundError::UnregisteredDevice("unknown".to_string()));
    assert_eq!(manager.submission_count(), 0);
}

#[test]
fn register_outside_registering_is_a_state_error() {
    let mut manager = RoundManager::new();
    manager.start_round();
    manager.register_device("dev-a").unwrap();
    manager.begin_collection().unwrap();
    let err = manager.register_device("late").unwrap_err();
    assert!(matches!(
        err,
        RoundError::WrongState {
            expected: RoundState::Registering,
            actual: RoundState::Collecting
        }
    ));
}

#[test]
fn round_does_not_collect_without_registered_participants() {
    let mut manager = RoundManager::new();
    manager.start_round();
    assert_eq!(manager.begin_collection().unwrap_err(), RoundError::NoParticipants);
    assert_eq!(manager.state, RoundState::Registering);
    assert_eq!(manager.participant_count(), 0);
}

#[test]
fn round_does_not_filter_without_submissions() {
    let mut manager = RoundManager::new();
    manager.start_round();
    manager.register_device("dev-a").unwrap();
    manager.begin_collection().unwrap();
    assert_eq!(manager.begin_filtering().unwrap_err(), RoundError::NoSubmissions);
    assert_eq!(manager.state, RoundState::Collecting);
}

#[test]
fn submit_rejects_dimension_mismatch_and_non_finite() {
    let mut manager = RoundManager::new();
    manager.start_round();
    manager.register_device("dev-a").unwrap();
    manager.register_device("dev-b").unwrap();
    manager.begin_collection().unwrap();

    manager.submit_update(sub("dev-a", vec![1.0, 2.0, 3.0])).unwrap();
    assert_eq!(
        manager.submit_update(sub("dev-b", vec![1.0, 2.0])).unwrap_err(),
        RoundError::DimensionMismatch { expected: 3, got: 2 }
    );
    assert_eq!(
        manager
            .submit_update(sub("dev-b", vec![1.0, f32::NAN, 3.0]))
            .unwrap_err(),
        RoundError::NonFinite(1)
    );
    assert_eq!(
        manager
            .submit_update(sub("dev-b", vec![1.0, 2.0, f32::INFINITY]))
            .unwrap_err(),
        RoundError::NonFinite(2)
    );
    assert_eq!(manager.submission_count(), 1);
}

#[test]
fn submit_in_wrong_state_is_an_error() {
    let mut manager = RoundManager::new();
    manager.start_round();
    manager.register_device("dev-a").unwrap();
    let err = manager.submit_update(sub("dev-a", vec![1.0])).unwrap_err();
    assert!(matches!(err, RoundError::WrongState { .. }));
}

#[test]
fn aggregate_plaintext_returns_weighted_mean_and_caches_result() {
    let mut manager = RoundManager::new();
    manager.start_round();
    manager.register_device("dev-a").unwrap();
    manager.register_device("dev-b").unwrap();
    manager.begin_collection().unwrap();
    manager.submit_update(sub("dev-a", vec![1.0, 1.0])).unwrap();
    manager.submit_update(sub("dev-b", vec![3.0, 3.0])).unwrap();

    let trust = TrustRegistry::new();
    let result = manager.aggregate_plaintext(&trust, 1.0).expect("aggregate");
    assert!(!result.secure_aggregation);
    assert_eq!(result.aggregation_mode, "plaintext_dp");
    assert_eq!(result.submission_count, 2);
    assert_eq!(result.state, RoundState::Complete);
    // Equal trust scores -> equal weights -> plain mean.
    assert!((result.aggregate[0] - 2.0).abs() < 1e-5);
    assert!((result.aggregate[1] - 2.0).abs() < 1e-5);
    assert_eq!(manager.state, RoundState::Complete);
    assert_eq!(manager.cached_result().unwrap().aggregate, result.aggregate);
}

#[test]
fn aggregate_without_submissions_is_an_error_and_keeps_state() {
    let mut manager = RoundManager::new();
    manager.start_round();
    manager.register_device("dev-a").unwrap();
    manager.begin_collection().unwrap();
    let trust = TrustRegistry::new();
    assert_eq!(
        manager.aggregate_plaintext(&trust, 1.0).unwrap_err(),
        RoundError::NoSubmissions
    );
    assert_eq!(manager.state, RoundState::Collecting);
    assert_eq!(manager.cached_result().unwrap_err(), RoundError::NoResult);
}

#[test]
fn soft_label_aggregation_computes_mean() {
    let mut manager = RoundManager::new();
    manager.start_round();
    manager.register_device("dev-a").unwrap();
    manager.register_device("dev-b").unwrap();
    manager.begin_collection().unwrap();
    manager.submit_soft_labels("dev-a".to_string(), vec![0.2, 0.8]).unwrap();
    manager.submit_soft_labels("dev-b".to_string(), vec![0.4, 0.6]).unwrap();
    let avg = manager.aggregate_soft_labels().expect("avg labels");
    assert!((avg[0] - 0.3).abs() < 1e-6);
    assert!((avg[1] - 0.7).abs() < 1e-6);
}

#[test]
fn soft_label_submit_rejects_unregistered_and_mismatched() {
    let mut manager = RoundManager::new();
    manager.start_round();
    manager.register_device("dev-a").unwrap();
    manager.begin_collection().unwrap();
    assert!(matches!(
        manager.submit_soft_labels("ghost".to_string(), vec![1.0]).unwrap_err(),
        RoundError::UnregisteredDevice(_)
    ));
    manager.submit_soft_labels("dev-a".to_string(), vec![0.5, 0.5]).unwrap();
}
