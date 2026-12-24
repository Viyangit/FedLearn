import {
  loadAdapterRecord,
  saveAdapterRecord,
  type AdapterLayerRecord,
  type AdapterRecord,
  type BudgetRecord
} from "./browser/adapter_store.js";
import {
  BudgetExhaustedError,
  BudgetTamperedError,
  freshBudget,
  previewRenyiSpend,
  signBudget,
  verifyBudget,
  type BudgetPreview
} from "./privacy_budget.js";
import { DEFAULT_EMBED_DIM, embedText } from "./vectorizer.js";

export interface SessionInteraction {
  input: string;
  output: string;
  loss?: number;
}

/** One embedded (input, target) pair. Volatile: consumed by `apply`, never persisted. */
export interface TrainingExample {
  input: Float32Array;
  target: Float32Array;
}

export interface SessionDelta {
  sessionId: string;
  interactionCount: number;
  averageLoss: number;
  generatedAt: number;
  /** Feature-hashed embeddings of this session's turns (volatile, in memory only). */
  examples?: TrainingExample[];
}

export interface ApplyResult {
  /** Per-turn training losses reported by the Candle trainer, in order. */
  losses: number[];
  averageLoss: number;
  /** `thetaAfter - thetaBefore` over all LoRA parameters (layer-major a_0,b_0,a_1,b_1,...). */
  rawDelta: Float32Array;
}

export interface MemorySummary {
  userId: string;
  sessionsRetained: number;
  lastUpdated: number;
  rank: number;
  autoAdjustedRankLabel: string;
  consumedEpsilon: number;
  totalEpsilon: number;
  contributionEnabled: boolean;
}

export interface LocalAdapterOptions {
  /** Override the HMAC key protecting the privacy budget (defaults to a per-store key). */
  budgetSecret?: string | Uint8Array;
  dModel?: number;
  numLayers?: number;
  rank?: number;
  learningRate?: number;
  totalEpsilon?: number;
}

export interface BudgetSpendResult {
  consumedEpsilon: number;
  remainingEpsilon: number;
  roundCount: number;
}

/** Structural view of `FedLearnAdapter` from `@viyrockan/fedlearn-adapter`. */
interface CandleTrainer {
  readonly rank: number;
  readonly dModel: number;
  readonly layerCount: number;
  learnTurn(
    input: Float32Array | number[],
    target: Float32Array | number[]
  ): Promise<{ loss: number; turnCount: number }>;
  consolidate(): void;
  serialize(): Buffer;
  getLayerWeights(layer: number): { a: Float32Array; b: Float32Array };
  getFlatWeights(): Float32Array;
  addFlatDelta(delta: Float32Array | number[]): void;
}

interface CandleTrainerCtor {
  new (config?: {
    dModel?: number;
    numLayers?: number;
    rank?: number;
    learningRate?: number;
  }): CandleTrainer;
  deserialize(bytes: Buffer, config?: { learningRate?: number }): CandleTrainer;
}

const DEFAULT_D_MODEL = DEFAULT_EMBED_DIM;
const DEFAULT_NUM_LAYERS = 8;
const DEFAULT_RANK = 4;
// Embeddings and targets are unit-RMS, so the MSE gradient is small; 0.05 barely moved the loss.
// Scans over hundreds of turns with reloads + EWC consolidation stayed bounded at 1.5-2.5 and
// diverged from about 5 upward, so 2 leaves a ~2.5x margin.
export const DEFAULT_LEARNING_RATE = 2;
// Unit-RMS targets give an initial loss of ~1 and per-session step norms below ~1 at the default
// rate; anything far outside that is divergence and must not be persisted.
const MAX_STABLE_LOSS = 1e3;
const MAX_STABLE_STEP_NORM = 50;
const RECORD_VERSION = 3;

const inMemoryStore = new Map<string, AdapterRecord>();
const NODE_STORE_FILE = ".fedlearn-local-adapters.json";

/** Node only: set to an absolute path to share one store across terminals / tools. */
const NODE_STORE_ENV = "FEDLEARN_LOCAL_STORE";
const BUDGET_SECRET_ENV = "FEDLEARN_BUDGET_SECRET";

function hasIndexedDb(): boolean {
  return typeof globalThis !== "undefined" && "indexedDB" in globalThis;
}

function isNodeRuntime(): boolean {
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  return !!proc?.versions?.node;
}

function processEnv(): Record<string, string | undefined> {
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  );
}

function toHexBytes(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

function fromHexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromBase64(text: string): Buffer {
  return Buffer.from(text, "base64");
}

async function loadRecord(userId: string): Promise<AdapterRecord | null> {
  if (hasIndexedDb()) {
    return await loadAdapterRecord(userId);
  }
  await hydrateNodeStoreFromDisk();
  return inMemoryStore.get(userId) ?? null;
}

async function saveRecord(record: AdapterRecord): Promise<void> {
  if (hasIndexedDb()) {
    await saveAdapterRecord(record);
    return;
  }
  inMemoryStore.set(record.userId, record);
  await flushNodeStoreToDisk();
}

async function nodeStorePath(): Promise<string | null> {
  if (!isNodeRuntime()) {
    return null;
  }
  // @ts-ignore dynamic import only resolved at node runtime
  const pathMod = await import("node:path");
  const explicit = processEnv()[NODE_STORE_ENV]?.trim();
  if (explicit) {
    return explicit;
  }
  // Resolve from cwd so `fedlearn-ui` and `fedlearn-core` agree when run from the same directory.
  const cwd = (globalThis as { process?: { cwd?: () => string } }).process?.cwd?.() ?? ".";
  return pathMod.join(cwd, NODE_STORE_FILE);
}

async function hydrateNodeStoreFromDisk(): Promise<void> {
  const storePath = await nodeStorePath();
  if (!storePath) {
    return;
  }
  try {
    // @ts-ignore dynamic import only resolved at node runtime
    const fs = await import("node:fs/promises");
    const raw = await fs.readFile(storePath, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, AdapterRecord>;
    for (const [key, value] of Object.entries(parsed)) {
      inMemoryStore.set(key, value);
    }
  } catch {
    // Missing or invalid cache file should not break local flow.
  }
}

async function flushNodeStoreToDisk(): Promise<void> {
  const storePath = await nodeStorePath();
  if (!storePath) {
    return;
  }
  // @ts-ignore dynamic import only resolved at node runtime
  const fs = await import("node:fs/promises");
  const next: Record<string, AdapterRecord> = {};
  for (const [key, value] of inMemoryStore.entries()) {
    next[key] = value;
  }
  await fs.writeFile(storePath, JSON.stringify(next), "utf-8");
}

const budgetSecretCache = new Map<string, Uint8Array>();

function randomSecret(): Uint8Array {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

/**
 * HMAC key for the privacy budget. Order: explicit option, `FEDLEARN_BUDGET_SECRET`,
 * a per-store key file next to the Node store, a `localStorage` key in browsers.
 */
async function resolveBudgetSecret(explicit?: string | Uint8Array): Promise<Uint8Array> {
  if (explicit !== undefined) {
    return typeof explicit === "string" ? new TextEncoder().encode(explicit) : explicit;
  }
  const fromEnv = processEnv()[BUDGET_SECRET_ENV]?.trim();
  if (fromEnv) {
    return new TextEncoder().encode(fromEnv);
  }
  const storePath = await nodeStorePath();
  if (storePath) {
    const cached = budgetSecretCache.get(storePath);
    if (cached) {
      return cached;
    }
    const keyPath = `${storePath}.key`;
    // @ts-ignore dynamic import only resolved at node runtime
    const fs = await import("node:fs/promises");
    let secret: Uint8Array;
    try {
      const hex = (await fs.readFile(keyPath, "utf-8")).trim();
      secret = fromHexBytes(hex);
      if (secret.length < 16) {
        throw new Error("short key");
      }
    } catch {
      secret = randomSecret();
      await fs.writeFile(keyPath, toHexBytes(secret), "utf-8");
    }
    budgetSecretCache.set(storePath, secret);
    return secret;
  }
  const ls = (globalThis as {
    localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void };
  }).localStorage;
  if (ls) {
    const existing = ls.getItem("fedlearn-budget-key");
    if (existing) {
      return fromHexBytes(existing);
    }
    const secret = randomSecret();
    ls.setItem("fedlearn-budget-key", toHexBytes(secret));
    return secret;
  }
  const cached = budgetSecretCache.get("<memory>");
  if (cached) {
    return cached;
  }
  const secret = randomSecret();
  budgetSecretCache.set("<memory>", secret);
  return secret;
}

async function loadTrainerCtor(): Promise<CandleTrainerCtor | null> {
  if (!isNodeRuntime()) {
    return null;
  }
  try {
    // @ts-ignore resolved at runtime; native addon is Node-only
    const mod = (await import("@viyrockan/fedlearn-adapter")) as { FedLearnAdapter: CandleTrainerCtor };
    return mod.FedLearnAdapter;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `FedLearn native Candle trainer is unavailable (${reason}). ` +
        "Build it with `npm run build:adapter` or install @viyrockan/fedlearn-adapter."
    );
  }
}

function layersFromTrainer(trainer: CandleTrainer): AdapterLayerRecord[] {
  const layers: AdapterLayerRecord[] = [];
  for (let l = 0; l < trainer.layerCount; l += 1) {
    const w = trainer.getLayerWeights(l);
    layers.push({ layerIdx: l, a: Array.from(w.a), b: Array.from(w.b) });
  }
  return layers;
}

/** A training step produced non-finite loss or weights; nothing was persisted. */
export class TrainingDivergedError extends Error {
  constructor(public readonly learningRate: number) {
    super(`local training diverged at learningRate=${learningRate}; step discarded, last checkpoint kept`);
    this.name = "TrainingDivergedError";
  }
}

export class LocalSession {
  private readonly interactions: SessionInteraction[] = [];
  private autoCommitIndex = 0;

  public constructor(
    private readonly sessionId: string,
    private readonly startTimestamp: number = Date.now(),
    private readonly onAutoCommit?: (delta: SessionDelta) => Promise<void>,
    private readonly autoCommitThreshold: number = 5,
    private readonly embedDim: number = DEFAULT_EMBED_DIM
  ) {}

  public async learn(interactions: SessionInteraction[]): Promise<void> {
    this.interactions.push(...interactions);
    if (this.onAutoCommit && this.interactions.length >= this.autoCommitThreshold) {
      const delta = this.buildDelta(`${this.sessionId}-auto-${this.autoCommitIndex}`);
      this.autoCommitIndex += 1;
      await this.onAutoCommit(delta);
      this.interactions.length = 0;
    }
  }

  public async close(): Promise<SessionDelta> {
    return this.buildDelta(this.sessionId);
  }

  private buildDelta(sessionId: string): SessionDelta {
    const count = this.interactions.length;
    const summedLoss = this.interactions.reduce((acc, value) => acc + (value.loss ?? 0), 0);
    const examples: TrainingExample[] = this.interactions.map((turn) => ({
      input: embedText(turn.input, this.embedDim),
      target: embedText(turn.output, this.embedDim)
    }));
    return {
      sessionId,
      interactionCount: count,
      averageLoss: count > 0 ? summedLoss / count : 0,
      generatedAt: this.startTimestamp,
      examples
    };
  }
}

export class LocalAdapter {
  private trainer: CandleTrainer | null = null;
  private trainerCheckpoint: string | undefined;

  private constructor(
    private record: AdapterRecord,
    private readonly secret: Uint8Array,
    private readonly opts: LocalAdapterOptions,
    private readonly trainerCtor: CandleTrainerCtor | null
  ) {}

  public static async load(userId: string, opts: LocalAdapterOptions = {}): Promise<LocalAdapter> {
    const secret = await resolveBudgetSecret(opts.budgetSecret);
    const trainerCtor = await loadTrainerCtor();
    const existing = await loadRecord(userId);
    const adapter = new LocalAdapter(
      existing ?? LocalAdapter.createRecord(userId, opts),
      secret,
      opts,
      trainerCtor
    );
    const migrated = adapter.migrateIfNeeded();
    if (existing === null || migrated) {
      await adapter.hydrateTrainer();
      await adapter.persist(/*resign*/ true);
    }
    return adapter;
  }

  private static createRecord(userId: string, opts: LocalAdapterOptions): AdapterRecord {
    const rank = opts.rank ?? DEFAULT_RANK;
    return {
      userId,
      rank,
      layers: [],
      budgetState: freshBudget(opts.totalEpsilon),
      sessionCount: 0,
      lastUpdated: Date.now(),
      version: RECORD_VERSION,
      dModel: opts.dModel ?? DEFAULT_D_MODEL,
      numLayers: opts.numLayers ?? DEFAULT_NUM_LAYERS
    };
  }

  /** Upgrade pre-v3 records (linear epsilon, "scaffold" HMAC, no trained weights). */
  private migrateIfNeeded(): boolean {
    const r = this.record;
    const b = r.budgetState as Partial<BudgetRecord> & { hmac?: string };
    const legacyBudget =
      !Array.isArray(b.orders) || !Array.isArray(b.moments) || typeof b.delta !== "number" || b.hmac === "scaffold";
    let changed = false;
    if (legacyBudget) {
      const fresh = freshBudget(b.totalEpsilon);
      fresh.roundCount = b.roundCount ?? 0;
      r.budgetState = fresh;
      changed = true;
    }
    if (r.version !== RECORD_VERSION) {
      r.version = RECORD_VERSION;
      changed = true;
    }
    if (r.dModel === undefined) {
      r.dModel = this.opts.dModel ?? DEFAULT_D_MODEL;
      changed = true;
    }
    if (r.numLayers === undefined) {
      r.numLayers = this.opts.numLayers ?? DEFAULT_NUM_LAYERS;
      changed = true;
    }
    return changed;
  }

  private get embedDim(): number {
    return this.record.dModel ?? DEFAULT_D_MODEL;
  }

  /** Create or rehydrate the Candle trainer so it matches the persisted checkpoint. */
  private async hydrateTrainer(): Promise<CandleTrainer | null> {
    if (!this.trainerCtor) {
      return null;
    }
    if (this.trainer && this.trainerCheckpoint === this.record.checkpointBase64) {
      return this.trainer;
    }
    const lr = this.opts.learningRate ?? DEFAULT_LEARNING_RATE;
    if (this.record.checkpointBase64) {
      this.trainer = this.trainerCtor.deserialize(fromBase64(this.record.checkpointBase64), {
        learningRate: lr
      });
    } else {
      this.trainer = new this.trainerCtor({
        dModel: this.embedDim,
        numLayers: this.record.numLayers ?? DEFAULT_NUM_LAYERS,
        rank: this.record.rank,
        learningRate: lr
      });
      this.syncRecordFromTrainer();
    }
    this.trainerCheckpoint = this.record.checkpointBase64;
    return this.trainer;
  }

  private syncRecordFromTrainer(): void {
    const trainer = this.trainer;
    if (!trainer) {
      return;
    }
    this.record.rank = trainer.rank;
    this.record.dModel = trainer.dModel;
    this.record.numLayers = trainer.layerCount;
    this.record.layers = layersFromTrainer(trainer);
    this.record.checkpointBase64 = toBase64(trainer.serialize());
    this.trainerCheckpoint = this.record.checkpointBase64;
  }

  private async persist(resign: boolean): Promise<void> {
    this.record.lastUpdated = Date.now();
    if (resign) {
      this.record.budgetState.hmac = await signBudget(
        this.secret,
        this.record.userId,
        this.record.budgetState
      );
    }
    await saveRecord(this.record);
  }

  public beginSession(sessionId?: string): LocalSession {
    const resolvedSessionId = sessionId ?? `${this.record.userId}-${Date.now()}`;
    return new LocalSession(
      resolvedSessionId,
      Date.now(),
      async (delta) => {
        await this.apply(delta);
      },
      5,
      this.embedDim
    );
  }

  /**
   * Train the Candle LoRA adapter on the session's embedded turns, consolidate EWC,
   * persist trained weights + checkpoint. Returns the raw (pre-DP) weight delta.
   */
  public async apply(delta: SessionDelta): Promise<ApplyResult> {
    const empty: ApplyResult = { losses: [], averageLoss: 0, rawDelta: new Float32Array(0) };
    if (delta.interactionCount <= 0) {
      return empty;
    }
    const trainer = await this.hydrateTrainer();
    const examples = delta.examples ?? [];
    let result = empty;
    if (trainer && examples.length > 0) {
      const thetaBefore = trainer.getFlatWeights();
      const losses: number[] = [];
      for (const ex of examples) {
        const r = await trainer.learnTurn(ex.input, ex.target);
        losses.push(r.loss);
      }
      trainer.consolidate();
      const thetaAfter = trainer.getFlatWeights();
      const rawDelta = new Float32Array(thetaAfter.length);
      let deltaSq = 0;
      for (let i = 0; i < rawDelta.length; i += 1) {
        rawDelta[i] = thetaAfter[i]! - thetaBefore[i]!;
        deltaSq += rawDelta[i]! * rawDelta[i]!;
      }
      const diverged =
        !losses.every((l) => Number.isFinite(l) && l <= MAX_STABLE_LOSS) ||
        !(Math.sqrt(deltaSq) <= MAX_STABLE_STEP_NORM);
      if (diverged) {
        // Drop the in-memory trainer; the next call rehydrates from the last good checkpoint.
        this.trainer = null;
        this.trainerCheckpoint = undefined;
        throw new TrainingDivergedError(this.opts.learningRate ?? DEFAULT_LEARNING_RATE);
      }
      const averageLoss = losses.reduce((a, b) => a + b, 0) / losses.length;
      this.syncRecordFromTrainer();
      result = { losses, averageLoss, rawDelta };
    }
    this.record.sessionCount += 1;
    await this.persist(/*resign*/ false);
    return result;
  }

  /**
   * Train on a batch of raw turns in one shot (no auto-commit) and return the apply result,
   * including the raw pre-DP weight delta. Used by federation clients.
   */
  public async trainOnInteractions(
    interactions: SessionInteraction[],
    sessionId?: string
  ): Promise<ApplyResult> {
    const session = new LocalSession(
      sessionId ?? `${this.record.userId}-train-${Date.now()}`,
      Date.now(),
      undefined,
      Number.POSITIVE_INFINITY,
      this.embedDim
    );
    await session.learn(interactions);
    return this.apply(await session.close());
  }

  /** Flat trained weights (layer-major a_0, b_0, ...). Requires the native trainer. */
  public async getFlatWeights(): Promise<Float32Array> {
    const trainer = await this.requireTrainer();
    return trainer.getFlatWeights();
  }

  /** Add an aggregated global delta to the local trainer weights and persist the checkpoint. */
  public async applyFlatDelta(delta: Float32Array): Promise<void> {
    const trainer = await this.requireTrainer();
    trainer.addFlatDelta(delta);
    this.syncRecordFromTrainer();
    await this.persist(false);
  }

  private async requireTrainer(): Promise<CandleTrainer> {
    const trainer = await this.hydrateTrainer();
    if (!trainer) {
      throw new Error("Candle trainer is only available in Node runtimes");
    }
    return trainer;
  }

  /** Throws `BudgetTamperedError` if the persisted budget does not match its HMAC. */
  public async assertBudgetIntegrity(): Promise<void> {
    const ok = await verifyBudget(this.secret, this.record.userId, this.record.budgetState);
    if (!ok) {
      throw new BudgetTamperedError();
    }
  }

  /** Preview the cumulative Renyi epsilon after one more Gaussian release (no mutation). */
  public previewBudgetSpend(noiseMultiplier: number, samplingRate = 1): BudgetPreview {
    return previewRenyiSpend(this.record.budgetState, noiseMultiplier, samplingRate);
  }

  /**
   * Compose one Gaussian release into the cumulative Renyi moments. Throws
   * `BudgetExhaustedError` before mutating anything if the result would exceed `totalEpsilon`.
   */
  public async commitBudgetSpend(
    noiseMultiplier: number,
    samplingRate = 1
  ): Promise<BudgetSpendResult> {
    await this.assertBudgetIntegrity();
    const budget = this.record.budgetState;
    const preview = previewRenyiSpend(budget, noiseMultiplier, samplingRate);
    if (preview.nextEpsilon > budget.totalEpsilon) {
      throw new BudgetExhaustedError(preview.nextEpsilon, budget.totalEpsilon, budget.consumedEpsilon);
    }
    budget.moments = preview.nextMoments;
    budget.consumedEpsilon = preview.nextEpsilon;
    budget.roundCount += 1;
    await this.persist(true);
    return {
      consumedEpsilon: budget.consumedEpsilon,
      remainingEpsilon: Math.max(0, budget.totalEpsilon - budget.consumedEpsilon),
      roundCount: budget.roundCount
    };
  }

  public snapshot(): AdapterRecord {
    return structuredClone(this.record);
  }

  public memorySummary(): MemorySummary {
    return {
      userId: this.record.userId,
      sessionsRetained: this.record.sessionCount,
      lastUpdated: this.record.lastUpdated,
      rank: this.record.rank,
      autoAdjustedRankLabel: `r=${this.record.rank} (auto-adjusted)`,
      consumedEpsilon: this.record.budgetState.consumedEpsilon,
      totalEpsilon: this.record.budgetState.totalEpsilon,
      contributionEnabled: true
    };
  }
}

export async function verifyLocalDataFlow(userId = "verify-local-user"): Promise<{
  ok: boolean;
  memoryPersistenceVerified: boolean;
  networkEgressDetected: boolean;
  details: string[];
}> {
  const details: string[] = [];
  const originalFetch = globalThis.fetch;
  let networkEgressDetected = false;

  if (typeof originalFetch === "function") {
    globalThis.fetch = async (..._args) => {
      networkEgressDetected = true;
      throw new Error("Network egress detected during local flow verification");
    };
  }

  try {
    const adapter = await LocalAdapter.load(userId);
    const before = adapter.snapshot().sessionCount;
    const session = adapter.beginSession("verify-local-session");
    await session.learn([{ input: "ping", output: "pong", loss: 0.1 }]);
    await adapter.apply(await session.close());
    const reloaded = await LocalAdapter.load(userId);
    const after = reloaded.snapshot().sessionCount;
    const memoryPersistenceVerified = after === before + 1;
    details.push(`sessions_before=${before}`);
    details.push(`sessions_after=${after}`);
    if (networkEgressDetected) {
      details.push("network_egress=true");
    }
    return {
      ok: memoryPersistenceVerified && !networkEgressDetected,
      memoryPersistenceVerified,
      networkEgressDetected,
      details
    };
  } finally {
    if (typeof originalFetch === "function") {
      globalThis.fetch = originalFetch;
    }
  }
}
