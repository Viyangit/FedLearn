# Plaintext-DP federation (no secure aggregation)

`secure_aggregation: false` · `aggregation_mode: "plaintext_dp"`

This is the `/round/*` path. It is **not** secure aggregation (see `secagg-threat-model.md` for
`/secagg/round/*`). Each client sends its own clipped, Gaussian-noised update to the server in the
clear, so the server observes every individual DP update. Privacy relies only on client-side
differential privacy.

## Client pipeline

1. Raw chat text is embedded offline by a signed feature hasher (`vectorizer.ts`): word unigrams,
   bigrams and character 3/4-grams, two FNV-1a hashes (bucket + sign), unit-RMS normalised to 512
   dimensions. No network access.
2. `LocalAdapter` trains the Candle LoRA adapter (`@viyrockan/fedlearn-adapter`) on
   `learnTurn(embed(input), embed(output))`, consolidates EWC, and persists the trained layer
   weights plus an FLA checkpoint. Raw text is never stored.
3. `prepareChatUpdate(adapter, interactions, dpConfig)` (shared by `PlaintextDpFederationClient`
   and `SecAggFederationClient.submitChatDpUpdate`) computes the flat LoRA delta
   `thetaAfter - thetaBefore`, clips it to `clipNorm`, and adds `N(0, (noiseMultiplier * clipNorm)^2)`
   noise from a CSPRNG. The SecAgg client then rescales the result into the round's
   `max_l2_norm` (post-processing) before quantising and masking it.
4. Privacy spend is tracked as cumulative Renyi DP over orders `[2,4,8,16,32,64,128]` at
   `delta = 1e-5`: `epsilon = min_alpha (moment_alpha - ln delta) / (alpha - 1)`. The next epsilon is
   previewed first; if it exceeds `totalEpsilon` a `BudgetExhaustedError` is thrown before weights,
   moments or counters change. The budget record carries an HMAC-SHA256 tag.
   Purely local learning releases nothing and spends no budget.

## Server lifecycle

| Route | Success | Errors |
| --- | --- | --- |
| `POST /round/start` | `{round_id, state, secure_aggregation:false}` | - |
| `POST /round/register` | `{ok, round_id, state, participant_count}` | 409 wrong state |
| `POST /round/collect` | `{ok, round_id, state, participant_count, secure_aggregation:false}` | 409 no participants / wrong state |
| `POST /round/submit` | `{ok, submission_count, secure_aggregation:false}` | 400 unregistered, wrong length, non-finite; 409 wrong state |
| `POST /round/aggregate` | `{round_id, state, secure_aggregation:false, aggregation_mode:"plaintext_dp", submission_count, aggregate}` | 409 no submissions |
| `GET /round/result` | same as aggregate | 409 no result yet |
| `GET /round/status` | `{round_id, state, participant_count, submission_count, secure_aggregation:false, aggregation_mode}` | - |
| `POST /distillation/submit`, `POST /distillation/aggregate` | soft-label mean | 400 / 409 |

The aggregate is the `TrustRegistry`-weighted mean of the submitted DP updates (banned devices are
excluded). The server never returns 200 for an ignored update.

## Residual risks

- The server sees each client's DP update; a malicious server learns whatever the DP noise allows.
- Poisoned updates are only limited by trust weighting and the client-declared `clip_norm_hint`
  (not enforced). Use the secure-aggregation path for norm-bounded proofs and cohort filtering.
- Noise is calibrated per update with sensitivity `clipNorm`; the accountant assumes one release per
  round with sampling rate 1 and does not model client sampling amplification.

## Known limits

- **No browser training.** The Candle trainer is a native Node addon loaded with a dynamic
  `import("@viyrockan/fedlearn-adapter")`. In browsers (IndexedDB store) `LocalAdapter` still
  records sessions and budgets, but `apply()` trains nothing and returns an empty `rawDelta`, so
  `prepareChatUpdate` refuses to export. The wasm crate cannot add DP noise without a seeded RNG.
- **Tokenizers match only on ASCII.** `vectorizer.rs` splits on `char::is_alphanumeric` after
  `to_lowercase`; `vectorizer.ts` uses `/[\p{L}\p{N}]+/u` after `toLowerCase`. They agree on ASCII
  (pinned by a cross-language test vector), but can diverge on non-ASCII text, e.g. combining marks
  such as Devanagari vowel signs count as alphabetic in Rust but not in `\p{L}`. Only the TS
  vectorizer feeds the Node trainer today, so this matters only when comparing Rust and TS embeddings.
- **`clip_norm_hint` is not enforced.** `/round/submit` only checks that the client-declared hint
  is finite and positive; it neither compares the update norm against it nor clips server-side. A malicious client can submit an
  arbitrarily large (finite) update; only trust weighting limits its effect. The SecAgg path
  enforces `max_l2_norm` with Ristretto norm-bound proofs instead.
- **Privacy accounting assumptions.**
  - Gaussian mechanism with L2 sensitivity `clipNorm` per release, sigma = `noiseMultiplier * clipNorm`.
  - One release per round per user, sampling rate `q = 1` (no subsampling amplification), composed
    additively in Renyi moments over orders 2..128 and converted at `delta = 1e-5`.
  - The unit of privacy is one user's whole contribution to a round (all chat turns in that
    `prepareChatUpdate` call), not a single message.
  - Local learning, global-delta application and checkpoint persistence are not counted: they release
    nothing off-device. Anything that ships raw weights or checkpoints off-device would bypass the budget.
  - The budget HMAC detects edits to the stored record but not deletion and re-creation of the record,
    or rollback to an older validly signed copy; the key lives next to the store (`<store>.key`)
    unless `FEDLEARN_BUDGET_SECRET` or `budgetSecret` is supplied.
- **Full-size SecAgg is impractical.** Per-coordinate Ristretto commitments and norm proofs over the
  default 32768-parameter adapter take minutes per client in TS and exceed the server's default
  2 MB request body. The SecAgg end-to-end test uses a 512-parameter adapter
  (`dModel 32, numLayers 2, rank 4`).
- **Learning rate.** `DEFAULT_LEARNING_RATE = 2` was chosen from scans (stable 1.5-2.5 over hundreds
  of turns with reloads and EWC; divergence from about 5). Divergent steps throw
  `TrainingDivergedError` and are never persisted.
