import { type AdapterRecord } from "./browser/adapter_store.js";
import { type BudgetPreview } from "./privacy_budget.js";
export interface SessionInteraction {
    input: string;
    output: string;
    loss?: number;
}
/** One embedded (input, target) pair. Volatile: consumed by `apply`, never persisted. */
export interface TrainingExample {
    input: Float32Array;
    target: Float32Array;
}
export interface SessionDelta {
    sessionId: string;
    interactionCount: number;
    averageLoss: number;
    generatedAt: number;
    /** Feature-hashed embeddings of this session's turns (volatile, in memory only). */
    examples?: TrainingExample[];
}
export interface ApplyResult {
    /** Per-turn training losses reported by the Candle trainer, in order. */
    losses: number[];
    averageLoss: number;
    /** `thetaAfter - thetaBefore` over all LoRA parameters (layer-major a_0,b_0,a_1,b_1,...). */
    rawDelta: Float32Array;
}
export interface MemorySummary {
    userId: string;
    sessionsRetained: number;
    lastUpdated: number;
    rank: number;
    autoAdjustedRankLabel: string;
    consumedEpsilon: number;
    totalEpsilon: number;
    contributionEnabled: boolean;
}
export interface LocalAdapterOptions {
    /** Override the HMAC key protecting the privacy budget (defaults to a per-store key). */
    budgetSecret?: string | Uint8Array;
    dModel?: number;
    numLayers?: number;
    rank?: number;
    learningRate?: number;
    totalEpsilon?: number;
}
export interface BudgetSpendResult {
    consumedEpsilon: number;
    remainingEpsilon: number;
    roundCount: number;
}
export declare const DEFAULT_LEARNING_RATE = 2;
/** A training step produced non-finite loss or weights; nothing was persisted. */
export declare class TrainingDivergedError extends Error {
    readonly learningRate: number;
    constructor(learningRate: number);
}
export declare class LocalSession {
    private readonly sessionId;
    private readonly startTimestamp;
    private readonly onAutoCommit?;
    private readonly autoCommitThreshold;
    private readonly embedDim;
    private readonly interactions;
    private autoCommitIndex;
    constructor(sessionId: string, startTimestamp?: number, onAutoCommit?: ((delta: SessionDelta) => Promise<void>) | undefined, autoCommitThreshold?: number, embedDim?: number);
    learn(interactions: SessionInteraction[]): Promise<void>;
    close(): Promise<SessionDelta>;
    private buildDelta;
}
export declare class LocalAdapter {
    private record;
    private readonly secret;
    private readonly opts;
    private readonly trainerCtor;
    private trainer;
    private trainerCheckpoint;
    private constructor();
    static load(userId: string, opts?: LocalAdapterOptions): Promise<LocalAdapter>;
    private static createRecord;
    /** Upgrade pre-v3 records (linear epsilon, "scaffold" HMAC, no trained weights). */
    private migrateIfNeeded;
    private get embedDim();
    /** Create or rehydrate the Candle trainer so it matches the persisted checkpoint. */
    private hydrateTrainer;
    private syncRecordFromTrainer;
    private persist;
    beginSession(sessionId?: string): LocalSession;
    /**
     * Train the Candle LoRA adapter on the session's embedded turns, consolidate EWC,
     * persist trained weights + checkpoint. Returns the raw (pre-DP) weight delta.
     */
    apply(delta: SessionDelta): Promise<ApplyResult>;
    /**
     * Train on a batch of raw turns in one shot (no auto-commit) and return the apply result,
     * including the raw pre-DP weight delta. Used by federation clients.
     */
    trainOnInteractions(interactions: SessionInteraction[], sessionId?: string): Promise<ApplyResult>;
    /** Flat trained weights (layer-major a_0, b_0, ...). Requires the native trainer. */
    getFlatWeights(): Promise<Float32Array>;
    /** Add an aggregated global delta to the local trainer weights and persist the checkpoint. */
    applyFlatDelta(delta: Float32Array): Promise<void>;
    private requireTrainer;
    /** Throws `BudgetTamperedError` if the persisted budget does not match its HMAC. */
    assertBudgetIntegrity(): Promise<void>;
    /** Preview the cumulative Renyi epsilon after one more Gaussian release (no mutation). */
    previewBudgetSpend(noiseMultiplier: number, samplingRate?: number): BudgetPreview;
    /**
     * Compose one Gaussian release into the cumulative Renyi moments. Throws
     * `BudgetExhaustedError` before mutating anything if the result would exceed `totalEpsilon`.
     */
    commitBudgetSpend(noiseMultiplier: number, samplingRate?: number): Promise<BudgetSpendResult>;
    snapshot(): AdapterRecord;
    memorySummary(): MemorySummary;
}
export declare function verifyLocalDataFlow(userId?: string): Promise<{
    ok: boolean;
    memoryPersistenceVerified: boolean;
    networkEgressDetected: boolean;
    details: string[];
}>;
