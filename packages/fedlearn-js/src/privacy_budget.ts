import type { BudgetRecord } from "./browser/adapter_store.js";

/** Renyi orders, aligned with `crates/fedlearn-core/src/privacy/renyi.rs`. */
export const DEFAULT_RENYI_ORDERS: readonly number[] = [2, 4, 8, 16, 32, 64, 128];
export const DEFAULT_DELTA = 1e-5;
export const DEFAULT_TOTAL_EPSILON = 8.0;

export class BudgetExhaustedError extends Error {
  public readonly nextEpsilon: number;
  public readonly totalEpsilon: number;
  public readonly consumedEpsilon: number;

  public constructor(nextEpsilon: number, totalEpsilon: number, consumedEpsilon: number) {
    super(
      `Privacy budget exhausted: next cumulative epsilon ${nextEpsilon.toFixed(4)} would exceed ` +
        `total ${totalEpsilon.toFixed(4)} (consumed ${consumedEpsilon.toFixed(4)})`
    );
    this.name = "BudgetExhaustedError";
    this.nextEpsilon = nextEpsilon;
    this.totalEpsilon = totalEpsilon;
    this.consumedEpsilon = consumedEpsilon;
  }
}

export class BudgetTamperedError extends Error {
  public constructor() {
    super("Budget state tampered: HMAC verification failed");
    this.name = "BudgetTamperedError";
  }
}

export interface BudgetPreview {
  currentEpsilon: number;
  nextEpsilon: number;
  nextMoments: number[];
}

export function freshBudget(totalEpsilon: number = DEFAULT_TOTAL_EPSILON): BudgetRecord {
  return {
    totalEpsilon,
    consumedEpsilon: 0,
    roundCount: 0,
    orders: [...DEFAULT_RENYI_ORDERS],
    moments: DEFAULT_RENYI_ORDERS.map(() => 0),
    delta: DEFAULT_DELTA,
    hmac: ""
  };
}

/** Per-release RDP of the Gaussian mechanism: q^2 * alpha / (2 sigma^2), sigma = noise multiplier. */
export function renyiGaussianIncrement(
  order: number,
  noiseMultiplier: number,
  samplingRate = 1
): number {
  const q = Math.min(1, Math.max(1e-8, samplingRate));
  const sigma = Math.max(1e-8, noiseMultiplier);
  return (q * q * order) / (2 * sigma * sigma);
}

/** epsilon = min over alpha of (moment_alpha - ln(delta)) / (alpha - 1). */
export function computeRenyiEpsilon(
  orders: readonly number[],
  moments: readonly number[],
  delta: number
): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < orders.length; i += 1) {
    const eps = (moments[i]! - Math.log(delta)) / (orders[i]! - 1);
    if (eps < best) {
      best = eps;
    }
  }
  return best;
}

export function previewRenyiSpend(
  budget: BudgetRecord,
  noiseMultiplier: number,
  samplingRate = 1
): BudgetPreview {
  if (!(noiseMultiplier > 0) || !Number.isFinite(noiseMultiplier)) {
    throw new RangeError("noiseMultiplier must be a finite value > 0 to account privacy spend");
  }
  const nextMoments = budget.moments.map(
    (m, i) => m + renyiGaussianIncrement(budget.orders[i]!, noiseMultiplier, samplingRate)
  );
  return {
    currentEpsilon: computeRenyiEpsilon(budget.orders, budget.moments, budget.delta),
    nextEpsilon: computeRenyiEpsilon(budget.orders, nextMoments, budget.delta),
    nextMoments
  };
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Canonical byte layout; identical to `BudgetState::signing_bytes` in Rust. */
export function budgetSigningBytes(userId: string, budget: BudgetRecord): Uint8Array {
  const user = utf8(userId);
  const size = 4 + user.length + 8 + 8 + 8 + 8 + 4 + budget.orders.length * 12;
  const buf = new Uint8Array(size);
  const view = new DataView(buf.buffer);
  let off = 0;
  view.setUint32(off, user.length, true);
  off += 4;
  buf.set(user, off);
  off += user.length;
  view.setFloat64(off, budget.totalEpsilon, true);
  off += 8;
  view.setFloat64(off, budget.consumedEpsilon, true);
  off += 8;
  view.setBigUint64(off, BigInt(budget.roundCount), true);
  off += 8;
  view.setFloat64(off, budget.delta, true);
  off += 8;
  view.setUint32(off, budget.orders.length, true);
  off += 4;
  for (let i = 0; i < budget.orders.length; i += 1) {
    view.setUint32(off, budget.orders[i]!, true);
    off += 4;
    view.setFloat64(off, budget.moments[i]!, true);
    off += 8;
  }
  return buf;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

export async function hmacSha256(secret: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", key, data));
}

export async function signBudget(
  secret: Uint8Array,
  userId: string,
  budget: BudgetRecord
): Promise<string> {
  return toHex(await hmacSha256(secret, budgetSigningBytes(userId, budget)));
}

export async function verifyBudget(
  secret: Uint8Array,
  userId: string,
  budget: BudgetRecord
): Promise<boolean> {
  const expected = await signBudget(secret, userId, budget);
  if (expected.length !== budget.hmac.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ budget.hmac.charCodeAt(i);
  }
  return diff === 0;
}
