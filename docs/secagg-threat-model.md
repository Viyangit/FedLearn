# FedLearn Secure Aggregation & Robustness Threat Model

## 1. Scope and Reference Protocol

This document defines the security model, cryptographic assumptions, privacy guarantees, malicious-update defenses, and explicit residual risks for FedLearn's secure aggregation (`SecAgg`) pipeline implemented across `crates/fedlearn-core/src/crypto/` (`secagg.rs`, `shamir.rs`, `norm_proof.rs`), `crates/fedlearn-server/` (`secagg_round.rs`, `byzantine.rs`), and `packages/fedlearn-js/src/secagg_client.ts`.

The aggregation protocol is based on **Bonawitz et al., "Practical Secure Aggregation for Privacy-Preserving Machine Learning" (ACM CCS 2017)**, Section 4.2 (active-adversary variant with Round 3 consistency check), adapted to finite-field arithmetic over the Mersenne prime field $\mathbb{F}_p$ where $p = 2^{61} - 1$, combined with a **separate two-layer malicious-update defense** (Ristretto255 Pedersen homomorphic L2 norm bounds + cross-cohort robust aggregation and proxy-loss validation).

---

## 2. System Participants and Identity / PKI Assumptions

- **Clients ($u \in \mathcal{U}$, $|\mathcal{U}| = N$)**:
  - Each registered device $u$ possesses a long-lived or pinned **Ed25519 identity keypair** $(\mathsf{id\_pk}_u, \mathsf{id\_sk}_u)$ bound to its unique `device_id`.
  - Before Round 0 (`AdvertiseKeys`), clients share an agreed directory (or pinned trust store) of authorized $(\text{device\_id}_u, \mathsf{id\_pk}_u)$ mappings so an active server cannot silently substitute ephemeral Diffie-Hellman keys or inject unauthenticated Sybil keys into peer key directories.
  - Per round, each client generates fresh ephemeral X25519 keypairs:
    - $(c_u^{PK}, c_u^{SK})$ for authenticated peer-to-peer encryption of Shamir shares routed via the server (`ChaCha20Poly1305` keyed via `HKDF-SHA256(X25519(c_u^{SK}, c_v^{PK}))`), and
    - $(s_u^{PK}, s_u^{SK})$ for pairwise mask seed agreement (`X25519(s_u^{SK}, s_v^{PK})`).
- **Aggregation Server (`RoundCoordinator`)**:
  - Coordinates the five synchronous/semi-synchronous steps (`AdvertiseKeys`, `ShareKeys`, `MaskedInputCollection`, `ConsistencyCheck`, `Unmasking`), relays encrypted share envelopes, verifies input norm proofs, reconstructs masks for dropouts/survivors, and computes the final weighted aggregate.

---

## 3. Threshold Parameters and Adversary Capabilities

Let $N = |U_1|$ be the number of participants completing key advertisement in a SecAgg cohort, and let $t$ be the Shamir $(t, N)$ reconstruction threshold:

- **Honest-but-curious (semi-honest) server mode**:
  - Threshold: $t = \lfloor N / 2 \rfloor + 1$ (with minimum $t \ge 2$ when $N \ge 2$).
  - Tolerates up to $N - t$ client dropouts and collusion between the server and up to $t - 1$ corrupted clients, provided at least $2$ honest surviving clients remain in $U_3$.
- **Active / potentially equivocating server mode (default for $N \ge 3$)**:
  - Threshold: $t = \lfloor 2N / 3 \rfloor + 1$.
  - Tolerates up to $N - t = \lceil N / 3 \rceil - 1$ dropouts and up to $\lfloor N / 3 \rfloor - 1$ corrupted clients colluding with an actively malicious server attempting split-view equivocation.

### Adversary Threat Classes

1. **Passive (Honest-but-Curious) Aggregation Server + Colluding Subset of Clients**:
   - Follows round messages faithfully, logs all network transcripts, and pools internal state with $c < t$ corrupted clients to infer an honest client $u$'s private update $x_u$.
2. **Active Equivocating Server**:
   - Attempts to trick one subset of honest clients into believing target honest client $u \in U_3$ survived (requesting shares of self-mask seed $b_u$) while telling another subset of honest clients that $u \notin U_3$ dropped out (requesting shares of pairwise secret key $s_u^{SK}$). Reconstructing both $b_u$ and $s_u^{SK}$ would unmask $y_u$.
3. **Malicious / Byzantine Clients**:
   - Submit extreme out-of-bound updates (e.g., model-replacement / scaling poison such as $-1000.0$ when honest updates have unit scale $\approx 1.0$).
   - Submit norm-bounded directional poisoning updates (e.g., sign-flipped $-x_{\text{honest}}$ with $\|x_u\|_2 \le C_{\max}$).
   - Drop out mid-protocol or send malformed ciphertexts / inconsistent commitments to disrupt or bias the round.

---

## 4. Cryptographic Privacy Guarantees

1. **Full-Domain Finite-Field Masking (Eliminating Small-Mask Leakage)**:
   - Client updates are pre-scaled by public server-announced round weights $w_u \ge 0$ and quantized with scale $Q = 2^{20}$ into centered elements of $\mathbb{F}_p$ ($p = 2^{61} - 1$).
   - Both the self-mask $\mathsf{PRG}(b_u) \in \mathbb{F}_p^d$ and pairwise masks $\mathsf{PRG}(s_{u,v}) \in \mathbb{F}_p^d$ are sampled uniformly across $[0, p)$ via rejection-free/wide reduction of `ChaCha20` keystreams derived with `HKDF-SHA256`.
   - Any single masked vector $y_u \in \mathbb{F}_p^d$ is computationally indistinguishable from uniform random noise over $\mathbb{F}_p^d$ under the X25519 CDH/DDH, HKDF-PRF, and ChaCha20-PRG assumptions.
2. **Exact Mask Cancellation under Unequal Trust Weights and Dropouts**:
   - Because public weight $w_u$ is multiplied *before* quantization and masking ($y_u \equiv \mathsf{quant}(w_u x_u) + \mathsf{PRG}(b_u) + \sum_{u < v} \mathsf{PRG}(s_{u,v}) - \sum_{u > v} \mathsf{PRG}(s_{v,u}) \pmod p$), the server sums $y_u$ unweighted modulo $p$, removes $\mathsf{PRG}(b_v)$ for $v \in U_3$ and $\pm \mathsf{PRG}(s_{u,d})$ for $d \in U_2 \setminus U_3$, dequantizes, and divides by $\sum_{u \in U_3} w_u$. No residual mask noise remains when devices have unequal trust scores or when devices drop out after Round 1.
3. **Protection Against Active Server Equivocation (Bonawitz Round 3 Consistency Check)**:
   - In Round 3 (`ConsistencyCheck`), the server proposes survivor set $U_3 \subseteq U_2$ ($|U_3| \ge t$).
   - Each surviving client $u \in U_3$ verifies $|U_3| \ge t$ and signs $\mathsf{domain} \parallel \mathsf{round\_id} \parallel \mathsf{sorted}(U_3)$ under $\mathsf{id\_sk}_u$.
   - Before releasing any Shamir share in Round 4 (`Unmasking`), every honest client verifies at least $t$ valid Ed25519 signatures from distinct members of $U_1$ over the **identical** canonical set $U_3$, records $U_3$ permanently for that `round_id` (refusing to answer a second unmasking query), and reveals **exclusively** $b_{v \to u}$ for $v \in U_3$ and $s_{v \to u}^{SK}$ for $v \in U_2 \setminus U_3$.
   - Under $t > \lfloor 2N/3 \rfloor$ with fewer than $N/3$ corrupted clients, two distinct sets $U_3 \neq U_3'$ cannot both collect $t$ valid signatures because any two subsets of size $t$ intersect in at least $2t - N > N/3$ participants, requiring at least one honest participant to have signed two different survivor sets (which honest clients never do).

---

## 5. Why Client Sketches Are Retired as a Security Gate (Privacy vs. Validity Separation)

Earlier FedLearn scaffolds transmitted an unencrypted `CountSketch` (`DeviceSubmission.sketch`) alongside `masked_gradient` and filtered outliers by sketch cosine similarity. **This mechanism is retired from the SecAgg security path and is never claimed to be unforgeable**, for three fundamental reasons:

1. **Client-supplied sketches are trivially forgeable**: Without a cryptographic zero-knowledge proof binding the sketch to the masked payload, a malicious client can send an arbitrary poisoned update (e.g., $-1000.0$) paired with a benign sketch (e.g., $[1.0, \dots]$) and bypass consensus filtering completely.
2. **Nullspace and scale manipulation**: Linear sketches $S \in \mathbb{R}^{k \times d}$ with $k \ll d$ have a $(d - k)$-dimensional nullspace $\ker(S)$, and cosine similarity alone is invariant to positive scalar multiplication. Even when $S$ is chosen after commitment, revealing unmasked linear projections $S(x_u)$ intentionally leaks $k$ linear combinations of each client's private update to the server without preventing norm-bounded attacks unless paired with range proofs.
3. **Clean separation of concerns**: Bonawitz SecAgg is strictly an **input-privacy** protocol. **Input validity and Byzantine impact bounding** must be enforced via dedicated cryptographic norm proofs and cross-cohort statistical aggregation rather than unverified sketches. `CountSketch` in `crates/fedlearn-core/src/crypto/sketch.rs` is retained solely as an optional non-SecAgg telemetry/compression helper.

---

## 6. Separate Two-Layer Malicious-Update Defense

FedLearn bounds and filters malicious updates through two explicit mechanisms separated from the masking algebra:

### Layer A: Per-Client Cryptographic L2 Norm Enforcement (`norm_proof.rs`)

- During Round 2 (`MaskedInputCollection`), each client $u$ commits to its weighted quantized update $\tilde{x}_u = w_u x_u$ using homomorphic **Ristretto255 Pedersen commitments** ($C_u = \sum_i \tilde{q}_{u,i} G + r_u H$ and per-coordinate / squared-norm commitments) accompanied by:
  1. A verifiable **non-negative bit-decomposition range proof** establishing $\|\tilde{x}_u\|_2 \le w_u C_{\max}$ (so an attacker cannot submit $-1000.0$ when $C_{\max} = 1.0$ or $\sqrt{d}$), verified by the server **before** admitting $u$ into $U_3$.
  2. **Homomorphic aggregate binding**: Client blinding scalars $r_u$ are masked/Shamir-shared alongside $b_u$ so at Round 4 the server checks $\sum_{u \in U_3} C_u \stackrel{?}{=} \mathsf{Com}(\sum_{u \in U_3} \tilde{q}_u; \sum_{u \in U_3} r_u)$.
- **Effect**:
  - Any client sending an out-of-norm update fails Round 2 verification, is excluded from $U_3$, and has its pairwise masks cleanly cancelled via Round 4 dropout recovery ($U_2 \setminus U_3$) while its self-mask $b_u$ is never reconstructed.
  - Any client that proves a valid norm on a commitment $C_u$ inconsistent with its masked vector $y_u$ triggers a deterministic Round 4 homomorphic sum mismatch; per-client masked-commitment blame isolates and bans the mismatching sender before updating the global model.

### Layer B: Cross-Cohort Robust Aggregation & Proxy-Loss Validation Gate (`byzantine.rs`)

- **Random Cohort Bucketing + Geometric Median**:
  - When participant count $N \ge 2 \cdot m_{\min}$ (e.g., $m_{\min} = 4$), participants are randomly partitioned per round into $K = \lfloor N / m_{\min} \rfloor$ independent Bonawitz SecAgg cohorts.
  - Each cohort unmasks only its cohort-level bounded mean $\bar{x}_k$ (preserving intra-cohort SecAgg privacy), and the server aggregates $\{\bar{x}_1, \dots, \bar{x}_K\}$ via smoothed Weiszfeld **Geometric Median** (and coordinate-wise trimmed mean), suppressing cohorts skewed by norm-bounded sign-flippers (`-C_{\max}`).
- **Server-Side Held-Out Proxy Validation Gate**:
  - Before applying a round aggregate $\Delta_{\text{round}}$ to global weights or increasing `TrustRegistry` scores, the server evaluates candidate loss on its non-private held-out proxy validation set; if validation loss degrades beyond `max_loss_regression`, the round (or offending cohort) is rejected/quarantined.

---

## 7. Explicit Residual Risks and Non-Goals

1. **Single-Cohort Norm-Bounded Bias**:
   - When total active participants fit into only a single SecAgg cohort ($K = 1$) of size $m = |U_3|$ containing $f$ Byzantine clients who submit valid proofs with $\|x_b\|_2 \le C_{\max}$ in the opposite direction ($-x_{\text{honest}}$), no protocol that reveals only $\sum_{u \in U_3} x_u$ can distinguish those $f$ inputs from legitimate heterogeneous data at the per-client level.
   - Layer A strictly caps worst-case L2 perturbation of the unweighted mean at $\frac{2 f C_{\max}}{m}$ (eliminating catastrophic $-332.7$ blow-ups), and Layer B's proxy-loss validation gate blocks global model regression when $f / m$ is large enough to invert update utility.
2. **Denial-of-Service / Selective Jamming**:
   - A malicious client that submits garbage masked bytes with a valid commitment proof forces Round 4 homomorphic check failure, requiring blame isolation and exclusion retry for that round (liveness cost, no privacy breach).
3. **Out-of-Scope Threats**:
   - Compromised client OS / hardware side-channels, Sybil enrollment without external attestation/PKI, and traffic-analysis metadata outside TLS.
