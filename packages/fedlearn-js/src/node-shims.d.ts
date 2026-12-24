// Minimal Node runtime type declarations for `node:crypto` and `Buffer`
// so `tsc -p tsconfig.json` builds strictly with zero external `@types/*` dependencies.

declare interface Buffer extends Uint8Array {
  toString(encoding?: "utf8" | "utf-8" | "hex" | "base64"): string;
  writeUInt32LE(value: number, offset?: number): number;
  readUInt32LE(offset?: number): number;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
  subarray(begin?: number, end?: number): Buffer;
}

declare var Buffer: {
  from(data: Uint8Array | ArrayBuffer | readonly number[]): Buffer;
  from(str: string, encoding?: "utf8" | "utf-8" | "hex" | "base64"): Buffer;
  alloc(size: number, fill?: number): Buffer;
  concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
};

declare module "node:crypto" {
  export interface KeyObject {
    export(options: { format: "der"; type: "spki" | "pkcs8" }): Buffer;
  }

  export interface Hash {
    update(data: string | Uint8Array, inputEncoding?: "utf8" | "utf-8" | "hex"): this;
    digest(): Buffer;
    digest(encoding: "hex" | "base64"): string;
  }

  export interface Cipher {
    update(data: Uint8Array): Buffer;
    final(): Buffer;
  }

  export interface CipherGCM extends Cipher {
    setAAD(buffer: Uint8Array, options?: { plaintextLength: number }): this;
    getAuthTag(): Buffer;
  }

  export interface DecipherGCM extends Cipher {
    setAAD(buffer: Uint8Array, options?: { plaintextLength: number }): this;
    setAuthTag(buffer: Uint8Array): this;
  }

  export function createHash(algorithm: "sha256" | "sha512"): Hash;
  export function randomBytes(size: number): Buffer;
  export function hkdfSync(
    digest: "sha256" | "sha512",
    ikm: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    keylen: number
  ): ArrayBuffer;

  export function createPrivateKey(key: {
    key: Buffer;
    format: "der";
    type: "pkcs8";
  }): KeyObject;
  export function createPublicKey(
    key: KeyObject | { key: Buffer; format: "der"; type: "spki" }
  ): KeyObject;
  export function diffieHellman(options: {
    privateKey: KeyObject;
    publicKey: KeyObject;
  }): Buffer;
  export function sign(
    algorithm: null | undefined,
    data: Uint8Array,
    key: KeyObject
  ): Buffer;
  export function verify(
    algorithm: null | undefined,
    data: Uint8Array,
    key: KeyObject,
    signature: Uint8Array
  ): boolean;

  export function createCipheriv(
    algorithm: "chacha20-poly1305",
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: number }
  ): CipherGCM;
  export function createCipheriv(
    algorithm: "chacha20",
    key: Uint8Array,
    iv: Uint8Array
  ): Cipher;
  export function createDecipheriv(
    algorithm: "chacha20-poly1305",
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: number }
  ): DecipherGCM;
}
