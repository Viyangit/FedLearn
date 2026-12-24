export interface AdapterLayerRecord {
    layerIdx: number;
    a: number[];
    b: number[];
}
export interface BudgetRecord {
    totalEpsilon: number;
    /** Cumulative Renyi-DP epsilon at `delta` (not a linear sum of per-round costs). */
    consumedEpsilon: number;
    roundCount: number;
    /** Renyi orders alpha the moments are tracked at (aligned with `privacy/renyi.rs`). */
    orders: number[];
    /** Cumulative Renyi moments, one per order. */
    moments: number[];
    /** Target delta used to convert moments into epsilon. */
    delta: number;
    /** Hex HMAC-SHA256 over (userId, totalEpsilon, consumedEpsilon, roundCount, delta, orders, moments). */
    hmac: string;
}
export interface AdapterRecord {
    userId: string;
    rank: number;
    layers: AdapterLayerRecord[];
    budgetState: BudgetRecord;
    sessionCount: number;
    lastUpdated: number;
    version: number;
    /** Candle LoRA model width the trained weights were built with. */
    dModel?: number;
    /** Candle LoRA layer count. */
    numLayers?: number;
    /** FLA+EWC checkpoint (base64) of the Candle trainer; contains weights only, never raw chat text. */
    checkpointBase64?: string;
}
export declare function openAdapterDb(): Promise<IDBDatabase>;
export declare function validateNoForbiddenFields(record: Record<string, unknown>): void;
export declare function saveAdapterRecord(record: AdapterRecord): Promise<void>;
export declare function loadAdapterRecord(userId: string): Promise<AdapterRecord | null>;
