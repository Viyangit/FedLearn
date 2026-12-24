import type { BudgetRecord } from "./browser/adapter_store.js";
/** Renyi orders, aligned with `crates/fedlearn-core/src/privacy/renyi.rs`. */
export declare const DEFAULT_RENYI_ORDERS: readonly number[];
export declare const DEFAULT_DELTA = 0.00001;
export declare const DEFAULT_TOTAL_EPSILON = 8;
export declare class BudgetExhaustedError extends Error {
    readonly nextEpsilon: number;
    readonly totalEpsilon: number;
    readonly consumedEpsilon: number;
    constructor(nextEpsilon: number, totalEpsilon: number, consumedEpsilon: number);
}
export declare class BudgetTamperedError extends Error {
    constructor();
}
export interface BudgetPreview {
    currentEpsilon: number;
    nextEpsilon: number;
    nextMoments: number[];
}
export declare function freshBudget(totalEpsilon?: number): BudgetRecord;
/** Per-release RDP of the Gaussian mechanism: q^2 * alpha / (2 sigma^2), sigma = noise multiplier. */
export declare function renyiGaussianIncrement(order: number, noiseMultiplier: number, samplingRate?: number): number;
/** epsilon = min over alpha of (moment_alpha - ln(delta)) / (alpha - 1). */
export declare function computeRenyiEpsilon(orders: readonly number[], moments: readonly number[], delta: number): number;
export declare function previewRenyiSpend(budget: BudgetRecord, noiseMultiplier: number, samplingRate?: number): BudgetPreview;
/** Canonical byte layout; identical to `BudgetState::signing_bytes` in Rust. */
export declare function budgetSigningBytes(userId: string, budget: BudgetRecord): Uint8Array;
export declare function hmacSha256(secret: Uint8Array, data: Uint8Array): Promise<Uint8Array>;
export declare function signBudget(secret: Uint8Array, userId: string, budget: BudgetRecord): Promise<string>;
export declare function verifyBudget(secret: Uint8Array, userId: string, budget: BudgetRecord): Promise<boolean>;
