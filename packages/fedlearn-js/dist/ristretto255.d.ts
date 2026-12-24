/**
 * Pure BigInt RFC 9496 Ristretto255 + Layer A Pedersen / CDS L2-norm bound prover,
 * bitwise-compatible with `curve25519-dalek` 4.1.3 and `crates/fedlearn-core/src/crypto/norm_proof.rs`.
 */
/** Curve25519 base field prime p = 2^255 - 19. */
export declare const P_FIELD: bigint;
/** Ristretto255 / Curve25519 prime subgroup order l = 2^252 + 27742317777372353535851937790883648493. */
export declare const L_ORDER: bigint;
/** Mersenne prime p_fp = 2^61 - 1 used for SecAgg masking. */
export declare const FP_MODULUS_BIG: bigint;
/** Fixed-point quantization scale Q = 2^20 = 1,048,576. */
export declare const QUANT_SCALE = 1048576;
/** Bit-width of CDS 1-of-2 Schnorr bit-decomposition range proofs. */
export declare const RANGE_BITS = 96;
/** Canonical Ristretto255 group element backed by extended twisted Edwards coordinates (X:Y:Z:T). */
export declare class RistrettoPoint {
    readonly X: bigint;
    readonly Y: bigint;
    readonly Z: bigint;
    readonly T: bigint;
    constructor(X: bigint, Y: bigint, Z: bigint, T: bigint);
    static identity(): RistrettoPoint;
    neg(): RistrettoPoint;
    add(other: RistrettoPoint): RistrettoPoint;
    sub(other: RistrettoPoint): RistrettoPoint;
    double(): RistrettoPoint;
    mul(scalar: bigint): RistrettoPoint;
    compress(): Uint8Array;
    equals(other: RistrettoPoint): boolean;
    static decompress(bytes: Uint8Array): RistrettoPoint;
    private static elligatorRistrettoFlavor;
    static fromUniformBytes(bytes64: Uint8Array): RistrettoPoint;
}
export declare function modL(x: bigint): bigint;
export declare function addL(a: bigint, b: bigint): bigint;
export declare function subL(a: bigint, b: bigint): bigint;
export declare function mulL(a: bigint, b: bigint): bigint;
export declare function invertScalar(a: bigint): bigint;
export declare function scalarFromBytesModOrderWide(bytes64: Uint8Array): bigint;
export declare function randomScalar(): bigint;
export declare function scalarToBytes(s: bigint): Uint8Array;
export declare function encodeScalar(s: bigint): string;
export declare function decodeScalar(hexStr: string): bigint;
export declare function encodePoint(pt: RistrettoPoint): string;
export declare function decodePoint(hexStr: string): RistrettoPoint;
export declare function deriveDeterministicScalar(domain: string | Uint8Array, seed32: Uint8Array, context: string | Uint8Array): bigint;
export declare function pedersenGeneratorBase(): RistrettoPoint;
export declare function pedersenGeneratorH(): RistrettoPoint;
export declare function pedersenGeneratorG(index: number): RistrettoPoint;
export declare function commitSignedVector(values: readonly bigint[], blinding: bigint): RistrettoPoint;
export declare function commitFpMaskVector(maskFp: readonly bigint[], blinding: bigint): RistrettoPoint;
export declare function maxQuantizedSqNorm(weight: number, maxL2Norm: number, dim: number): bigint;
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
export declare function proveL2NormBound(roundId: string, deviceId: string, quantized: readonly bigint[], blindingR: bigint, vectorCommitment: RistrettoPoint, maxSqNorm: bigint): NormBoundProof;
export declare function proveQuotientBound(roundId: string, deviceId: string, quotients: readonly bigint[], blindingKappa: bigint): QuotientBoundProof;
