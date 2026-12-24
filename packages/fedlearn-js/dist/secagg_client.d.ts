/**
 * Node.js Bonawitz et al. (CCS 2017) 5-round Secure Aggregation client,
 * bitwise-compatible with `crates/fedlearn-core/src/crypto/secagg.rs` and `/secagg/round/*`.
 */
import type { DpConfig } from "./dp.js";
import { type PreparedChatUpdate } from "./federation_client.js";
import type { LocalAdapter, SessionInteraction } from "./local_adapter.js";
import { type NormBoundProof, type QuotientBoundProof } from "./ristretto255.js";
export interface SecretShare32 {
    x: number;
    y: [string, string, string, string, string];
}
export interface EncryptedShareEnvelope {
    sender_id: string;
    recipient_id: string;
    ciphertext_hex: string;
}
export interface PeerSharePlaintext {
    round_id: string;
    sender_id: string;
    recipient_id: string;
    s_sk_share: SecretShare32;
    b_seed_share: SecretShare32;
}
export interface KeyAdvertisement {
    round_id: string;
    device_id: string;
    id_pk_hex: string;
    c_pk_hex: string;
    s_pk_hex: string;
    signature_hex: string;
}
export interface AdvertisedPeer {
    shamir_index: number;
    device_id: string;
    weight: number;
    id_pk_hex: string;
    c_pk_hex: string;
    s_pk_hex: string;
    signature_hex: string;
}
export interface Round0Directory {
    round_id: string;
    threshold: number;
    max_l2_norm: number;
    participants: AdvertisedPeer[];
}
export interface Round1SharePackage {
    round_id: string;
    device_id: string;
    b_seed_hash_hex: string;
    envelopes: EncryptedShareEnvelope[];
}
export interface Round1Mailbox {
    round_id: string;
    u2_members: string[];
    envelopes_for_device: EncryptedShareEnvelope[];
}
export interface PeerMaskCommitment {
    peer_id: string;
    commitment_hex: string;
}
export interface Round2MaskedInput {
    round_id: string;
    device_id: string;
    masked_vector: string[];
    r_masked_hex: string;
    sigma_hex: string;
    vector_commitment_hex: string;
    self_mask_commitment_hex: string;
    peer_mask_commitments: PeerMaskCommitment[];
    norm_proof: NormBoundProof;
    quotient_proof: QuotientBoundProof;
}
export interface ConsistencyProposal {
    round_id: string;
    u3_members: string[];
}
export interface ConsistencySignature {
    round_id: string;
    device_id: string;
    u3_members: string[];
    signature_hex: string;
}
export interface ConsistencyBundle {
    round_id: string;
    u3_members: string[];
    signatures: ConsistencySignature[];
}
export interface Round4UnmaskSubmission {
    round_id: string;
    device_id: string;
    survivor_b_shares: Record<string, SecretShare32>;
    dropout_s_sk_shares: Record<string, SecretShare32>;
}
export interface SecAggFinalResult {
    round_id: string;
    phase: string;
    secure_aggregation: boolean;
    cohort_count: number;
    aggregate: number[] | null;
    accepted_devices: string[];
    dropped_or_excluded_devices: string[];
    rejected_round2_devices: string[];
    proxy_gate_verdict?: unknown;
}
export interface ChatDpOptions {
    dimension?: number;
    learningRate?: number;
    clipNorm?: number;
    noiseMultiplier?: number;
    seed?: Uint8Array;
}
export interface ChatDpUpdateResult {
    delta: Float32Array;
    l2Norm: number;
    clipped: boolean;
    epsilonSpent: number;
}
/** Expands a 32-byte seed + domain context into `len` uniform elements of F_p (p = 2^61 - 1). */
export declare function expandFpMask(seed32: Uint8Array, domainInfo: string | Uint8Array, len: number): bigint[];
export declare function splitSecret32(secret32: Uint8Array, threshold: number, numShares: number): SecretShare32[];
/**
 * Derives a real local feature-hashed ridge/linear gradient step from chat interactions,
 * applies per-client L2 norm clipping (`clipNorm`), and optionally adds calibrated Gaussian DP noise.
 *
 * @deprecated Does not train the Candle adapter or spend privacy budget. Use
 * `SecAggFederationClient.submitChatDpUpdate(adapter, interactions, dpConfig)`. Kept for seeded,
 * fixed-dimension protocol tests.
 */
export declare function deriveChatDpUpdate(interactions: readonly SessionInteraction[], options?: ChatDpOptions): ChatDpUpdateResult;
export interface SecAggClientOptions {
    deviceId: string;
    serverUrl: string;
    identitySeed?: Uint8Array;
    ephemeralSeed?: Uint8Array;
    fetchImpl?: typeof fetch;
}
/**
 * Node.js Bonawitz SecAgg client implementing all 5 protocol rounds + Layer A Ristretto255 norm proofs.
 */
export declare class SecAggFederationClient {
    readonly secureAggregation: true;
    readonly deviceId: string;
    readonly serverUrl: string;
    private readonly fetchImpl;
    private readonly idPrivKey;
    private readonly idPubBytes;
    private masterSeed;
    private cSkBytes;
    private sSkBytes;
    private bSeed;
    private cSk;
    private sSk;
    private cPkBytes;
    private sPkBytes;
    private pinnedIdentities;
    private cachedDirectory;
    private cachedU2;
    private decryptedShares;
    private signedU3;
    private unmasked;
    constructor(opts: SecAggClientOptions);
    resetRoundEphemeralState(ephemeralSeed?: Uint8Array): void;
    get identityPublicKeyHex(): string;
    setPinnedIdentities(directory: Record<string, string> | Map<string, string>): void;
    advertiseKeys(roundId: string): KeyAdvertisement;
    createSharePackage(directory: Round0Directory): Round1SharePackage;
    createMaskedInput(mailbox: Round1Mailbox, update: Float32Array | readonly number[]): Round2MaskedInput;
    signConsistencyProposal(proposal: ConsistencyProposal): ConsistencySignature;
    unmask(bundle: ConsistencyBundle): Round4UnmaskSubmission;
    private postJson;
    private getJson;
    registerPinnedIdentity(): Promise<void>;
    syncIdentityDirectory(): Promise<Record<string, string>>;
    submitAdvertise(roundId: string): Promise<{
        secure_aggregation: boolean;
    }>;
    fetchDirectoryAndShareKeys(): Promise<Round0Directory>;
    fetchMailboxAndSubmitMaskedInput(update: Float32Array | readonly number[]): Promise<Round2MaskedInput>;
    /**
     * Train the local Candle adapter on raw chat turns via `prepareChatUpdate` (clip, Gaussian
     * noise, cumulative Renyi budget), then submit the DP delta as a Round 2 masked input.
     *
     * If the noised delta exceeds the round's `max_l2_norm` it is rescaled to fit the norm-bound
     * proof. Rescaling is post-processing of a DP output, so it does not weaken the guarantee.
     */
    submitChatDpUpdate(adapter: LocalAdapter, interactions: SessionInteraction[], dpConfig: DpConfig): Promise<{
        prepared: PreparedChatUpdate;
        submitted: Float32Array;
        masked: Round2MaskedInput;
    }>;
    fetchAndSignConsistency(): Promise<ConsistencySignature>;
    fetchBundleAndUnmask(): Promise<Round4UnmaskSubmission>;
    fetchRoundResult(): Promise<SecAggFinalResult>;
}
