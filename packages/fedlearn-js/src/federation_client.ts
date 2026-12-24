/**
 * Plaintext-DP federation client (NO secure aggregation).
 *
 * Every update leaves the device as a clipped + Gaussian-noised vector sent in the clear to the
 * round server (`secure_aggregation: false`, `aggregation_mode: "plaintext_dp"`). Privacy rests
 * entirely on client-side differential privacy, accounted with cumulative Renyi DP.
 */
import { applyGaussianDp, type DpConfig } from "./dp.js";
import type { LocalAdapter, SessionInteraction } from "./local_adapter.js";
import { BudgetExhaustedError } from "./privacy_budget.js";

export interface FederationClientOptions {
  /** Override `fetch` (defaults to `globalThis.fetch`). */
  fetchImpl?: typeof fetch;
}

export interface PreparedChatUpdate {
  /** Clipped + noised flat LoRA delta (layer-major a_0, b_0, a_1, b_1, ...). */
  dpUpdate: Float32Array;
  consumedEpsilon: number;
  remainingEpsilon: number;
  averageLoss: number;
  rawNorm: number;
  clipped: boolean;
  clipNorm: number;
  noiseMultiplier: number;
}

export interface PlaintextRoundResult {
  roundId: string;
  state: string;
  secureAggregation: boolean;
  aggregationMode: string;
  submissionCount: number;
  aggregate: Float32Array;
}

export class FederationHttpError extends Error {
  public constructor(
    public readonly status: number,
    public readonly route: string,
    public readonly body: unknown
  ) {
    super(`${route} failed (${status}): ${JSON.stringify(body)}`);
    this.name = "FederationHttpError";
  }
}

interface RawAggregateResult {
  round_id: string;
  state: string;
  secure_aggregation: boolean;
  aggregation_mode: string;
  submission_count: number;
  aggregate: number[];
}

/**
 * Train the local Candle adapter on raw chat turns, then produce a DP-protected flat delta.
 * Shared by the plaintext-DP and secure-aggregation clients.
 *
 * The privacy spend is previewed first: if it would exceed `totalEpsilon` a
 * `BudgetExhaustedError` is thrown before any weights, moments or counters change.
 */
export async function prepareChatUpdate(
  adapter: LocalAdapter,
  interactions: SessionInteraction[],
  dpConfig: DpConfig
): Promise<PreparedChatUpdate> {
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
  public readonly secureAggregation = false as const;
  public readonly aggregationMode = "plaintext_dp" as const;
  private readonly fetchImpl: typeof fetch;

  public constructor(options: FederationClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Train the local Candle adapter on raw chat turns, then produce a DP-protected flat delta.
   *
   * The privacy spend is previewed first: if it would exceed `totalEpsilon` a
   * `BudgetExhaustedError` is thrown before any weights, moments or counters change.
   */
  public async prepareChatUpdate(
    adapter: LocalAdapter,
    interactions: SessionInteraction[],
    dpConfig: DpConfig
  ): Promise<PreparedChatUpdate> {
    return prepareChatUpdate(adapter, interactions, dpConfig);
  }

  /** Coordinator role: open a new round (`state: Registering`). */
  public async startRound(
    roundServerUrl: string
  ): Promise<{ roundId: string; state: string; secureAggregation: boolean }> {
    const r = await this.post<{ round_id: string; state: string; secure_aggregation: boolean }>(
      roundServerUrl,
      "/round/start"
    );
    return { roundId: r.round_id, state: r.state, secureAggregation: r.secure_aggregation };
  }

  /** Coordinator role: close registration and start collecting submissions. */
  public async beginCollection(
    roundServerUrl: string
  ): Promise<{ roundId: string; state: string; participantCount: number }> {
    const r = await this.post<{ round_id: string; state: string; participant_count: number }>(
      roundServerUrl,
      "/round/collect"
    );
    return { roundId: r.round_id, state: r.state, participantCount: r.participant_count };
  }

  public async register(
    roundServerUrl: string,
    deviceId: string
  ): Promise<{ ok: boolean; roundId: string; state: string; participantCount: number }> {
    const r = await this.post<{
      ok: boolean;
      round_id: string;
      state: string;
      participant_count: number;
    }>(roundServerUrl, "/round/register", { device_id: deviceId });
    return {
      ok: r.ok,
      roundId: r.round_id,
      state: r.state,
      participantCount: r.participant_count
    };
  }

  public async submitUpdate(
    roundServerUrl: string,
    deviceId: string,
    dpUpdate: Float32Array,
    clipNormHint?: number
  ): Promise<{ ok: boolean; submissionCount: number }> {
    const body: Record<string, unknown> = {
      device_id: deviceId,
      dp_update: Array.from(dpUpdate)
    };
    if (clipNormHint !== undefined) {
      body.clip_norm_hint = clipNormHint;
    }
    const r = await this.post<{ ok: boolean; submission_count: number }>(
      roundServerUrl,
      "/round/submit",
      body
    );
    return { ok: r.ok, submissionCount: r.submission_count };
  }

  public async fetchResult(roundServerUrl: string): Promise<PlaintextRoundResult> {
    const raw = await this.request<RawAggregateResult>(roundServerUrl, "/round/result", "GET");
    return this.toResult(raw);
  }

  /** Ask the server to aggregate (coordinator role); returns the same payload as `/round/result`. */
  public async aggregate(roundServerUrl: string): Promise<PlaintextRoundResult> {
    const raw = await this.post<RawAggregateResult>(roundServerUrl, "/round/aggregate");
    return this.toResult(raw);
  }

  /**
   * Add the server's aggregated delta to the local Candle adapter and persist the checkpoint.
   * `scale` lets callers apply a server learning rate (default 1).
   */
  public async applyGlobalDelta(
    adapter: LocalAdapter,
    globalAggregate: Float32Array,
    scale = 1
  ): Promise<void> {
    const delta = new Float32Array(globalAggregate.length);
    for (let i = 0; i < delta.length; i += 1) {
      delta[i] = globalAggregate[i]! * scale;
    }
    await adapter.applyFlatDelta(delta);
  }

  private toResult(raw: RawAggregateResult): PlaintextRoundResult {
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

  private async post<T>(base: string, route: string, body?: unknown): Promise<T> {
    return this.request<T>(base, route, "POST", body);
  }

  private async request<T>(
    base: string,
    route: string,
    method: "GET" | "POST",
    body?: unknown
  ): Promise<T> {
    const res = await this.fetchImpl(`${base.replace(/\/+$/, "")}${route}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    if (!res.ok) {
      throw new FederationHttpError(res.status, `${method} ${route}`, json);
    }
    return json as T;
  }
}
