/**
 * Plaintext-DP federation client (NO secure aggregation).
 *
 * Every update leaves the device as a clipped + Gaussian-noised vector sent in the clear to the
 * round server (`secure_aggregation: false`, `aggregation_mode: "plaintext_dp"`). Privacy rests
 * entirely on client-side differential privacy, accounted with cumulative Renyi DP.
 */
import { applyGaussianDp } from "./dp.js";
import { BudgetExhaustedError } from "./privacy_budget.js";
export class FederationHttpError extends Error {
    status;
    route;
    body;
    constructor(status, route, body) {
        super(`${route} failed (${status}): ${JSON.stringify(body)}`);
        this.status = status;
        this.route = route;
        this.body = body;
        this.name = "FederationHttpError";
    }
}
/**
 * Train the local Candle adapter on raw chat turns, then produce a DP-protected flat delta.
 * Shared by the plaintext-DP and secure-aggregation clients.
 *
 * The privacy spend is previewed first: if it would exceed `totalEpsilon` a
 * `BudgetExhaustedError` is thrown before any weights, moments or counters change.
 */
export async function prepareChatUpdate(adapter, interactions, dpConfig) {
    if (interactions.length === 0) {
        throw new Error("prepareChatUpdate requires at least one interaction");
    }
    await adapter.assertBudgetIntegrity();
    const preview = adapter.previewBudgetSpend(dpConfig.noiseMultiplier);
    const budget = adapter.snapshot().budgetState;
    if (preview.nextEpsilon > budget.totalEpsilon) {
        throw new BudgetExhaustedError(preview.nextEpsilon, budget.totalEpsilon, budget.consumedEpsilon);
    }
    const applied = await adapter.trainOnInteractions(interactions);
    if (applied.rawDelta.length === 0) {
        throw new Error("local trainer produced no delta (native Candle trainer unavailable?)");
    }
    const dp = applyGaussianDp(applied.rawDelta, dpConfig);
    const spend = await adapter.commitBudgetSpend(dpConfig.noiseMultiplier);
    return {
        dpUpdate: dp.dpUpdate,
        consumedEpsilon: spend.consumedEpsilon,
        remainingEpsilon: spend.remainingEpsilon,
        averageLoss: applied.averageLoss,
        rawNorm: dp.rawNorm,
        clipped: dp.clipped,
        clipNorm: dpConfig.clipNorm,
        noiseMultiplier: dpConfig.noiseMultiplier
    };
}
export class PlaintextDpFederationClient {
    /** This client never uses secure aggregation. */
    secureAggregation = false;
    aggregationMode = "plaintext_dp";
    fetchImpl;
    constructor(options = {}) {
        this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    }
    /**
     * Train the local Candle adapter on raw chat turns, then produce a DP-protected flat delta.
     *
     * The privacy spend is previewed first: if it would exceed `totalEpsilon` a
     * `BudgetExhaustedError` is thrown before any weights, moments or counters change.
     */
    async prepareChatUpdate(adapter, interactions, dpConfig) {
        return prepareChatUpdate(adapter, interactions, dpConfig);
    }
    /** Coordinator role: open a new round (`state: Registering`). */
    async startRound(roundServerUrl) {
        const r = await this.post(roundServerUrl, "/round/start");
        return { roundId: r.round_id, state: r.state, secureAggregation: r.secure_aggregation };
    }
    /** Coordinator role: close registration and start collecting submissions. */
    async beginCollection(roundServerUrl) {
        const r = await this.post(roundServerUrl, "/round/collect");
        return { roundId: r.round_id, state: r.state, participantCount: r.participant_count };
    }
    async register(roundServerUrl, deviceId) {
        const r = await this.post(roundServerUrl, "/round/register", { device_id: deviceId });
        return {
            ok: r.ok,
            roundId: r.round_id,
            state: r.state,
            participantCount: r.participant_count
        };
    }
    async submitUpdate(roundServerUrl, deviceId, dpUpdate, clipNormHint) {
        const body = {
            device_id: deviceId,
            dp_update: Array.from(dpUpdate)
        };
        if (clipNormHint !== undefined) {
            body.clip_norm_hint = clipNormHint;
        }
        const r = await this.post(roundServerUrl, "/round/submit", body);
        return { ok: r.ok, submissionCount: r.submission_count };
    }
    async fetchResult(roundServerUrl) {
        const raw = await this.request(roundServerUrl, "/round/result", "GET");
        return this.toResult(raw);
    }
    /** Ask the server to aggregate (coordinator role); returns the same payload as `/round/result`. */
    async aggregate(roundServerUrl) {
        const raw = await this.post(roundServerUrl, "/round/aggregate");
        return this.toResult(raw);
    }
    /**
     * Add the server's aggregated delta to the local Candle adapter and persist the checkpoint.
     * `scale` lets callers apply a server learning rate (default 1).
     */
    async applyGlobalDelta(adapter, globalAggregate, scale = 1) {
        const delta = new Float32Array(globalAggregate.length);
        for (let i = 0; i < delta.length; i += 1) {
            delta[i] = globalAggregate[i] * scale;
        }
        await adapter.applyFlatDelta(delta);
    }
    toResult(raw) {
        if (raw.secure_aggregation !== false || raw.aggregation_mode !== "plaintext_dp") {
            throw new Error("server did not report plaintext_dp aggregation; refusing to apply result");
        }
        return {
            roundId: raw.round_id,
            state: raw.state,
            secureAggregation: raw.secure_aggregation,
            aggregationMode: raw.aggregation_mode,
            submissionCount: raw.submission_count,
            aggregate: Float32Array.from(raw.aggregate)
        };
    }
    async post(base, route, body) {
        return this.request(base, route, "POST", body);
    }
    async request(base, route, method, body) {
        const res = await this.fetchImpl(`${base.replace(/\/+$/, "")}${route}`, {
            method,
            headers: body !== undefined ? { "content-type": "application/json" } : undefined,
            body: body !== undefined ? JSON.stringify(body) : undefined
        });
        const text = await res.text();
        let json = null;
        try {
            json = text.length > 0 ? JSON.parse(text) : null;
        }
        catch {
            json = text;
        }
        if (!res.ok) {
            throw new FederationHttpError(res.status, `${method} ${route}`, json);
        }
        return json;
    }
}
