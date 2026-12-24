/**
 * Pure BigInt RFC 9496 Ristretto255 + Layer A Pedersen / CDS L2-norm bound prover,
 * bitwise-compatible with `curve25519-dalek` 4.1.3 and `crates/fedlearn-core/src/crypto/norm_proof.rs`.
 */

import { createHash, randomBytes } from "node:crypto";

/** Curve25519 base field prime p = 2^255 - 19. */
export const P_FIELD = (1n << 255n) - 19n;

/** Ristretto255 / Curve25519 prime subgroup order l = 2^252 + 27742317777372353535851937790883648493. */
export const L_ORDER = (1n << 252n) + 27742317777372353535851937790883648493n;

/** Mersenne prime p_fp = 2^61 - 1 used for SecAgg masking. */
export const FP_MODULUS_BIG = (1n << 61n) - 1n;

/** Fixed-point quantization scale Q = 2^20 = 1,048,576. */
export const QUANT_SCALE = 1_048_576.0;

/** Bit-width of CDS 1-of-2 Schnorr bit-decomposition range proofs. */
export const RANGE_BITS = 96;

const LINEAR_BOUND_CHECKS = 1;
const LINEAR_SHIFT = 1n << 93n;

function modP(x: bigint): bigint {
  const r = x % P_FIELD;
  return r >= 0n ? r : r + P_FIELD;
}

function addP(a: bigint, b: bigint): bigint {
  const s = a + b;
  return s >= P_FIELD ? s - P_FIELD : s;
}

function subP(a: bigint, b: bigint): bigint {
  return a >= b ? a - b : P_FIELD - (b - a);
}

function negP(a: bigint): bigint {
  return a === 0n ? 0n : P_FIELD - a;
}

function mulP(a: bigint, b: bigint): bigint {
  return (a * b) % P_FIELD;
}

function sqrP(a: bigint): bigint {
  return (a * a) % P_FIELD;
}

function powP(base: bigint, exp: bigint): bigint {
  let b = modP(base);
  let e = exp;
  let acc = 1n;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      acc = (acc * b) % P_FIELD;
    }
    b = (b * b) % P_FIELD;
    e >>= 1n;
  }
  return acc;
}

function fromLimbs51(limbs: readonly [bigint, bigint, bigint, bigint, bigint]): bigint {
  return modP(
    limbs[0] +
      (limbs[1] << 51n) +
      (limbs[2] << 102n) +
      (limbs[3] << 153n) +
      (limbs[4] << 204n)
  );
}

// Exact constants from `curve25519-dalek` 4.1.3 `backend/serial/u64/constants.rs`.
const MINUS_ONE = P_FIELD - 1n;
const EDWARDS_D = fromLimbs51([
  929955233495203n,
  466365720129213n,
  1662059464998953n,
  2033849074728123n,
  1442794654840575n
]);
const EDWARDS_D2 = addP(EDWARDS_D, EDWARDS_D);
const ONE_MINUS_EDWARDS_D_SQUARED = fromLimbs51([
  1136626929484150n,
  1998550399581263n,
  496427632559748n,
  118527312129759n,
  45110755273534n
]);
const EDWARDS_D_MINUS_ONE_SQUARED = fromLimbs51([
  1507062230895904n,
  1572317787530805n,
  683053064812840n,
  317374165784489n,
  1572899562415810n
]);
const SQRT_AD_MINUS_ONE = fromLimbs51([
  2241493124984347n,
  425987919032274n,
  2207028919301688n,
  1220490630685848n,
  974799131293748n
]);
const INVSQRT_A_MINUS_D = fromLimbs51([
  278908739862762n,
  821645201101625n,
  8113234426968n,
  1777959178193151n,
  2118520810568447n
]);
const SQRT_M1 = fromLimbs51([
  1718705420411056n,
  234908883556509n,
  2233514472574048n,
  2117202627021982n,
  765476049583133n
]);

const EXP_P_MINUS_5_OVER_8 = (P_FIELD - 5n) / 8n;

function isNegativeFe(x: bigint): boolean {
  return (modP(x) & 1n) === 1n;
}

function feToBytes(x: bigint): Uint8Array {
  let v = modP(x);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function feFromBytesMask255(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = 31; i >= 0; i--) {
    const b = i === 31 ? bytes[i]! & 0x7f : bytes[i]!;
    acc = (acc << 8n) | BigInt(b);
  }
  return modP(acc);
}

function sqrtRatioI(uIn: bigint, vIn: bigint): { wasSquare: boolean; r: bigint } {
  const u = modP(uIn);
  const v = modP(vIn);
  const v2 = sqrP(v);
  const v3 = mulP(v2, v);
  const v7 = mulP(sqrP(v3), v);
  let r = mulP(mulP(u, v3), powP(mulP(u, v7), EXP_P_MINUS_5_OVER_8));
  const check = mulP(v, sqrP(r));

  const negU = negP(u);
  const correctSign = check === u;
  const flippedSign = check === negU;
  const flippedSignI = check === mulP(negU, SQRT_M1);

  if (flippedSign || flippedSignI) {
    r = mulP(r, SQRT_M1);
  }
  if (isNegativeFe(r)) {
    r = negP(r);
  }
  return { wasSquare: correctSign || flippedSign, r };
}

function invsqrtFe(x: bigint): { wasSquare: boolean; r: bigint } {
  return sqrtRatioI(1n, x);
}

/** Canonical Ristretto255 group element backed by extended twisted Edwards coordinates (X:Y:Z:T). */
export class RistrettoPoint {
  public constructor(
    public readonly X: bigint,
    public readonly Y: bigint,
    public readonly Z: bigint,
    public readonly T: bigint
  ) {}

  public static identity(): RistrettoPoint {
    return new RistrettoPoint(0n, 1n, 1n, 0n);
  }

  public neg(): RistrettoPoint {
    return new RistrettoPoint(negP(this.X), this.Y, this.Z, negP(this.T));
  }

  public add(other: RistrettoPoint): RistrettoPoint {
    const A = mulP(subP(this.Y, this.X), subP(other.Y, other.X));
    const B = mulP(addP(this.Y, this.X), addP(other.Y, other.X));
    const C = mulP(mulP(this.T, EDWARDS_D2), other.T);
    const D = mulP(addP(this.Z, this.Z), other.Z);
    const E = subP(B, A);
    const F = subP(D, C);
    const G = addP(D, C);
    const H = addP(B, A);
    return new RistrettoPoint(mulP(E, F), mulP(G, H), mulP(F, G), mulP(E, H));
  }

  public sub(other: RistrettoPoint): RistrettoPoint {
    return this.add(other.neg());
  }

  public double(): RistrettoPoint {
    const XX = sqrP(this.X);
    const YY = sqrP(this.Y);
    const ZZ2 = addP(sqrP(this.Z), sqrP(this.Z));
    const XPlusYSq = sqrP(addP(this.X, this.Y));
    const G = addP(YY, XX);
    const E = subP(XPlusYSq, G);
    const H = subP(YY, XX);
    const F = subP(ZZ2, G);
    // Completed (X=E, Y=G, Z=H, T=F) -> Extended (X*T, Y*Z, Z*T, X*Y)
    // Note: on -x^2 + y^2 = 1 + d x^2 y^2, let's verify standard doubling via self.add(self) or exact HWCD formula:
    // Using HWCD dedicated doubling:
    // A = X^2, B = Y^2, C = 2*Z^2, D = -A, E = (X+Y)^2 - A - B, G = D + B = B - A, F = G - C, H = D - B = -(A + B)
    // X3 = E*F, Y3 = G*H, T3 = E*H, Z3 = F*G.
    void F;
    void H;
    const g2 = subP(YY, XX);
    const f2 = subP(g2, ZZ2);
    const h2 = negP(G);
    return new RistrettoPoint(mulP(E, f2), mulP(g2, h2), mulP(f2, g2), mulP(E, h2));
  }

  public mul(scalar: bigint): RistrettoPoint {
    let s = modL(scalar);
    if (s === 0n) {
      return RistrettoPoint.identity();
    }
    // 4-bit fixed window scalar multiplication (64 doublings + <= 64 additions).
    const table: RistrettoPoint[] = new Array(16);
    table[0] = RistrettoPoint.identity();
    table[1] = this;
    for (let i = 2; i < 16; i++) {
      table[i] = table[i - 1]!.add(this);
    }

    const nibbles: number[] = [];
    while (s > 0n) {
      nibbles.push(Number(s & 0xfn));
      s >>= 4n;
    }

    let acc = RistrettoPoint.identity();
    for (let i = nibbles.length - 1; i >= 0; i--) {
      acc = acc.double().double().double().double();
      const w = nibbles[i]!;
      if (w !== 0) {
        acc = acc.add(table[w]!);
      }
    }
    return acc;
  }

  public compress(): Uint8Array {
    let X = this.X;
    let Y = this.Y;
    const Z = this.Z;
    const T = this.T;

    const u1 = mulP(addP(Z, Y), subP(Z, Y));
    const u2 = mulP(X, Y);
    const { r: invsqrt } = invsqrtFe(mulP(u1, sqrP(u2)));
    const i1 = mulP(invsqrt, u1);
    const i2 = mulP(invsqrt, u2);
    const zInv = mulP(i1, mulP(i2, T));
    let denInv = i2;

    const iX = mulP(X, SQRT_M1);
    const iY = mulP(Y, SQRT_M1);
    const enchantedDenominator = mulP(i1, INVSQRT_A_MINUS_D);

    if (isNegativeFe(mulP(T, zInv))) {
      X = iY;
      Y = iX;
      denInv = enchantedDenominator;
    }
    if (isNegativeFe(mulP(X, zInv))) {
      Y = negP(Y);
    }

    let s = mulP(denInv, subP(Z, Y));
    if (isNegativeFe(s)) {
      s = negP(s);
    }
    return feToBytes(s);
  }

  public equals(other: RistrettoPoint): boolean {
    return (
      mulP(this.X, other.Y) === mulP(this.Y, other.X) ||
      mulP(this.Y, other.Y) === mulP(this.X, other.X)
    );
  }

  public static decompress(bytes: Uint8Array): RistrettoPoint {
    if (bytes.length !== 32) {
      throw new Error("CompressedRistretto must be 32 bytes");
    }
    const s = feFromBytesMask255(bytes);
    const sBytes = feToBytes(s);
    for (let i = 0; i < 32; i++) {
      if (sBytes[i] !== bytes[i]) {
        throw new Error("Non-canonical Ristretto255 field encoding");
      }
    }
    if (isNegativeFe(s)) {
      throw new Error("Negative s in Ristretto255 decompression");
    }

    const ss = sqrP(s);
    const u1 = subP(1n, ss);
    const u2 = addP(1n, ss);
    const u2Sqr = sqrP(u2);
    const v = subP(mulP(negP(EDWARDS_D), sqrP(u1)), u2Sqr);
    const { wasSquare, r: I } = invsqrtFe(mulP(v, u2Sqr));
    const Dx = mulP(I, u2);
    const Dy = mulP(I, mulP(Dx, v));

    let x = mulP(addP(s, s), Dx);
    if (isNegativeFe(x)) {
      x = negP(x);
    }
    const y = mulP(u1, Dy);
    const t = mulP(x, y);

    if (!wasSquare || isNegativeFe(t) || y === 0n) {
      throw new Error("Invalid compressed Ristretto255 point");
    }
    return new RistrettoPoint(x, y, 1n, t);
  }

  private static elligatorRistrettoFlavor(r0: bigint): RistrettoPoint {
    let c = MINUS_ONE;
    const r = mulP(SQRT_M1, sqrP(r0));
    const Ns = mulP(addP(r, 1n), ONE_MINUS_EDWARDS_D_SQUARED);
    const D = mulP(subP(c, mulP(EDWARDS_D, r)), addP(r, EDWARDS_D));

    const { wasSquare, r: sInit } = sqrtRatioI(Ns, D);
    let s = sInit;
    let sPrime = mulP(s, r0);
    if (!isNegativeFe(sPrime)) {
      sPrime = negP(sPrime);
    }
    if (!wasSquare) {
      s = sPrime;
      c = r;
    }

    const Nt = subP(mulP(mulP(c, subP(r, 1n)), EDWARDS_D_MINUS_ONE_SQUARED), D);
    const sSq = sqrP(s);

    // CompletedPoint -> ExtendedPoint: (X*T, Y*Z, Z*T, X*Y)
    const cX = mulP(addP(s, s), D);
    const cZ = mulP(Nt, SQRT_AD_MINUS_ONE);
    const cY = subP(1n, sSq);
    const cT = addP(1n, sSq);

    return new RistrettoPoint(mulP(cX, cT), mulP(cY, cZ), mulP(cZ, cT), mulP(cX, cY));
  }

  public static fromUniformBytes(bytes64: Uint8Array): RistrettoPoint {
    if (bytes64.length !== 64) {
      throw new Error("fromUniformBytes expects 64 bytes");
    }
    const r1 = feFromBytesMask255(bytes64.subarray(0, 32));
    const r2 = feFromBytesMask255(bytes64.subarray(32, 64));
    return RistrettoPoint.elligatorRistrettoFlavor(r1).add(
      RistrettoPoint.elligatorRistrettoFlavor(r2)
    );
  }
}

// ---------------- Scalar field mod L ----------------

export function modL(x: bigint): bigint {
  const r = x % L_ORDER;
  return r >= 0n ? r : r + L_ORDER;
}

export function addL(a: bigint, b: bigint): bigint {
  return modL(a + b);
}

export function subL(a: bigint, b: bigint): bigint {
  return modL(a - b);
}

export function mulL(a: bigint, b: bigint): bigint {
  return modL(a * b);
}

export function invertScalar(a: bigint): bigint {
  const am = modL(a);
  if (am === 0n) {
    throw new Error("Cannot invert zero scalar mod L");
  }
  let base = am;
  let exp = L_ORDER - 2n;
  let acc = 1n;
  while (exp > 0n) {
    if ((exp & 1n) === 1n) {
      acc = (acc * base) % L_ORDER;
    }
    base = (base * base) % L_ORDER;
    exp >>= 1n;
  }
  return acc;
}

export function scalarFromBytesModOrderWide(bytes64: Uint8Array): bigint {
  let acc = 0n;
  for (let i = bytes64.length - 1; i >= 0; i--) {
    acc = (acc << 8n) | BigInt(bytes64[i]!);
  }
  return acc % L_ORDER;
}

export function randomScalar(): bigint {
  return scalarFromBytesModOrderWide(randomBytes(64));
}

export function scalarToBytes(s: bigint): Uint8Array {
  let v = modL(s);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function encodeScalar(s: bigint): string {
  return Buffer.from(scalarToBytes(s)).toString("hex");
}

export function decodeScalar(hexStr: string): bigint {
  const buf = Buffer.from(hexStr, "hex");
  if (buf.length !== 32) {
    throw new Error("Expected 32-byte scalar hex");
  }
  let acc = 0n;
  for (let i = 31; i >= 0; i--) {
    acc = (acc << 8n) | BigInt(buf[i]!);
  }
  if (acc >= L_ORDER) {
    throw new Error("Non-canonical Ristretto255 scalar");
  }
  return acc;
}

export function encodePoint(pt: RistrettoPoint): string {
  return Buffer.from(pt.compress()).toString("hex");
}

export function decodePoint(hexStr: string): RistrettoPoint {
  const buf = Buffer.from(hexStr, "hex");
  if (buf.length !== 32) {
    throw new Error("Expected 32-byte Ristretto255 point hex");
  }
  return RistrettoPoint.decompress(buf);
}

export function deriveDeterministicScalar(
  domain: string | Uint8Array,
  seed32: Uint8Array,
  context: string | Uint8Array
): bigint {
  const h = createHash("sha512");
  h.update(typeof domain === "string" ? Buffer.from(domain, "utf8") : domain);
  h.update(Buffer.from(":", "utf8"));
  h.update(seed32);
  h.update(Buffer.from(":", "utf8"));
  h.update(typeof context === "string" ? Buffer.from(context, "utf8") : context);
  return scalarFromBytesModOrderWide(h.digest());
}

// ---------------- Pedersen Generators ----------------

let cachedBase: RistrettoPoint | null = null;
let cachedH: RistrettoPoint | null = null;
const cachedG = new Map<number, RistrettoPoint>();

export function pedersenGeneratorBase(): RistrettoPoint {
  if (!cachedBase) {
    const digest = createHash("sha512")
      .update(Buffer.from("fedlearn-ristretto-gen-BASE-v2", "utf8"))
      .digest();
    cachedBase = RistrettoPoint.fromUniformBytes(digest);
  }
  return cachedBase;
}

export function pedersenGeneratorH(): RistrettoPoint {
  if (!cachedH) {
    const digest = createHash("sha512")
      .update(Buffer.from("fedlearn-ristretto-gen-H-v2", "utf8"))
      .digest();
    cachedH = RistrettoPoint.fromUniformBytes(digest);
  }
  return cachedH;
}

export function pedersenGeneratorG(index: number): RistrettoPoint {
  const hit = cachedG.get(index);
  if (hit) {
    return hit;
  }
  const idxBuf = Buffer.alloc(4);
  idxBuf.writeUInt32LE(index >>> 0, 0);
  const digest = createHash("sha512")
    .update(Buffer.from("fedlearn-ristretto-gen-G-v2:", "utf8"))
    .update(idxBuf)
    .digest();
  const pt = RistrettoPoint.fromUniformBytes(digest);
  cachedG.set(index, pt);
  return pt;
}

export function commitSignedVector(values: readonly bigint[], blinding: bigint): RistrettoPoint {
  let acc = pedersenGeneratorH().mul(blinding);
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (v !== 0n) {
      acc = acc.add(pedersenGeneratorG(i).mul(modL(v)));
    }
  }
  return acc;
}

export function commitFpMaskVector(maskFp: readonly bigint[], blinding: bigint): RistrettoPoint {
  let acc = pedersenGeneratorH().mul(blinding);
  for (let i = 0; i < maskFp.length; i++) {
    const m = maskFp[i]!;
    if (m !== 0n) {
      acc = acc.add(pedersenGeneratorG(i).mul(modL(m)));
    }
  }
  return acc;
}

export function maxQuantizedSqNorm(weight: number, maxL2Norm: number, dim: number): bigint {
  if (!Number.isFinite(weight) || weight < 0 || !Number.isFinite(maxL2Norm) || maxL2Norm <= 0) {
    throw new Error(`Invalid norm bound parameters: weight=${weight}, maxL2Norm=${maxL2Norm}`);
  }
  const f32Weight = Math.fround(weight);
  const f32Max = Math.fround(maxL2Norm);
  const boundUnits =
    f32Weight * f32Max * QUANT_SCALE + 0.5 * Math.sqrt(Math.max(1, dim)) + 4.0;
  const sq = boundUnits * boundUnits;
  return BigInt(Math.ceil(sq));
}

// ---------------- Wire Proof Interfaces ----------------

export interface BitOrProof {
  bit_commitment_hex: string;
  e0_hex: string;
  e1_hex: string;
  s0_hex: string;
  s1_hex: string;
}

export interface RangeProof96 {
  bits: BitOrProof[];
}

export interface CoordinateSquareProof {
  d_hex: string;
  e_hex: string;
  r_d_hex: string;
  r_e_hex: string;
  z_q_hex: string;
  z_alpha_hex: string;
  z_delta_hex: string;
}

export interface QuotientCoordProof {
  d_hex: string;
  r_d_hex: string;
  z_k_hex: string;
  z_alpha_hex: string;
}

export interface NormBoundProof {
  r_c_hex: string;
  z_r_hex: string;
  coords: CoordinateSquareProof[];
  slack_range: RangeProof96;
  linear_ranges: RangeProof96[];
}

export interface QuotientBoundProof {
  k_commitment_hex: string;
  r_k_hex: string;
  z_kappa_hex: string;
  coords: QuotientCoordProof[];
  linear_ranges: RangeProof96[];
}

function u128ToLeBytes(v: bigint): Buffer {
  const buf = Buffer.alloc(16);
  let cur = v;
  for (let i = 0; i < 16; i++) {
    buf[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return buf;
}

function bitOrChallenge(
  contextLabel: Buffer,
  bitIndex: number,
  bitComm: RistrettoPoint,
  r0: RistrettoPoint,
  r1: RistrettoPoint
): bigint {
  const idxBuf = Buffer.alloc(4);
  idxBuf.writeUInt32LE(bitIndex >>> 0, 0);
  const h = createHash("sha512");
  h.update(Buffer.from("fedlearn-cds-bitor-v2:", "utf8"));
  h.update(contextLabel);
  h.update(Buffer.from(":", "utf8"));
  h.update(idxBuf);
  h.update(bitComm.compress());
  h.update(r0.compress());
  h.update(r1.compress());
  return scalarFromBytesModOrderWide(h.digest());
}

function proveRange96(value: bigint, totalBlinding: bigint, contextLabel: Buffer): RangeProof96 {
  if (value < 0n || value >= 1n << BigInt(RANGE_BITS)) {
    throw new Error("Value exceeds [0, 2^96) range in range proof");
  }
  const pGen = pedersenGeneratorBase();
  const hGen = pedersenGeneratorH();

  const gammas: bigint[] = new Array(RANGE_BITS).fill(0n);
  let weightedSum = 0n;
  let pow2 = 1n;
  for (let j = 0; j < RANGE_BITS - 1; j++) {
    const g = randomScalar();
    gammas[j] = g;
    weightedSum = addL(weightedSum, mulL(pow2, g));
    pow2 = mulL(pow2, 2n);
  }
  gammas[RANGE_BITS - 1] = mulL(subL(totalBlinding, weightedSum), invertScalar(pow2));

  const bits: BitOrProof[] = [];
  for (let j = 0; j < RANGE_BITS; j++) {
    const b = Number((value >> BigInt(j)) & 1n);
    const gammaJ = gammas[j]!;
    const gammaH = hGen.mul(gammaJ);
    const bComm = b === 0 ? gammaH : pGen.add(gammaH);

    let e0: bigint;
    let e1: bigint;
    let s0: bigint;
    let s1: bigint;

    if (b === 0) {
      const k0 = randomScalar();
      e1 = randomScalar();
      s1 = randomScalar();
      const r0 = hGen.mul(k0);
      const r1 = hGen.mul(s1).sub(bComm.sub(pGen).mul(e1));
      const eTotal = bitOrChallenge(contextLabel, j, bComm, r0, r1);
      e0 = subL(eTotal, e1);
      s0 = addL(k0, mulL(e0, gammaJ));
    } else {
      e0 = randomScalar();
      s0 = randomScalar();
      const k1 = randomScalar();
      const r0 = hGen.mul(s0).sub(bComm.mul(e0));
      const r1 = hGen.mul(k1);
      const eTotal = bitOrChallenge(contextLabel, j, bComm, r0, r1);
      e1 = subL(eTotal, e0);
      s1 = addL(k1, mulL(e1, gammaJ));
    }

    bits.push({
      bit_commitment_hex: encodePoint(bComm),
      e0_hex: encodeScalar(e0),
      e1_hex: encodeScalar(e1),
      s0_hex: encodeScalar(s0),
      s1_hex: encodeScalar(s1)
    });
  }

  return { bits };
}

function deriveLinearWeights(seedChallenge: bigint, trial: number, dim: number): bigint[] {
  const out: bigint[] = [];
  const seedBytes = scalarToBytes(seedChallenge);
  const trialBuf = Buffer.alloc(4);
  trialBuf.writeUInt32LE(trial >>> 0, 0);
  let counter = 0;

  while (out.length < dim) {
    const ctrBuf = Buffer.alloc(4);
    ctrBuf.writeUInt32LE(counter >>> 0, 0);
    const block = createHash("sha512")
      .update(Buffer.from("fedlearn-linear-weights-v2:", "utf8"))
      .update(seedBytes)
      .update(trialBuf)
      .update(ctrBuf)
      .digest();
    for (let off = 0; off < 64 && out.length < dim; off += 4) {
      const w = BigInt(block.readUInt32LE(off)) + 1n;
      out.push(w);
    }
    counter += 1;
  }
  return out;
}

function normFiatShamirChallenge(
  roundId: string,
  deviceId: string,
  maxSqNorm: bigint,
  cU: RistrettoPoint,
  rC: RistrettoPoint,
  dPts: readonly RistrettoPoint[],
  ePts: readonly RistrettoPoint[],
  rdPts: readonly RistrettoPoint[],
  rePts: readonly RistrettoPoint[]
): bigint {
  const h = createHash("sha512");
  h.update(Buffer.from("fedlearn-normproof-fs-v2:", "utf8"));
  h.update(Buffer.from(roundId, "utf8"));
  h.update(Buffer.from(":", "utf8"));
  h.update(Buffer.from(deviceId, "utf8"));
  h.update(Buffer.from(":", "utf8"));
  h.update(u128ToLeBytes(maxSqNorm));
  h.update(cU.compress());
  h.update(rC.compress());
  for (let i = 0; i < dPts.length; i++) {
    h.update(dPts[i]!.compress());
    h.update(ePts[i]!.compress());
    h.update(rdPts[i]!.compress());
    h.update(rePts[i]!.compress());
  }
  return scalarFromBytesModOrderWide(h.digest());
}

export function proveL2NormBound(
  roundId: string,
  deviceId: string,
  quantized: readonly bigint[],
  blindingR: bigint,
  vectorCommitment: RistrettoPoint,
  maxSqNorm: bigint
): NormBoundProof {
  let sqSum = 0n;
  for (const q of quantized) {
    const absQ = q < 0n ? -q : q;
    sqSum += absQ * absQ;
  }
  if (sqSum > maxSqNorm) {
    throw new Error(
      `Client update L2 norm exceeds bound: sqSum=${sqSum.toString()} > maxSqNorm=${maxSqNorm.toString()}`
    );
  }

  const pGen = pedersenGeneratorBase();
  const hGen = pedersenGeneratorH();
  const dim = quantized.length;

  const alphas: bigint[] = [];
  const betas: bigint[] = [];
  const kQs: bigint[] = [];
  const kAlphas: bigint[] = [];
  const kDeltas: bigint[] = [];
  const dPts: RistrettoPoint[] = [];
  const ePts: RistrettoPoint[] = [];
  const rdPts: RistrettoPoint[] = [];
  const rePts: RistrettoPoint[] = [];

  const kR = randomScalar();
  let rC = hGen.mul(kR);

  for (let idx = 0; idx < dim; idx++) {
    const qS = modL(quantized[idx]!);
    const qSqS = mulL(qS, qS);
    const alpha = randomScalar();
    const beta = randomScalar();
    const dI = pGen.mul(qS).add(hGen.mul(alpha));
    const eI = pGen.mul(qSqS).add(hGen.mul(beta));

    const kQ = randomScalar();
    const kAlpha = randomScalar();
    const kDelta = randomScalar();
    const rD = pGen.mul(kQ).add(hGen.mul(kAlpha));
    const rE = dI.mul(kQ).add(hGen.mul(kDelta));
    rC = rC.add(pedersenGeneratorG(idx).mul(kQ));

    alphas.push(alpha);
    betas.push(beta);
    kQs.push(kQ);
    kAlphas.push(kAlpha);
    kDeltas.push(kDelta);
    dPts.push(dI);
    ePts.push(eI);
    rdPts.push(rD);
    rePts.push(rE);
  }

  const challenge = normFiatShamirChallenge(
    roundId,
    deviceId,
    maxSqNorm,
    vectorCommitment,
    rC,
    dPts,
    ePts,
    rdPts,
    rePts
  );

  const coords: CoordinateSquareProof[] = [];
  let betaSum = 0n;
  for (let idx = 0; idx < dim; idx++) {
    const qS = modL(quantized[idx]!);
    const zQ = addL(kQs[idx]!, mulL(challenge, qS));
    const zAlpha = addL(kAlphas[idx]!, mulL(challenge, alphas[idx]!));
    const deltaI = subL(betas[idx]!, mulL(qS, alphas[idx]!));
    const zDelta = addL(kDeltas[idx]!, mulL(challenge, deltaI));
    betaSum = addL(betaSum, betas[idx]!);

    coords.push({
      d_hex: encodePoint(dPts[idx]!),
      e_hex: encodePoint(ePts[idx]!),
      r_d_hex: encodePoint(rdPts[idx]!),
      r_e_hex: encodePoint(rePts[idx]!),
      z_q_hex: encodeScalar(zQ),
      z_alpha_hex: encodeScalar(zAlpha),
      z_delta_hex: encodeScalar(zDelta)
    });
  }

  const zR = addL(kR, mulL(challenge, blindingR));
  const slackVal = maxSqNorm - sqSum;
  const slackBlinding = subL(0n, betaSum);
  const slackRange = proveRange96(
    slackVal,
    slackBlinding,
    Buffer.from(`slack:${roundId}:${deviceId}`, "utf8")
  );

  const linearRanges: RangeProof96[] = [];
  for (let trial = 0; trial < LINEAR_BOUND_CHECKS; trial++) {
    const weights = deriveLinearWeights(challenge, trial, dim);
    let linVal = LINEAR_SHIFT;
    let linBlind = 0n;
    for (let idx = 0; idx < dim; idx++) {
      linVal += weights[idx]! * quantized[idx]!;
      linBlind = addL(linBlind, mulL(weights[idx]!, alphas[idx]!));
    }
    linearRanges.push(
      proveRange96(linVal, linBlind, Buffer.from(`lin:${roundId}:${deviceId}:${trial}`, "utf8"))
    );
  }

  return {
    r_c_hex: encodePoint(rC),
    z_r_hex: encodeScalar(zR),
    coords,
    slack_range: slackRange,
    linear_ranges: linearRanges
  };
}

function quotientFiatShamirChallenge(
  roundId: string,
  deviceId: string,
  kComm: RistrettoPoint,
  rK: RistrettoPoint,
  dPts: readonly RistrettoPoint[],
  rdPts: readonly RistrettoPoint[]
): bigint {
  const h = createHash("sha512");
  h.update(Buffer.from("fedlearn-quotproof-fs-v2:", "utf8"));
  h.update(Buffer.from(roundId, "utf8"));
  h.update(Buffer.from(":", "utf8"));
  h.update(Buffer.from(deviceId, "utf8"));
  h.update(kComm.compress());
  h.update(rK.compress());
  for (let i = 0; i < dPts.length; i++) {
    h.update(dPts[i]!.compress());
    h.update(rdPts[i]!.compress());
  }
  return scalarFromBytesModOrderWide(h.digest());
}

export function proveQuotientBound(
  roundId: string,
  deviceId: string,
  quotients: readonly bigint[],
  blindingKappa: bigint
): QuotientBoundProof {
  const pGen = pedersenGeneratorBase();
  const hGen = pedersenGeneratorH();
  const dim = quotients.length;

  const kComm = commitSignedVector(quotients, blindingKappa);
  const kKappa = randomScalar();
  let rK = hGen.mul(kKappa);

  const alphas: bigint[] = [];
  const kKs: bigint[] = [];
  const kAlphas: bigint[] = [];
  const dPts: RistrettoPoint[] = [];
  const rdPts: RistrettoPoint[] = [];

  for (let idx = 0; idx < dim; idx++) {
    const kS = modL(quotients[idx]!);
    const alpha = randomScalar();
    const dI = pGen.mul(kS).add(hGen.mul(alpha));
    const nK = randomScalar();
    const nA = randomScalar();
    const rD = pGen.mul(nK).add(hGen.mul(nA));
    rK = rK.add(pedersenGeneratorG(idx).mul(nK));

    alphas.push(alpha);
    kKs.push(nK);
    kAlphas.push(nA);
    dPts.push(dI);
    rdPts.push(rD);
  }

  const challenge = quotientFiatShamirChallenge(roundId, deviceId, kComm, rK, dPts, rdPts);
  const coords: QuotientCoordProof[] = [];
  for (let idx = 0; idx < dim; idx++) {
    const kS = modL(quotients[idx]!);
    coords.push({
      d_hex: encodePoint(dPts[idx]!),
      r_d_hex: encodePoint(rdPts[idx]!),
      z_k_hex: encodeScalar(addL(kKs[idx]!, mulL(challenge, kS))),
      z_alpha_hex: encodeScalar(addL(kAlphas[idx]!, mulL(challenge, alphas[idx]!)))
    });
  }
  const zKappa = addL(kKappa, mulL(challenge, blindingKappa));

  const linearRanges: RangeProof96[] = [];
  for (let trial = 0; trial < LINEAR_BOUND_CHECKS; trial++) {
    const weights = deriveLinearWeights(challenge, 100 + trial, dim);
    let linVal = LINEAR_SHIFT;
    let linBlind = 0n;
    for (let idx = 0; idx < dim; idx++) {
      linVal += weights[idx]! * quotients[idx]!;
      linBlind = addL(linBlind, mulL(weights[idx]!, alphas[idx]!));
    }
    linearRanges.push(
      proveRange96(linVal, linBlind, Buffer.from(`quotlin:${roundId}:${deviceId}:${trial}`, "utf8"))
    );
  }

  return {
    k_commitment_hex: encodePoint(kComm),
    r_k_hex: encodePoint(rK),
    z_kappa_hex: encodeScalar(zKappa),
    coords,
    linear_ranges: linearRanges
  };
}
