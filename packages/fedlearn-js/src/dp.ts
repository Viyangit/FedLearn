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

export function l2Norm(v: ArrayLike<number>): number {
  let sq = 0;
  for (let i = 0; i < v.length; i += 1) {
    sq += v[i]! * v[i]!;
  }
  return Math.sqrt(sq);
}

/** Uniform in (0, 1) with 53 random bits from the platform CSPRNG. */
function secureUniform(): number {
  const w = new Uint32Array(2);
  globalThis.crypto.getRandomValues(w);
  const hi = w[0]! >>> 5; // 27 bits
  const lo = w[1]! >>> 6; // 26 bits
  const u = (hi * 67108864 + lo + 0.5) / 9007199254740992;
  return u;
}

/** Fill `out` with i.i.d. N(0, 1) via Box-Muller. */
export function fillStandardNormal(out: Float64Array): void {
  for (let i = 0; i < out.length; i += 2) {
    const u1 = secureUniform();
    const u2 = secureUniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    const theta = 2 * Math.PI * u2;
    out[i] = r * Math.cos(theta);
    if (i + 1 < out.length) {
      out[i + 1] = r * Math.sin(theta);
    }
  }
}

export function clipL2(v: ArrayLike<number>, clipNorm: number): { clipped: Float32Array; rawNorm: number } {
  if (!(clipNorm > 0) || !Number.isFinite(clipNorm)) {
    throw new RangeError("clipNorm must be a finite value > 0");
  }
  const rawNorm = l2Norm(v);
  const scale = rawNorm > clipNorm ? clipNorm / rawNorm : 1;
  const clipped = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 1) {
    clipped[i] = v[i]! * scale;
  }
  return { clipped, rawNorm };
}

/** Clip then add Gaussian noise. `noiseMultiplier = 0` adds no noise. */
export function applyGaussianDp(delta: ArrayLike<number>, config: DpConfig): DpResult {
  if (!(config.noiseMultiplier >= 0) || !Number.isFinite(config.noiseMultiplier)) {
    throw new RangeError("noiseMultiplier must be finite and >= 0");
  }
  const { clipped, rawNorm } = clipL2(delta, config.clipNorm);
  const sigma = config.noiseMultiplier * config.clipNorm;
  if (sigma > 0) {
    const noise = new Float64Array(clipped.length);
    fillStandardNormal(noise);
    for (let i = 0; i < clipped.length; i += 1) {
      clipped[i] = clipped[i]! + sigma * noise[i]!;
    }
  }
  return { dpUpdate: clipped, rawNorm, clipped: rawNorm > config.clipNorm, sigma };
}
