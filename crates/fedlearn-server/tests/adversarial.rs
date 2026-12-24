use fedlearn_core::crypto::{
    norm_proof::{commit_signed_vector, encode_point, random_test_scalar_from_seed_helper},
    secagg::SecAggClient,
    shamir::{fp_add, i64_to_fp, QUANT_SCALE},
};
use fedlearn_server::{
    byzantine::{
        geometric_median_weiszfeld, single_cohort_norm_bounded_drift_cap, ProxyProbe,
        ProxyValidationGate,
    },
    secagg_round::{SecAggCoordinator, SecAggPhase, StartSecAggConfig},
    trust::TrustRegistry,
};

#[test]
fn unbounded_poisoner_minus_1000_rejected_before_u3_and_honest_survivors_return_one() {
    // 4 clients: 3 honest clients sending [1.0, 1.0, 1.0] (||x||_2 = sqrt(3) <= C_max = 2.0)
    // and 1 malicious attacker trying to inject [-1000.0, -1000.0, -1000.0].
    // Without norm proofs + dropout mask cancellation, the mean would have been -249.25 (or -332.67 for 3 clients).
    let mut coord = SecAggCoordinator::new();
    let mut trust = TrustRegistry::new();

    let round_id = coord.start_round(StartSecAggConfig {
        max_l2_norm: 2.0,
        min_cohort_size: 8,
        equal_weights: true,
        ..Default::default()
    });

    let ids = ["honest-a", "honest-b", "honest-c", "poisoner"];
    let mut clients: Vec<SecAggClient> = ids
        .iter()
        .enumerate()
        .map(|(idx, id)| {
            let mut id_seed = [0_u8; 32];
            id_seed[0] = (idx as u8) + 1;
            let mut eph_seed = [0_u8; 32];
            eph_seed[0] = (idx as u8) + 51;
            SecAggClient::new(*id, &id_seed, &eph_seed)
        })
        .collect();

    for c in &clients {
        coord
            .submit_advertisement(c.advertise_keys(&round_id), &trust)
            .expect("r0 advertise");
    }
    coord.close_advertise(&trust).expect("close r0");

    let pinned = coord.pinned_identities.clone();
    for c in &mut clients {
        let dir = coord.directory_for_device(&c.device_id).expect("dir").clone();
        let pkg = c.create_share_package(&dir, &pinned).expect("r1");
        coord.submit_share_package(pkg).expect("submit r1");
    }
    coord.close_share_keys().expect("close r1");

    // Honest clients submit [1.0, 1.0, 1.0].
    for c in clients.iter_mut().take(3) {
        let mailbox = coord.mailbox_for_device(&c.device_id).expect("mailbox");
        let sub = c
            .create_masked_input(&mailbox, &[1.0, 1.0, 1.0])
            .expect("honest r2");
        coord
            .submit_masked_input(sub, &mut trust)
            .expect("honest r2 accepted");
    }

    // Attacker A1: tries to prove [-1000.0, -1000.0, -1000.0] directly -> local prover refuses;
    // so attacker crafts a valid norm proof for [0.5, 0.5, 0.5] and tampers `masked_vector` (or `vector_commitment_hex`)
    // to inject -1000.0 into the F_p sum!
    let poison_mailbox = coord.mailbox_for_device("poisoner").expect("poison mailbox");
    assert!(clients[3]
        .create_masked_input(&poison_mailbox, &[-1000.0, -1000.0, -1000.0])
        .is_err());

    let mut forged_sub = clients[3]
        .create_masked_input(&poison_mailbox, &[0.5, 0.5, 0.5])
        .expect("decoy proof");
    let delta_poison_q = (-1000.5_f64 * 0.25 * QUANT_SCALE).round() as i64;
    for y in &mut forged_sub.masked_vector {
        *y = fp_add(*y, i64_to_fp(delta_poison_q));
    }

    // Server catches the masked-commitment mismatch in Round 2 BEFORE U_3 is formed!
    let err = coord
        .submit_masked_input(forged_sub.clone(), &mut trust)
        .expect_err("forged masked_vector must be rejected in Round 2");
    assert!(
        err.to_string().contains("poisoner"),
        "expected rejection naming poisoner, got {err}"
    );

    // Also test swapping `vector_commitment_hex` to a commitment to -1000.0 while reusing the decoy norm proof:
    let fake_r = random_test_scalar_from_seed_helper(99);
    let q_minus_1000 = vec![(-1000.0_f64 * 0.25 * QUANT_SCALE).round() as i64; 3];
    forged_sub.vector_commitment_hex = encode_point(&commit_signed_vector(&q_minus_1000, &fake_r));
    assert!(coord.submit_masked_input(forged_sub, &mut trust).is_err());

    // Close Round 2: U_3 = {honest-a, honest-b, honest-c}, excluding "poisoner".
    coord.close_collection().expect("close r2");

    for c in clients.iter_mut().take(3) {
        let prop = coord
            .consistency_proposal_for_device(&c.device_id)
            .expect("r3 proposal");
        assert!(!prop.u3_members.contains(&"poisoner".to_string()));
        let sig = c.sign_consistency_proposal(&prop).expect("sign r3");
        coord.submit_consistency_signature(sig).expect("submit r3");
    }
    coord.close_consistency().expect("close r3");

    // Round 4: Honest survivors reveal `b_seed` shares for U_3 and `s_sk` shares for excluded "poisoner",
    // cleanly cancelling all of poisoner's pairwise masks without revealing individual honest updates!
    for c in clients.iter_mut().take(3) {
        let bundle = coord
            .consistency_bundle_for_device(&c.device_id)
            .expect("r4 bundle");
        let unmask = c.unmask(&bundle, &pinned).expect("unmask");
        assert!(unmask.dropout_s_sk_shares.contains_key("poisoner"));
        assert!(!unmask.survivor_b_shares.contains_key("poisoner"));
        coord.submit_unmask_shares(unmask).expect("submit r4");
    }

    let final_res = coord.finalize_round(&mut trust).expect("finalize");
    assert!(final_res.secure_aggregation);
    assert_eq!(final_res.phase, SecAggPhase::Complete);
    assert_eq!(
        final_res.rejected_round2_devices,
        vec!["poisoner".to_string()]
    );
    assert_eq!(
        final_res.dropped_or_excluded_devices,
        vec!["poisoner".to_string()]
    );

    let agg = final_res.aggregate.expect("aggregate present");
    for &v in &agg {
        assert!(
            (v - 1.0).abs() < 1e-5,
            "expected honest aggregate 1.0 (not -332.7), got {v}"
        );
    }
}

#[test]
fn norm_bounded_directional_poisoner_bounded_in_single_cohort_and_blocked_by_proxy_gate() {
    // 1 Byzantine client submits [-1.0, 0.0] within C_max = 1.0 alongside 2 honest clients [1.0, 0.0].
    // Worst-case single-cohort drift from honest mean (1.0) is bounded by 2 * f * C_max / m = 2/3.
    let drift_cap = single_cohort_norm_bounded_drift_cap(1, 3, 1.0);
    assert!((drift_cap - (2.0 / 3.0)).abs() < 1e-6);

    // Next test proxy-loss gate blocking a norm-bounded sign-flip aggregate when majority flips sign:
    // Suppose current model = [0.0, 0.0], true target on held-out proxy set = [1.0, 0.0].
    // Two colluding norm-bounded sign-flippers send [-1.0, 0.0] and one honest sends [+1.0, 0.0] -> mean [-1/3, 0].
    let gate = ProxyValidationGate {
        current_weights: vec![0.0, 0.0],
        probes: vec![
            ProxyProbe {
                features: vec![1.0, 0.0],
                target: 1.0,
            },
            ProxyProbe {
                features: vec![2.0, 0.0],
                target: 2.0,
            },
        ],
        max_loss_regression: 0.0,
    };

    let mut coord = SecAggCoordinator::new();
    let mut trust = TrustRegistry::new();
    let round_id = coord.start_round(StartSecAggConfig {
        max_l2_norm: 1.05,
        min_cohort_size: 6,
        equal_weights: true,
        proxy_gate: Some(gate),
        ..Default::default()
    });

    let specs = [
        ("honest-1", [1.0_f32, 0.0]),
        ("byz-1", [-1.0_f32, 0.0]),
        ("byz-2", [-1.0_f32, 0.0]),
    ];
    let mut clients: Vec<(SecAggClient, [f32; 2])> = specs
        .iter()
        .enumerate()
        .map(|(i, (id, vec))| {
            let mut s1 = [0_u8; 32];
            s1[0] = (i as u8) + 21;
            let mut s2 = [0_u8; 32];
            s2[0] = (i as u8) + 71;
            (SecAggClient::new(*id, &s1, &s2), *vec)
        })
        .collect();

    for (c, _) in &clients {
        coord
            .submit_advertisement(c.advertise_keys(&round_id), &trust)
            .expect("r0");
    }
    coord.close_advertise(&trust).expect("close r0");

    let pinned = coord.pinned_identities.clone();
    for (c, _) in &mut clients {
        let dir = coord.directory_for_device(&c.device_id).expect("dir").clone();
        let pkg = c.create_share_package(&dir, &pinned).expect("r1");
        coord.submit_share_package(pkg).expect("submit r1");
    }
    coord.close_share_keys().expect("close r1");

    for (c, upd) in &mut clients {
        let mb = coord.mailbox_for_device(&c.device_id).expect("mb");
        let sub = c.create_masked_input(&mb, upd).expect("r2");
        coord.submit_masked_input(sub, &mut trust).expect("r2 ok");
    }
    coord.close_collection().expect("close r2");

    for (c, _) in &mut clients {
        let prop = coord.consistency_proposal_for_device(&c.device_id).expect("prop");
        let sig = c.sign_consistency_proposal(&prop).expect("sig");
        coord.submit_consistency_signature(sig).expect("submit r3");
    }
    coord.close_consistency().expect("close r3");

    for (c, _) in &mut clients {
        let bundle = coord.consistency_bundle_for_device(&c.device_id).expect("bundle");
        let unmask = c.unmask(&bundle, &pinned).expect("unmask");
        coord.submit_unmask_shares(unmask).expect("submit r4");
    }

    let err = coord
        .finalize_round(&mut trust)
        .expect_err("proxy loss gate must block loss-degrading sign-flip aggregate");
    assert!(err.to_string().contains("proxy validation gate"));
    assert_eq!(coord.phase, SecAggPhase::RejectedByProxyGate);
    assert!(coord.latest_result().unwrap().aggregate.is_none());
}

#[test]
fn multi_cohort_geometric_median_rejects_norm_bounded_poisoned_cohort() {
    // 4 cohorts unmasked: 3 honest cohorts near [1.0, 0.5, -0.5] and 1 corrupted cohort at [-1.0, -0.5, 0.5].
    let cohort_aggregates = vec![
        vec![1.00_f32, 0.50, -0.50],
        vec![0.98_f32, 0.52, -0.49],
        vec![1.02_f32, 0.48, -0.51],
        vec![-1.00_f32, -0.50, 0.50],
    ];
    let robust = geometric_median_weiszfeld(&cohort_aggregates, 200, 1e-6);
    assert!((robust[0] - 1.0).abs() < 0.05, "got {}", robust[0]);
    assert!((robust[1] - 0.5).abs() < 0.05, "got {}", robust[1]);
    assert!((robust[2] + 0.5).abs() < 0.05, "got {}", robust[2]);
}

#[test]
fn repeated_bad_signals_drop_trust() {
    let mut trust = TrustRegistry::new();
    for _ in 0..15 {
        trust.update("poison", -1.0);
    }
    assert!(trust.is_banned("poison"));
}
