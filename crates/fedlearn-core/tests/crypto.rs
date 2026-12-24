use std::collections::{BTreeMap, BTreeSet};

use fedlearn_core::crypto::{
    secagg::{
        server_unmask_and_aggregate, validate_round2_submission_standalone, AdvertisedPeer,
        ConsistencyBundle, ConsistencyProposal, IdentityDirectory, Round0Directory,
        Round1Mailbox, SecAggClient, ThresholdPolicy,
    },
    shamir::{reconstruct_secret_32, split_secret_32, FP_MODULUS},
    sketch::{cosine_similarity, CountSketch},
};

fn build_clients_and_directory(
    round_id: &str,
    specs: &[(&str, f32)],
    max_l2_norm: f32,
    policy: ThresholdPolicy,
) -> (
    Vec<SecAggClient>,
    IdentityDirectory,
    Round0Directory,
) {
    let mut clients = Vec::with_capacity(specs.len());
    let mut pinned = IdentityDirectory::new();

    for (idx, (id, _w)) in specs.iter().enumerate() {
        let mut id_seed = [0_u8; 32];
        id_seed[0] = (idx as u8) + 10;
        let mut eph_seed = [0_u8; 32];
        eph_seed[0] = (idx as u8) + 100;
        let client = SecAggClient::new(*id, &id_seed, &eph_seed);
        pinned.insert((*id).to_string(), client.identity_public_key());
        clients.push(client);
    }

    clients.sort_by(|a, b| a.device_id.cmp(&b.device_id));
    let weight_map: BTreeMap<&str, f32> = specs.iter().copied().collect();
    let threshold = policy.compute_threshold(clients.len()).expect("threshold");

    let mut participants = Vec::with_capacity(clients.len());
    for (idx, client) in clients.iter().enumerate() {
        let ad = client.advertise_keys(round_id);
        participants.push(AdvertisedPeer {
            shamir_index: (idx as u32) + 1,
            device_id: ad.device_id,
            weight: weight_map[client.device_id.as_str()],
            id_pk_hex: ad.id_pk_hex,
            c_pk_hex: ad.c_pk_hex,
            s_pk_hex: ad.s_pk_hex,
            signature_hex: ad.signature_hex,
        });
    }

    let dir = Round0Directory {
        round_id: round_id.to_string(),
        threshold,
        max_l2_norm,
        participants,
    };

    (clients, pinned, dir)
}

#[test]
fn shamir_secret_sharing_roundtrip_and_threshold_enforced() {
    let secret = [0xAB_u8; 32];
    let rng_seed = [0x42_u8; 32];
    let shares = split_secret_32(&secret, 3, 5, &rng_seed).expect("split");
    assert_eq!(shares.len(), 5);

    // Any 3 shares reconstruct the exact 32-byte secret.
    let subset = vec![shares[0].clone(), shares[2].clone(), shares[4].clone()];
    let recovered = reconstruct_secret_32(&subset, 3).expect("reconstruct");
    assert_eq!(recovered, secret);

    // Fewer than t shares must fail.
    assert!(reconstruct_secret_32(&subset[..2], 3).is_err());
}

#[test]
fn single_masked_update_spans_full_finite_field_not_small_noise() {
    let (mut clients, pinned, dir) = build_clients_and_directory(
        "round-uniform",
        &[("dev-a", 1.0), ("dev-b", 1.0), ("dev-c", 1.0)],
        20.0,
        ThresholdPolicy::ActiveServerDefault,
    );

    let mut r1 = BTreeMap::new();
    for c in &mut clients {
        let pkg = c.create_share_package(&dir, &pinned).expect("r1");
        r1.insert(c.device_id.clone(), pkg);
    }

    let u2_members: Vec<String> = r1.keys().cloned().collect();
    let envelopes_for_a: Vec<_> = r1
        .values()
        .flat_map(|pkg| pkg.envelopes.iter())
        .filter(|e| e.recipient_id == "dev-a")
        .cloned()
        .collect();
    let mailbox_a = Round1Mailbox {
        round_id: dir.round_id.clone(),
        u2_members,
        envelopes_for_device: envelopes_for_a,
    };

    let plain = vec![1.0_f32; 64];
    let masked = clients[0]
        .create_masked_input(&mailbox_a, &plain)
        .expect("mask");

    // Verify masked coordinates span across [0, p) with mean near p/2 and large spread
    // (eliminating the old +-0.0005 readability flaw).
    let p_f64 = FP_MODULUS as f64;
    let normalized: Vec<f64> = masked
        .masked_vector
        .iter()
        .map(|&v| (v as f64) / p_f64)
        .collect();
    let mean = normalized.iter().sum::<f64>() / normalized.len() as f64;
    let variance = normalized
        .iter()
        .map(|&x| (x - mean) * (x - mean))
        .sum::<f64>()
        / normalized.len() as f64;
    assert!(
        (mean - 0.5).abs() < 0.2,
        "expected uniform mean near 0.5, got {mean}"
    );
    // Uniform(0,1) has variance 1/12 ~= 0.0833.
    assert!(
        variance > 0.03,
        "expected wide uniform variance across F_p, got {variance}"
    );
    assert!(masked.masked_vector.iter().any(|&v| v > FP_MODULUS / 2));

    // Verify peer broadcast / mailbox payloads never expose private seeds or secret keys.
    let dir_json = serde_json::to_string(&dir).expect("dir json");
    let mb_json = serde_json::to_string(&mailbox_a).expect("mb json");
    assert!(!dir_json.contains("private_seed"));
    assert!(!mb_json.contains("private_seed"));
}

#[test]
fn bonawitz_secagg_equal_weights_exact_cancellation() {
    let (mut clients, pinned, dir) = build_clients_and_directory(
        "round-equal",
        &[("a", 1.0), ("b", 1.0), ("c", 1.0)],
        20.0,
        ThresholdPolicy::ActiveServerDefault,
    );

    let mut r1_pkgs = BTreeMap::new();
    for c in &mut clients {
        r1_pkgs.insert(
            c.device_id.clone(),
            c.create_share_package(&dir, &pinned).expect("r1"),
        );
    }

    let u2_members: Vec<String> = r1_pkgs.keys().cloned().collect();
    let u2_set: BTreeSet<String> = u2_members.iter().cloned().collect();
    let updates = [
        vec![1.0_f32, 2.0, 3.0],
        vec![4.0_f32, 5.0, 6.0],
        vec![7.0_f32, 8.0, 9.0],
    ];

    let mut r2_subs = BTreeMap::new();
    for (c, upd) in clients.iter_mut().zip(updates.iter()) {
        let envs = r1_pkgs
            .values()
            .flat_map(|p| p.envelopes.iter())
            .filter(|e| e.recipient_id == c.device_id)
            .cloned()
            .collect();
        let mailbox = Round1Mailbox {
            round_id: dir.round_id.clone(),
            u2_members: u2_members.clone(),
            envelopes_for_device: envs,
        };
        let sub = c.create_masked_input(&mailbox, upd).expect("r2");
        validate_round2_submission_standalone(&dir, &u2_set, Some(3), &sub).expect("r2 valid");
        r2_subs.insert(c.device_id.clone(), sub);
    }

    let u3_members: Vec<String> = r2_subs.keys().cloned().collect();
    let proposal = ConsistencyProposal {
        round_id: dir.round_id.clone(),
        u3_members: u3_members.clone(),
    };
    let mut sigs = Vec::new();
    for c in &mut clients {
        sigs.push(c.sign_consistency_proposal(&proposal).expect("r3"));
    }

    let bundle = ConsistencyBundle {
        round_id: dir.round_id.clone(),
        u3_members,
        signatures: sigs,
    };
    let mut r4_subs = Vec::new();
    for c in &mut clients {
        r4_subs.push(c.unmask(&bundle, &pinned).expect("r4"));
    }

    let res =
        server_unmask_and_aggregate(&dir, &r1_pkgs, &r2_subs, &r4_subs).expect("aggregate");
    let expected_mean = [4.0_f32, 5.0, 6.0];
    for (got, exp) in res.aggregate.iter().zip(expected_mean.iter()) {
        assert!((got - exp).abs() < 1e-5, "got {got}, expected {exp}");
    }
}

#[test]
fn bonawitz_secagg_unequal_trust_weights_and_dropout_leave_zero_mask_noise() {
    // 4 clients with unequal weights [0.7, 0.2, 0.1, 0.5]; threshold = 3.
    // Client "d" drops out after Round 1 (in U_2 \ U_3).
    let (mut clients, pinned, dir) = build_clients_and_directory(
        "round-dropout-unequal",
        &[("a", 0.7), ("b", 0.2), ("c", 0.1), ("d", 0.5)],
        15.0,
        ThresholdPolicy::ActiveServerDefault,
    );
    assert_eq!(dir.threshold, 3);

    let mut r1_pkgs = BTreeMap::new();
    for c in &mut clients {
        r1_pkgs.insert(
            c.device_id.clone(),
            c.create_share_package(&dir, &pinned).expect("r1"),
        );
    }
    let u2_members: Vec<String> = r1_pkgs.keys().cloned().collect();
    let u2_set: BTreeSet<String> = u2_members.iter().cloned().collect();

    let survivor_updates: BTreeMap<&str, Vec<f32>> = BTreeMap::from([
        ("a", vec![2.0_f32, -1.0, 0.5]),
        ("b", vec![0.5_f32, 3.0, -0.5]),
        ("c", vec![-1.0_f32, 2.0, 4.0]),
    ]);

    let mut r2_subs = BTreeMap::new();
    for c in clients.iter_mut().take(3) {
        let envs = r1_pkgs
            .values()
            .flat_map(|p| p.envelopes.iter())
            .filter(|e| e.recipient_id == c.device_id)
            .cloned()
            .collect();
        let mailbox = Round1Mailbox {
            round_id: dir.round_id.clone(),
            u2_members: u2_members.clone(),
            envelopes_for_device: envs,
        };
        let upd = &survivor_updates[c.device_id.as_str()];
        let sub = c.create_masked_input(&mailbox, upd).expect("r2");
        validate_round2_submission_standalone(&dir, &u2_set, Some(3), &sub).expect("r2 valid");
        r2_subs.insert(c.device_id.clone(), sub);
    }
    // Client "d" never submits Round 2.

    let u3_members: Vec<String> = r2_subs.keys().cloned().collect();
    let proposal = ConsistencyProposal {
        round_id: dir.round_id.clone(),
        u3_members: u3_members.clone(),
    };
    let mut sigs = Vec::new();
    for c in clients.iter_mut().take(3) {
        sigs.push(c.sign_consistency_proposal(&proposal).expect("r3"));
    }

    let bundle = ConsistencyBundle {
        round_id: dir.round_id.clone(),
        u3_members,
        signatures: sigs,
    };
    let mut r4_subs = Vec::new();
    for c in clients.iter_mut().take(3) {
        let r4 = c.unmask(&bundle, &pinned).expect("r4");
        // Disjointness: b_share for a,b,c; s_sk_share ONLY for dropped d.
        assert!(r4.survivor_b_shares.contains_key("a"));
        assert!(!r4.survivor_b_shares.contains_key("d"));
        assert!(r4.dropout_s_sk_shares.contains_key("d"));
        assert!(!r4.dropout_s_sk_shares.contains_key("a"));
        r4_subs.push(r4);
    }

    let res =
        server_unmask_and_aggregate(&dir, &r1_pkgs, &r2_subs, &r4_subs).expect("aggregate");
    assert_eq!(res.dropped_or_excluded_devices, vec!["d".to_string()]);

    // Expected weighted mean over survivors a (0.7), b (0.2), c (0.1), sum = 1.0:
    // idx 0: 0.7*2.0 + 0.2*0.5 + 0.1*(-1.0) = 1.4
    // idx 1: 0.7*(-1.0) + 0.2*3.0 + 0.1*2.0 = 0.1
    // idx 2: 0.7*0.5 + 0.2*(-0.5) + 0.1*4.0 = 0.65
    let expected = [1.4_f32, 0.1, 0.65];
    for (got, exp) in res.aggregate.iter().zip(expected.iter()) {
        assert!((got - exp).abs() < 1e-5, "got {got}, expected {exp}");
    }
}

#[test]
fn active_server_equivocation_rejected_in_round3_and_round4() {
    let (mut clients, pinned, dir) = build_clients_and_directory(
        "round-equivocate",
        &[("a", 1.0), ("b", 1.0), ("c", 1.0), ("d", 1.0)],
        10.0,
        ThresholdPolicy::ActiveServerDefault,
    );
    assert_eq!(dir.threshold, 3);

    let mut r1_pkgs = BTreeMap::new();
    for c in &mut clients {
        r1_pkgs.insert(
            c.device_id.clone(),
            c.create_share_package(&dir, &pinned).expect("r1"),
        );
    }
    let u2_members: Vec<String> = r1_pkgs.keys().cloned().collect();
    for c in &mut clients {
        let envs = r1_pkgs
            .values()
            .flat_map(|p| p.envelopes.iter())
            .filter(|e| e.recipient_id == c.device_id)
            .cloned()
            .collect();
        let mailbox = Round1Mailbox {
            round_id: dir.round_id.clone(),
            u2_members: u2_members.clone(),
            envelopes_for_device: envs,
        };
        c.create_masked_input(&mailbox, &[1.0, 1.0]).expect("r2");
    }

    // Equivocating server sends U_3 = {a, b, c} to a,b,c and tries to also get c to sign U_3' = {b, c, d}.
    let view1 = ConsistencyProposal {
        round_id: dir.round_id.clone(),
        u3_members: vec!["a".into(), "b".into(), "c".into()],
    };
    let view2 = ConsistencyProposal {
        round_id: dir.round_id.clone(),
        u3_members: vec!["b".into(), "c".into(), "d".into()],
    };

    let sig_a = clients[0].sign_consistency_proposal(&view1).expect("a signs view1");
    let sig_b = clients[1].sign_consistency_proposal(&view1).expect("b signs view1");
    let _sig_c = clients[2].sign_consistency_proposal(&view1).expect("c signs view1");

    // Honest client c refuses to sign conflicting view2.
    assert!(clients[2].sign_consistency_proposal(&view2).is_err());

    // Server can only obtain d's signature on view2 (1 < threshold=3), so d refuses to unmask view2.
    let sig_d = clients[3].sign_consistency_proposal(&view2).expect("d signs view2");
    let under_signed_bundle = ConsistencyBundle {
        round_id: dir.round_id.clone(),
        u3_members: view2.u3_members.clone(),
        signatures: vec![sig_d],
    };
    assert!(clients[3].unmask(&under_signed_bundle, &pinned).is_err());

    // Mixing signatures from view1 into a view2 bundle is also rejected.
    let mixed_bundle = ConsistencyBundle {
        round_id: dir.round_id.clone(),
        u3_members: view2.u3_members,
        signatures: vec![sig_a, sig_b],
    };
    assert!(clients[3].unmask(&mixed_bundle, &pinned).is_err());
}

#[test]
fn non_secagg_count_sketch_utility_still_compresses() {
    let grad_a = vec![1.0_f32; 200];
    let mut grad_b = vec![1.0_f32; 200];
    grad_b[0] = -1.0;

    let sketch = CountSketch::new(200);
    let sa = sketch.compress(&grad_a);
    let sb = sketch.compress(&grad_b);
    assert_eq!(sa.len(), 2);
    assert!(cosine_similarity(&sa, &sb) < 1.0);
}
