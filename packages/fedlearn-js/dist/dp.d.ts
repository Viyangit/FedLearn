/**
 * Plain Gaussian-mechanism helpers for client-side DP updates.
 *
 * Clip to L2 norm `clipNorm`, then add N(0, (noiseMultiplier * clipNorm)^2) per coordinate
 * using a CSPRNG (`crypto.getRandomValues`) and Box-Muller.
 */
export interface DpConfig {
    clipNorm: number;
    noiseMultiplier: number;
}
export interface DpResult {
    dpUpdate: Float32Array;
    rawNorm: number;
    clipped: boolean;
    sigma: number;
}
export declare function l2Norm(v: ArrayLike<number>): number;
/** Fill `out` with i.i.d. N(0, 1) via Box-Muller. */
export declare function fillStandardNormal(out: Float64Array): void;
export declare function clipL2(v: ArrayLike<number>, clipNorm: number): {
    clipped: Float32Array;
    rawNorm: number;
};
/** Clip then add Gaussian noise. `noiseMultiplier = 0` adds no noise. */
export declare function applyGaussianDp(delta: ArrayLike<number>, config: DpConfig): DpResult;
