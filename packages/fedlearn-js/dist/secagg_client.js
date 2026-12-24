/**
 * Node.js Bonawitz et al. (CCS 2017) 5-round Secure Aggregation client,
 * bitwise-compatible with `crates/fedlearn-core/src/crypto/secagg.rs` and `/secagg/round/*`.
 */
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes, sign as edSign, verify as edVerify } from "node:crypto";
import { prepareChatUpdate } from "./federation_client.js";
import { FP_MODULUS_BIG, QUANT_SCALE, addL, commitFpMaskVector, commitSignedVector, deriveDeterministicScalar, encodePoint, encodeScalar, maxQuantizedSqNorm, modL, mulL, proveL2NormBound, proveQuotientBound, subL } from "./ristretto255.js";
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const MAX_QUANT_ABS = 1n << 50n;
function clampX25519Scalar(raw32) {
    const out = Buffer.from(raw32);
    out[0] = out[0] & 248;
    out[31] = (out[31] & 127) | 64;
    return out;
}
function ed25519PrivFromSeed(seed32) {
    return createPrivateKey({
        key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed32)]),
        format: "der",
        type: "pkcs8"
    });
}
function ed25519PubFromPrivate(priv) {
    const spki = createPublicKey(priv).export({ format: "der", type: "spki" });
    return Buffer.from(spki.subarray(spki.length - 32));
}
function ed25519PubFromBytes(pub32) {
    return createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pub32)]),
        format: "der",
        type: "spki"
    });
}
function x25519PrivFromRaw(raw32) {
    return createPrivateKey({
        key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(raw32)]),
        format: "der",
        type: "pkcs8"
    });
}
function x25519PubFromPrivate(priv) {
    const spki = createPublicKey(priv).export({ format: "der", type: "spki" });
    return Buffer.from(spki.subarray(spki.length - 32));
}
function x25519PubFromBytes(pub32) {
    return createPublicKey({
        key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(pub32)]),
        format: "der",
        type: "spki"
    });
}
function expandSubseed(masterSeed32, label) {
    return Buffer.from(hkdfSync("sha256", Buffer.from(masterSeed32), Buffer.from("fedlearn-secagg-client-v2", "utf8"), Buffer.from(label, "utf8"), 32));
}
/** Expands a 32-byte seed + domain context into `len` uniform elements of F_p (p = 2^61 - 1). */
export function expandFpMask(seed32, domainInfo, len) {
    if (len === 0) {
        return [];
    }
    const infoBuf = typeof domainInfo === "string" ? Buffer.from(domainInfo, "utf8") : Buffer.from(domainInfo);
    const salt = Buffer.from("fedlearn-secagg-fp-v2", "utf8");
    const key = Buffer.from(hkdfSync("sha256", Buffer.from(seed32), salt, Buffer.concat([Buffer.from("key:"), infoBuf]), 32));
    const nonce12 = Buffer.from(hkdfSync("sha256", Buffer.from(seed32), salt, Buffer.concat([Buffer.from("nonce:"), infoBuf]), 12));
    // OpenSSL ChaCha20 16-byte IV = [counter_le_u32 = 0, nonce12].
    const iv16 = Buffer.alloc(16, 0);
    nonce12.copy(iv16, 4);
    const cipher = createCipheriv("chacha20", key, iv16);
    const stream = Buffer.concat([cipher.update(Buffer.alloc(len * 16, 0)), cipher.final()]);
    const out = new Array(len);
    for (let idx = 0; idx < len; idx++) {
        let val = 0n;
        const base = idx * 16;
        for (let b = 15; b >= 0; b--) {
            val = (val << 8n) | BigInt(stream[base + b]);
        }
        out[idx] = val % FP_MODULUS_BIG;
    }
    return out;
}
function fpAdd(a, b) {
    return ((a % FP_MODULUS_BIG) + (b % FP_MODULUS_BIG)) % FP_MODULUS_BIG;
}
function fpMul(a, b) {
    return ((a % FP_MODULUS_BIG) * (b % FP_MODULUS_BIG)) % FP_MODULUS_BIG;
}
function packBytes32ToFp5(secret32) {
    if (secret32.length !== 32) {
        throw new Error("Expected 32-byte secret for Shamir packing");
    }
    const chunks = [0n, 0n, 0n, 0n, 0n];
    for (let c = 0; c < 4; c++) {
        let acc = 0n;
        for (let b = 6; b >= 0; b--) {
            acc = (acc << 8n) | BigInt(secret32[c * 7 + b]);
        }
        chunks[c] = acc;
    }
    let tail = 0n;
    for (let b = 3; b >= 0; b--) {
        tail = (tail << 8n) | BigInt(secret32[28 + b]);
    }
    chunks[4] = tail;
    return chunks;
}
function sampleRandomFp() {
    const buf = randomBytes(16);
    let val = 0n;
    for (let i = 15; i >= 0; i--) {
        val = (val << 8n) | BigInt(buf[i]);
    }
    return val % FP_MODULUS_BIG;
}
export function splitSecret32(secret32, threshold, numShares) {
    if (threshold <= 0 || numShares <= 0 || threshold > numShares) {
        throw new Error(`Invalid Shamir parameters: threshold=${threshold}, numShares=${numShares}`);
    }
    const base = packBytes32ToFp5(secret32);
    const coeffs = Array.from({ length: 5 }, (_, idx) => {
        const poly = new Array(threshold);
        poly[0] = base[idx];
        for (let deg = 1; deg < threshold; deg++) {
            poly[deg] = sampleRandomFp();
        }
        return poly;
    });
    const shares = [];
    for (let i = 1; i <= numShares; i++) {
        const xBig = BigInt(i);
        const yStr = ["0", "0", "0", "0", "0"];
        for (let chunkIdx = 0; chunkIdx < 5; chunkIdx++) {
            let acc = 0n;
            const poly = coeffs[chunkIdx];
            for (let d = poly.length - 1; d >= 0; d--) {
                acc = fpAdd(fpMul(acc, xBig), poly[d]);
            }
            yStr[chunkIdx] = acc.toString(10);
        }
        shares.push({ x: i, y: yStr });
    }
    return shares;
}
function deriveEnvelopeKeyNonce(sharedSecret32, aad) {
    const salt = Buffer.from("fedlearn-secagg-aead-v2", "utf8");
    const key = Buffer.from(hkdfSync("sha256", sharedSecret32, salt, Buffer.concat([Buffer.from("key:"), aad]), 32));
    const nonce = Buffer.from(hkdfSync("sha256", sharedSecret32, salt, Buffer.concat([Buffer.from("nonce:"), aad]), 12));
    return { key, nonce };
}
function encryptShareEnvelope(senderCSk, recipientCPkBytes, plaintext) {
    const shared = diffieHellman({
        privateKey: senderCSk,
        publicKey: x25519PubFromBytes(recipientCPkBytes)
    });
    const aad = Buffer.from(`fedlearn-secagg-share:${plaintext.round_id}:${plaintext.sender_id}:${plaintext.recipient_id}`, "utf8");
    const { key, nonce } = deriveEnvelopeKeyNonce(shared, aad);
    const body = Buffer.from(JSON.stringify(plaintext), "utf8");
    const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    cipher.setAAD(aad, { plaintextLength: body.length });
    const enc = Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]);
    return {
        sender_id: plaintext.sender_id,
        recipient_id: plaintext.recipient_id,
        ciphertext_hex: enc.toString("hex")
    };
}
function decryptShareEnvelope(recipientCSk, senderCPkBytes, roundId, envelope) {
    const shared = diffieHellman({
        privateKey: recipientCSk,
        publicKey: x25519PubFromBytes(senderCPkBytes)
    });
    const aad = Buffer.from(`fedlearn-secagg-share:${roundId}:${envelope.sender_id}:${envelope.recipient_id}`, "utf8");
    const { key, nonce } = deriveEnvelopeKeyNonce(shared, aad);
    const raw = Buffer.from(envelope.ciphertext_hex, "hex");
    if (raw.length < 16) {
        throw new Error("Share envelope ciphertext shorter than Poly1305 tag");
    }
    const ct = raw.subarray(0, raw.length - 16);
    const tag = raw.subarray(raw.length - 16);
    const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    decipher.setAAD(aad, { plaintextLength: ct.length });
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(ct), decipher.final()]);
    const parsed = JSON.parse(dec.toString("utf8"));
    if (parsed.round_id !== roundId ||
        parsed.sender_id !== envelope.sender_id ||
        parsed.recipient_id !== envelope.recipient_id) {
        throw new Error("Share envelope metadata mismatch");
    }
    return parsed;
}
function r0SigningMessage(roundId, deviceId, cPkHex, sPkHex) {
    return Buffer.from(`fedlearn-secagg-r0:${roundId}:${deviceId}:${cPkHex}:${sPkHex}`, "utf8");
}
function r3SigningMessage(roundId, sortedU3) {
    return Buffer.from(`fedlearn-secagg-r3:${roundId}:${sortedU3.join(",")}`, "utf8");
}
function computeBSeedHashHex(roundId, deviceId, bSeed32) {
    return createHash("sha256")
        .update(Buffer.from(`fedlearn-bseed-commit-v2:${roundId}:${deviceId}:`, "utf8"))
        .update(bSeed32)
        .digest("hex");
}
function canonicalPairContext(roundId, idA, idB) {
    const [lo, hi] = idA < idB ? [idA, idB] : [idB, idA];
    return `pair:${roundId}:${lo}:${hi}`;
}
function quantizeWeighted(values, weight) {
    const w = Math.fround(weight);
    if (!Number.isFinite(w) || w < 0) {
        throw new Error(`Invalid participant weight: ${weight}`);
    }
    const out = new Array(values.length);
    for (let i = 0; i < values.length; i++) {
        const v = Math.fround(values[i]);
        if (!Number.isFinite(v)) {
            throw new Error("Non-finite float in client update");
        }
        const scaled = v * w * QUANT_SCALE;
        const rounded = BigInt(Math.round(scaled));
        const absR = rounded < 0n ? -rounded : rounded;
        if (absR > MAX_QUANT_ABS) {
            throw new Error("Quantized coordinate exceeds field safety bound");
        }
        out[i] = rounded;
    }
    return out;
}
function verifyKeyAdvertisement(ad, pinnedIdentities) {
    const expectedPk = pinnedIdentities.get(ad.device_id);
    if (!expectedPk || expectedPk.toLowerCase() !== ad.id_pk_hex.toLowerCase()) {
        throw new Error(`Unpinned or mismatched Ed25519 identity for ${ad.device_id}`);
    }
    const pubKey = ed25519PubFromBytes(Buffer.from(ad.id_pk_hex, "hex"));
    const msg = r0SigningMessage(ad.round_id, ad.device_id, ad.c_pk_hex, ad.s_pk_hex);
    const sig = Buffer.from(ad.signature_hex, "hex");
    if (!edVerify(null, msg, pubKey, sig)) {
        throw new Error(`Round 0 Ed25519 signature verification failed for ${ad.device_id}`);
    }
}
/**
 * Derives a real local feature-hashed ridge/linear gradient step from chat interactions,
 * applies per-client L2 norm clipping (`clipNorm`), and optionally adds calibrated Gaussian DP noise.
 *
 * @deprecated Does not train the Candle adapter or spend privacy budget. Use
 * `SecAggFederationClient.submitChatDpUpdate(adapter, interactions, dpConfig)`. Kept for seeded,
 * fixed-dimension protocol tests.
 */
export function deriveChatDpUpdate(interactions, options = {}) {
    const dim = options.dimension ?? 16;
    const lr = options.learningRate ?? 0.25;
    const clipNorm = options.clipNorm ?? 1.0;
    const noiseMultiplier = options.noiseMultiplier ?? 0.02;
    if (dim <= 0) {
        throw new Error("dimension must be positive");
    }
    if (interactions.length === 0) {
        return {
            delta: new Float32Array(dim),
            l2Norm: 0,
            clipped: false,
            epsilonSpent: 0
        };
    }
    const grad = new Float64Array(dim);
    for (const turn of interactions) {
        const text = `${turn.input}\n${turn.output}`;
        const tokens = text
            .toLowerCase()
            .split(/[^a-z0-9_]+/)
            .filter((t) => t.length > 0);
        const targetScale = 1.0 / (1.0 + Math.max(0, turn.loss ?? 0.2));
        for (const tok of tokens) {
            const digest = createHash("sha256").update(tok, "utf8").digest();
            const bucket = digest.readUInt32LE(0) % dim;
            const sign = (digest[4] & 1) === 0 ? 1.0 : -1.0;
            grad[bucket] += (sign * lr * targetScale) / Math.max(1, tokens.length);
        }
    }
    for (let i = 0; i < dim; i++) {
        grad[i] /= interactions.length;
    }
    let sqNorm = 0;
    for (let i = 0; i < dim; i++) {
        sqNorm += grad[i] * grad[i];
    }
    const rawNorm = Math.sqrt(sqNorm);
    const clipped = rawNorm > clipNorm;
    const clipFactor = clipped ? clipNorm / rawNorm : 1.0;
    // Deterministic or random Box-Muller Gaussian DP noise calibrated to clipNorm * noiseMultiplier.
    const seed = options.seed ?? randomBytes(32);
    const sigma = noiseMultiplier * clipNorm;
    const out = new Float32Array(dim);
    let finalSq = 0;
    for (let i = 0; i < dim; i++) {
        let val = grad[i] * clipFactor;
        if (sigma > 0) {
            const nDigest = createHash("sha256")
                .update(Buffer.from("fedlearn-chat-dp-v2:", "utf8"))
                .update(seed)
                .update(Buffer.from([i & 0xff, (i >> 8) & 0xff]))
                .digest();
            const u1 = Math.max(1e-12, nDigest.readUInt32LE(0) / 0x1_0000_0000);
            const u2 = nDigest.readUInt32LE(4) / 0x1_0000_0000;
            const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
            val += sigma * z0;
        }
        // Re-project to clipNorm if DP tail slightly crosses C_max so Round 2 ZK norm bound holds strictly.
        out[i] = Math.fround(val);
        finalSq += out[i] * out[i];
    }
    const finalNorm = Math.sqrt(finalSq);
    if (finalNorm > clipNorm * 0.999) {
        const scale = (clipNorm * 0.999) / finalNorm;
        finalSq = 0;
        for (let i = 0; i < dim; i++) {
            out[i] = Math.fround(out[i] * scale);
            finalSq += out[i] * out[i];
        }
    }
    const epsilonSpent = sigma > 0 ? Math.min(8.0, (1.0 / (2.0 * noiseMultiplier * noiseMultiplier)) * 0.01) : 0;
    return {
        delta: out,
        l2Norm: Math.sqrt(finalSq),
        clipped,
        epsilonSpent
    };
}
function projectToL2Ball(v, radius) {
    let sq = 0;
    for (let i = 0; i < v.length; i++) {
        sq += v[i] * v[i];
    }
    const norm = Math.sqrt(sq);
    const out = new Float32Array(v.length);
    const scale = norm > radius ? radius / norm : 1;
    for (let i = 0; i < v.length; i++) {
        out[i] = Math.fround(v[i] * scale);
    }
    return out;
}
/**
 * Node.js Bonawitz SecAgg client implementing all 5 protocol rounds + Layer A Ristretto255 norm proofs.
 */
export class SecAggFederationClient {
    secureAggregation = true;
    deviceId;
    serverUrl;
    fetchImpl;
    idPrivKey;
    idPubBytes;
    masterSeed;
    cSkBytes;
    sSkBytes;
    bSeed;
    cSk;
    sSk;
    cPkBytes;
    sPkBytes;
    pinnedIdentities = new Map();
    cachedDirectory = null;
    cachedU2 = null;
    decryptedShares = new Map();
    signedU3 = null;
    unmasked = false;
    constructor(opts) {
        this.deviceId = opts.deviceId;
        this.serverUrl = opts.serverUrl.replace(/\/+$/, "");
        this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
        const idSeed = opts.identitySeed ?? randomBytes(32);
        this.idPrivKey = ed25519PrivFromSeed(idSeed);
        this.idPubBytes = ed25519PubFromPrivate(this.idPrivKey);
        this.masterSeed = Buffer.from(opts.ephemeralSeed ?? randomBytes(32));
        this.resetRoundEphemeralState(this.masterSeed);
    }
    resetRoundEphemeralState(ephemeralSeed) {
        this.masterSeed = Buffer.from(ephemeralSeed ?? randomBytes(32));
        this.cSkBytes = clampX25519Scalar(expandSubseed(this.masterSeed, "c-sk"));
        this.sSkBytes = clampX25519Scalar(expandSubseed(this.masterSeed, "s-sk"));
        this.bSeed = expandSubseed(this.masterSeed, "b-seed");
        this.cSk = x25519PrivFromRaw(this.cSkBytes);
        this.sSk = x25519PrivFromRaw(this.sSkBytes);
        this.cPkBytes = x25519PubFromPrivate(this.cSk);
        this.sPkBytes = x25519PubFromPrivate(this.sSk);
        this.cachedDirectory = null;
        this.cachedU2 = null;
        this.decryptedShares.clear();
        this.signedU3 = null;
        this.unmasked = false;
    }
    get identityPublicKeyHex() {
        return this.idPubBytes.toString("hex");
    }
    setPinnedIdentities(directory) {
        this.pinnedIdentities.clear();
        const entries = directory instanceof Map ? directory.entries() : Object.entries(directory);
        for (const [id, pkHex] of entries) {
            this.pinnedIdentities.set(id, pkHex.toLowerCase());
        }
    }
    // ---------------- Local Protocol Steps ----------------
    advertiseKeys(roundId) {
        const idPkHex = this.identityPublicKeyHex;
        const cPkHex = this.cPkBytes.toString("hex");
        const sPkHex = this.sPkBytes.toString("hex");
        const msg = r0SigningMessage(roundId, this.deviceId, cPkHex, sPkHex);
        const sig = edSign(null, msg, this.idPrivKey);
        return {
            round_id: roundId,
            device_id: this.deviceId,
            id_pk_hex: idPkHex,
            c_pk_hex: cPkHex,
            s_pk_hex: sPkHex,
            signature_hex: sig.toString("hex")
        };
    }
    createSharePackage(directory) {
        const n = directory.participants.length;
        if (directory.threshold < 2 || directory.threshold > n) {
            throw new Error("Invalid threshold in Round 0 directory");
        }
        const seen = new Set();
        let foundSelf = false;
        for (let idx = 0; idx < n; idx++) {
            const peer = directory.participants[idx];
            if (peer.shamir_index !== idx + 1) {
                throw new Error("Non-canonical Shamir index in Round 0 directory");
            }
            if (seen.has(peer.device_id)) {
                throw new Error("Duplicate device_id in Round 0 directory");
            }
            seen.add(peer.device_id);
            verifyKeyAdvertisement({
                round_id: directory.round_id,
                device_id: peer.device_id,
                id_pk_hex: peer.id_pk_hex,
                c_pk_hex: peer.c_pk_hex,
                s_pk_hex: peer.s_pk_hex,
                signature_hex: peer.signature_hex
            }, this.pinnedIdentities);
            if (peer.device_id === this.deviceId) {
                if (peer.c_pk_hex.toLowerCase() !== this.cPkBytes.toString("hex") ||
                    peer.s_pk_hex.toLowerCase() !== this.sPkBytes.toString("hex")) {
                    throw new Error("Server substituted own advertised public keys");
                }
                foundSelf = true;
            }
        }
        if (!foundSelf) {
            throw new Error("Self not present in Round 0 directory");
        }
        const sShares = splitSecret32(this.sSkBytes, directory.threshold, n);
        const bShares = splitSecret32(this.bSeed, directory.threshold, n);
        const envelopes = directory.participants.map((peer, idx) => encryptShareEnvelope(this.cSk, Buffer.from(peer.c_pk_hex, "hex"), {
            round_id: directory.round_id,
            sender_id: this.deviceId,
            recipient_id: peer.device_id,
            s_sk_share: sShares[idx],
            b_seed_share: bShares[idx]
        }));
        this.cachedDirectory = directory;
        return {
            round_id: directory.round_id,
            device_id: this.deviceId,
            b_seed_hash_hex: computeBSeedHashHex(directory.round_id, this.deviceId, this.bSeed),
            envelopes
        };
    }
    createMaskedInput(mailbox, update) {
        if (update.length === 0) {
            throw new Error("Cannot mask empty update vector");
        }
        const dir = this.cachedDirectory;
        if (!dir) {
            throw new Error("Round 1 must complete before Round 2");
        }
        if (mailbox.round_id !== dir.round_id) {
            throw new Error("round_id mismatch in Round 1 mailbox");
        }
        const peerById = new Map();
        for (const p of dir.participants) {
            peerById.set(p.device_id, p);
        }
        const u2Set = new Set(mailbox.u2_members);
        if (u2Set.size < dir.threshold || !u2Set.has(this.deviceId)) {
            throw new Error("Insufficient or invalid U_2 set in Round 1 mailbox");
        }
        const sharesMap = new Map();
        for (const env of mailbox.envelopes_for_device) {
            if (env.recipient_id !== this.deviceId) {
                throw new Error("Received share envelope addressed to wrong recipient");
            }
            if (!u2Set.has(env.sender_id)) {
                continue;
            }
            const senderPeer = peerById.get(env.sender_id);
            if (!senderPeer) {
                throw new Error(`Unknown sender ${env.sender_id} in envelope`);
            }
            const decrypted = decryptShareEnvelope(this.cSk, Buffer.from(senderPeer.c_pk_hex, "hex"), dir.round_id, env);
            sharesMap.set(env.sender_id, decrypted);
        }
        for (const member of u2Set) {
            if (!sharesMap.has(member)) {
                throw new Error(`Missing authenticated share envelope from U_2 peer ${member}`);
            }
        }
        const myPeer = peerById.get(this.deviceId);
        const dim = update.length;
        const qSigned = quantizeWeighted(update, myPeer.weight);
        const rU = deriveDeterministicScalar("input-r-blind-v2", this.masterSeed, dir.round_id);
        const kappaU = deriveDeterministicScalar("quot-kappa-blind-v2", this.masterSeed, dir.round_id);
        const cU = commitSignedVector(qSigned, rU);
        const bFp = expandFpMask(this.bSeed, `self-fp:${dir.round_id}:${this.deviceId}`, dim);
        const rhoU = deriveDeterministicScalar("self-rho-v2", this.bSeed, `${dir.round_id}:${this.deviceId}`);
        const bComm = commitFpMaskVector(bFp, rhoU);
        let rMasked = addL(rU, deriveDeterministicScalar("r-self-mask-v2", this.bSeed, `${dir.round_id}:${this.deviceId}`));
        let sigmaU = subL(addL(rU, rhoU), mulL(modL(FP_MODULUS_BIG), kappaU));
        const sumInt = new Array(dim);
        for (let i = 0; i < dim; i++) {
            sumInt[i] = qSigned[i] + bFp[i];
        }
        const sortedU2 = Array.from(u2Set).sort();
        const peerMaskCommitments = [];
        for (const peerId of sortedU2) {
            if (peerId === this.deviceId) {
                continue;
            }
            const peerInfo = peerById.get(peerId);
            const dhShared = diffieHellman({
                privateKey: this.sSk,
                publicKey: x25519PubFromBytes(Buffer.from(peerInfo.s_pk_hex, "hex"))
            });
            const pairCtx = canonicalPairContext(dir.round_id, this.deviceId, peerId);
            const mFp = expandFpMask(dhShared, pairCtx, dim);
            const muUv = deriveDeterministicScalar("pair-mu-v2", dhShared, pairCtx);
            const rPairUv = deriveDeterministicScalar("r-pair-mask-v2", dhShared, pairCtx);
            const mComm = commitFpMaskVector(mFp, muUv);
            if (this.deviceId < peerId) {
                for (let i = 0; i < dim; i++) {
                    sumInt[i] = sumInt[i] + mFp[i];
                }
                sigmaU = addL(sigmaU, muUv);
                rMasked = addL(rMasked, rPairUv);
            }
            else {
                for (let i = 0; i < dim; i++) {
                    sumInt[i] = sumInt[i] - mFp[i];
                }
                sigmaU = subL(sigmaU, muUv);
                rMasked = subL(rMasked, rPairUv);
            }
            peerMaskCommitments.push({
                peer_id: peerId,
                commitment_hex: encodePoint(mComm)
            });
        }
        const maskedVector = new Array(dim);
        const quotients = new Array(dim);
        for (let i = 0; i < dim; i++) {
            const raw = sumInt[i];
            let rem = raw % FP_MODULUS_BIG;
            if (rem < 0n) {
                rem += FP_MODULUS_BIG;
            }
            const kI = (raw - rem) / FP_MODULUS_BIG;
            maskedVector[i] = rem.toString(10);
            quotients[i] = kI;
        }
        const maxSqNorm = maxQuantizedSqNorm(myPeer.weight, dir.max_l2_norm, dim);
        const normProof = proveL2NormBound(dir.round_id, this.deviceId, qSigned, rU, cU, maxSqNorm);
        const quotientProof = proveQuotientBound(dir.round_id, this.deviceId, quotients, kappaU);
        this.cachedU2 = u2Set;
        this.decryptedShares = sharesMap;
        return {
            round_id: dir.round_id,
            device_id: this.deviceId,
            masked_vector: maskedVector,
            r_masked_hex: encodeScalar(rMasked),
            sigma_hex: encodeScalar(sigmaU),
            vector_commitment_hex: encodePoint(cU),
            self_mask_commitment_hex: encodePoint(bComm),
            peer_mask_commitments: peerMaskCommitments,
            norm_proof: normProof,
            quotient_proof: quotientProof
        };
    }
    signConsistencyProposal(proposal) {
        const dir = this.cachedDirectory;
        const u2 = this.cachedU2;
        if (!dir || !u2) {
            throw new Error("Round 2 must complete before Round 3");
        }
        if (proposal.round_id !== dir.round_id) {
            throw new Error("round_id mismatch in Round 3 consistency proposal");
        }
        const canonicalU3 = Array.from(new Set(proposal.u3_members)).sort();
        if (canonicalU3.length !== proposal.u3_members.length) {
            throw new Error("Duplicate members in Round 3 survivor set");
        }
        if (canonicalU3.length < dir.threshold) {
            throw new Error(`Survivor set U_3 size ${canonicalU3.length} below threshold ${dir.threshold}`);
        }
        for (const id of canonicalU3) {
            if (!u2.has(id)) {
                throw new Error(`U_3 contains device outside U_2: ${id}`);
            }
        }
        if (!canonicalU3.includes(this.deviceId)) {
            throw new Error("Honest survivor refuses to sign U_3 excluding itself");
        }
        if (this.signedU3) {
            if (this.signedU3.join(",") !== canonicalU3.join(",")) {
                throw new Error("Server equivocation detected: conflicting U_3 proposal in Round 3");
            }
        }
        else {
            this.signedU3 = canonicalU3;
        }
        const msg = r3SigningMessage(dir.round_id, canonicalU3);
        const sig = edSign(null, msg, this.idPrivKey);
        return {
            round_id: dir.round_id,
            device_id: this.deviceId,
            u3_members: canonicalU3,
            signature_hex: sig.toString("hex")
        };
    }
    unmask(bundle) {
        if (this.unmasked) {
            throw new Error("Round 4 unmasking already executed for this round");
        }
        const dir = this.cachedDirectory;
        const u2 = this.cachedU2;
        const signedU3 = this.signedU3;
        if (!dir || !u2 || !signedU3) {
            throw new Error("Round 3 consistency check must succeed before Round 4 unmasking");
        }
        if (bundle.round_id !== dir.round_id) {
            throw new Error("round_id mismatch in Round 4 consistency bundle");
        }
        const u3Set = new Set(bundle.u3_members);
        const canonicalU3 = Array.from(u3Set).sort();
        if (canonicalU3.join(",") !== signedU3.join(",")) {
            throw new Error("Server equivocation detected: Round 4 U_3 differs from signed Round 3 U_3");
        }
        if (canonicalU3.length < dir.threshold) {
            throw new Error("U_3 smaller than threshold in Round 4");
        }
        const msg = r3SigningMessage(dir.round_id, canonicalU3);
        const validSigners = new Set();
        for (const entry of bundle.signatures) {
            if (entry.round_id !== dir.round_id || !u3Set.has(entry.device_id)) {
                throw new Error("Invalid signer in Round 4 consistency bundle");
            }
            const entryCanonical = Array.from(new Set(entry.u3_members)).sort();
            if (entryCanonical.join(",") !== canonicalU3.join(",")) {
                throw new Error("Conflicting U_3 list inside Round 4 signature bundle");
            }
            const pkHex = this.pinnedIdentities.get(entry.device_id);
            if (!pkHex) {
                throw new Error(`Unpinned signer ${entry.device_id} in Round 4`);
            }
            const pubKey = ed25519PubFromBytes(Buffer.from(pkHex, "hex"));
            if (!edVerify(null, msg, pubKey, Buffer.from(entry.signature_hex, "hex"))) {
                throw new Error(`Round 3 consistency signature verification failed for ${entry.device_id}`);
            }
            validSigners.add(entry.device_id);
        }
        if (validSigners.size < dir.threshold) {
            throw new Error(`Insufficient valid U_3 signatures in Round 4: got ${validSigners.size}, need ${dir.threshold}`);
        }
        const survivorBShares = {};
        const dropoutSSkShares = {};
        for (const peerId of Array.from(u2).sort()) {
            const sharePkg = this.decryptedShares.get(peerId);
            if (!sharePkg) {
                throw new Error(`Missing decrypted share for ${peerId}`);
            }
            if (u3Set.has(peerId)) {
                survivorBShares[peerId] = sharePkg.b_seed_share;
            }
            else {
                dropoutSSkShares[peerId] = sharePkg.s_sk_share;
            }
        }
        this.unmasked = true;
        return {
            round_id: dir.round_id,
            device_id: this.deviceId,
            survivor_b_shares: survivorBShares,
            dropout_s_sk_shares: dropoutSSkShares
        };
    }
    // ---------------- HTTP Transport Helpers (/secagg/*) ----------------
    async postJson(path, body) {
        const res = await this.fetchImpl(`${this.serverUrl}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: body !== undefined ? JSON.stringify(body) : undefined
        });
        const text = await res.text();
        const parsed = text.length > 0 ? JSON.parse(text) : {};
        if (!res.ok) {
            throw new Error(`SecAgg POST ${path} failed (${res.status}): ${parsed?.error ?? text}`);
        }
        return parsed;
    }
    async getJson(path) {
        const res = await this.fetchImpl(`${this.serverUrl}${path}`, {
            method: "GET",
            headers: { accept: "application/json" }
        });
        const text = await res.text();
        const parsed = text.length > 0 ? JSON.parse(text) : {};
        if (!res.ok) {
            throw new Error(`SecAgg GET ${path} failed (${res.status}): ${parsed?.error ?? text}`);
        }
        return parsed;
    }
    async registerPinnedIdentity() {
        await this.postJson("/secagg/identity/pin", {
            device_id: this.deviceId,
            id_pk_hex: this.identityPublicKeyHex
        });
    }
    async syncIdentityDirectory() {
        const dir = await this.getJson("/secagg/identity/directory");
        this.setPinnedIdentities(dir);
        return dir;
    }
    async submitAdvertise(roundId) {
        const ad = this.advertiseKeys(roundId);
        return await this.postJson("/secagg/round/advertise", ad);
    }
    async fetchDirectoryAndShareKeys() {
        const dir = await this.getJson(`/secagg/round/directory/${encodeURIComponent(this.deviceId)}`);
        const pkg = this.createSharePackage(dir);
        await this.postJson("/secagg/round/share-keys", pkg);
        return dir;
    }
    async fetchMailboxAndSubmitMaskedInput(update) {
        const mailbox = await this.getJson(`/secagg/round/mailbox/${encodeURIComponent(this.deviceId)}`);
        const masked = this.createMaskedInput(mailbox, update);
        await this.postJson("/secagg/round/submit", masked);
        return masked;
    }
    /**
     * Train the local Candle adapter on raw chat turns via `prepareChatUpdate` (clip, Gaussian
     * noise, cumulative Renyi budget), then submit the DP delta as a Round 2 masked input.
     *
     * If the noised delta exceeds the round's `max_l2_norm` it is rescaled to fit the norm-bound
     * proof. Rescaling is post-processing of a DP output, so it does not weaken the guarantee.
     */
    async submitChatDpUpdate(adapter, interactions, dpConfig) {
        const dir = this.cachedDirectory;
        if (!dir) {
            throw new Error("Round 1 must complete before submitting a chat update");
        }
        const prepared = await prepareChatUpdate(adapter, interactions, dpConfig);
        const submitted = projectToL2Ball(prepared.dpUpdate, dir.max_l2_norm * 0.999);
        const masked = await this.fetchMailboxAndSubmitMaskedInput(submitted);
        return { prepared, submitted, masked };
    }
    async fetchAndSignConsistency() {
        const proposal = await this.getJson(`/secagg/round/consistency/${encodeURIComponent(this.deviceId)}`);
        const sig = this.signConsistencyProposal(proposal);
        await this.postJson("/secagg/round/consistency", sig);
        return sig;
    }
    async fetchBundleAndUnmask() {
        const bundle = await this.getJson(`/secagg/round/consistency-bundle/${encodeURIComponent(this.deviceId)}`);
        const unmaskPayload = this.unmask(bundle);
        await this.postJson("/secagg/round/unmask", unmaskPayload);
        return unmaskPayload;
    }
    async fetchRoundResult() {
        return await this.getJson("/secagg/round/result");
    }
}
