/// <reference types="node" resolution-mode="require"/>
/// <reference types="node" resolution-mode="require"/>
import { Buffer } from "node:buffer";
/** Native binding class (napi-rs). */
export type JsAdapterInstance = {
    learnTurn(input: number[], target: number[]): number;
    consolidate(): void;
    forward(input: number[], layer: number): number[];
    readonly turnCount: number;
    toBytes(): number[];
    readonly numLayers: number;
    readonly dModel: number;
    readonly rank: number;
    layerWeights(layer: number): {
        a: number[];
        b: number[];
    };
    addFlatDelta(delta: number[]): void;
};
/** Trained LoRA factors for one layer (row-major `a`: dModel x rank, `b`: rank x dModel). */
export interface LayerWeightsView {
    a: Float32Array;
    b: Float32Array;
}
export interface AdapterConfig {
    dModel?: number;
    numLayers?: number;
    rank?: number;
    alpha?: number;
    ewcLambda?: number;
    learningRate?: number;
}
export interface LearnResult {
    loss: number;
    turnCount: number;
}
export declare class FedLearnAdapter {
    private js;
    private cfg;
    constructor(config?: AdapterConfig);
    private static fromJs;
    learnTurn(input: Float32Array | number[], target: Float32Array | number[]): Promise<LearnResult>;
    consolidate(): void;
    forward(input: Float32Array | number[], layer: number): Float32Array;
    serialize(): Buffer;
    static deserialize(bytes: Buffer, config?: Pick<AdapterConfig, "learningRate">): FedLearnAdapter;
    get turnCount(): number;
    get layerCount(): number;
    get dModel(): number;
    get rank(): number;
    /** Trained LoRA factors for one layer. */
    getLayerWeights(layer: number): LayerWeightsView;
    /** All trainable weights, layer-major: a_0, b_0, a_1, b_1, ... */
    getFlatWeights(): Float32Array;
    /** Add a flat delta (same layout as {@link getFlatWeights}) to the trained weights in place. */
    addFlatDelta(delta: Float32Array | number[]): void;
}
