/**
 * Plaintext-DP federation client (NO secure aggregation).
 *
 * Every update leaves the device as a clipped + Gaussian-noised vector sent in the clear to the
 * round server (`secure_aggregation: false`, `aggregation_mode: "plaintext_dp"`). Privacy rests
 * entirely on client-side differential privacy, accounted with cumulative Renyi DP.
 */
import { type DpConfig } from "./dp.js";
import type { LocalAdapter, SessionInteraction } from "./local_adapter.js";
export interface FederationClientOptions {
    /** Override `fetch` (defaults to `globalThis.fetch`). */
    fetchImpl?: typeof fetch;
}
export interface PreparedChatUpdate {
    /** Clipped + noised flat LoRA delta (layer-major a_0, b_0, a_1, b_1, ...). */
    dpUpdate: Float32Array;
    consumedEpsilon: number;
    remainingEpsilon: number;
    averageLoss: number;
    rawNorm: number;
    clipped: boolean;
    clipNorm: number;
    noiseMultiplier: number;
}
export interface PlaintextRoundResult {
    roundId: string;
    state: string;
    secureAggregation: boolean;
    aggregationMode: string;
    submissionCount: number;
    aggregate: Float32Array;
}
export declare class FederationHttpError extends Error {
    readonly status: number;
    readonly route: string;
    readonly body: unknown;
    constructor(status: number, route: string, body: unknown);
}
/**
 * Train the local Candle adapter on raw chat turns, then produce a DP-protected flat delta.
 * Shared by the plaintext-DP and secure-aggregation clients.
 *
 * The privacy spend is previewed first: if it would exceed `totalEpsilon` a
 * `BudgetExhaustedError` is thrown before any weights, moments or counters change.
 */
export declare function prepareChatUpdate(adapter: LocalAdapter, interactions: SessionInteraction[], dpConfig: DpConfig): Promise<PreparedChatUpdate>;
export declare class PlaintextDpFederationClient {
    /** This client never uses secure aggregation. */
    readonly secureAggregation: false;
    readonly aggregationMode: "plaintext_dp";
    private readonly fetchImpl;
    constructor(options?: FederationClientOptions);
    /**
     * Train the local Candle adapter on raw chat turns, then produce a DP-protected flat delta.
     *
     * The privacy spend is previewed first: if it would exceed `totalEpsilon` a
     * `BudgetExhaustedError` is thrown before any weights, moments or counters change.
     */
    prepareChatUpdate(adapter: LocalAdapter, interactions: SessionInteraction[], dpConfig: DpConfig): Promise<PreparedChatUpdate>;
    /** Coordinator role: open a new round (`state: Registering`). */
    startRound(roundServerUrl: string): Promise<{
        roundId: string;
        state: string;
        secureAggregation: boolean;
    }>;
    /** Coordinator role: close registration and start collecting submissions. */
    beginCollection(roundServerUrl: string): Promise<{
        roundId: string;
        state: string;
        participantCount: number;
    }>;
    register(roundServerUrl: string, deviceId: string): Promise<{
        ok: boolean;
        roundId: string;
        state: string;
        participantCount: number;
    }>;
    submitUpdate(roundServerUrl: string, deviceId: string, dpUpdate: Float32Array, clipNormHint?: number): Promise<{
        ok: boolean;
        submissionCount: number;
    }>;
    fetchResult(roundServerUrl: string): Promise<PlaintextRoundResult>;
    /** Ask the server to aggregate (coordinator role); returns the same payload as `/round/result`. */
    aggregate(roundServerUrl: string): Promise<PlaintextRoundResult>;
    /**
     * Add the server's aggregated delta to the local Candle adapter and persist the checkpoint.
     * `scale` lets callers apply a server learning rate (default 1).
     */
    applyGlobalDelta(adapter: LocalAdapter, globalAggregate: Float32Array, scale?: number): Promise<void>;
    private toResult;
    private post;
    private request;
}
