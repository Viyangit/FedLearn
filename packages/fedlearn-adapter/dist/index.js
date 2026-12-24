import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { JsAdapter } = require("../native.cjs");
const DEFAULTS = {
    dModel: 512,
    numLayers: 8,
    rank: 4,
    alpha: 4.0,
    ewcLambda: 400.0,
    learningRate: 0.001,
};
function mergeConfig(c = {}) {
    return {
        dModel: c.dModel ?? DEFAULTS.dModel,
        numLayers: c.numLayers ?? DEFAULTS.numLayers,
        rank: c.rank ?? DEFAULTS.rank,
        alpha: c.alpha ?? DEFAULTS.alpha,
        ewcLambda: c.ewcLambda ?? DEFAULTS.ewcLambda,
        learningRate: c.learningRate ?? DEFAULTS.learningRate,
    };
}
export class FedLearnAdapter {
    js;
    cfg;
    constructor(config = {}) {
        this.cfg = mergeConfig(config);
        this.js = new JsAdapter(this.cfg.dModel, this.cfg.numLayers, this.cfg.rank, this.cfg.alpha, this.cfg.ewcLambda, this.cfg.learningRate);
    }
    static fromJs(js, cfg) {
        const a = Object.create(FedLearnAdapter.prototype);
        a.js = js;
        a.cfg = cfg;
        return a;
    }
    async learnTurn(input, target) {
        const inf = input instanceof Float32Array ? Array.from(input) : [...input];
        const tf = target instanceof Float32Array ? Array.from(target) : [...target];
        const loss = this.js.learnTurn(inf, tf);
        return { loss, turnCount: this.js.turnCount };
    }
    consolidate() {
        this.js.consolidate();
    }
    forward(input, layer) {
        const inf = input instanceof Float32Array ? Array.from(input) : [...input];
        const out = this.js.forward(inf, layer);
        return Float32Array.from(out);
    }
    serialize() {
        const bytes = this.js.toBytes();
        return Buffer.from(Uint8Array.from(bytes));
    }
    static deserialize(bytes, config = {}) {
        const lr = config.learningRate ?? DEFAULTS.learningRate;
        const js = JsAdapter.fromBytes(Array.from(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)), lr);
        const cfg = mergeConfig({
            dModel: js.dModel,
            numLayers: js.numLayers,
            rank: js.rank,
            learningRate: lr,
        });
        return FedLearnAdapter.fromJs(js, cfg);
    }
    get turnCount() {
        return this.js.turnCount;
    }
    get layerCount() {
        return this.js.numLayers;
    }
    get dModel() {
        return this.js.dModel;
    }
    get rank() {
        return this.js.rank;
    }
    /** Trained LoRA factors for one layer. */
    getLayerWeights(layer) {
        const w = this.js.layerWeights(layer);
        return { a: Float32Array.from(w.a), b: Float32Array.from(w.b) };
    }
    /** All trainable weights, layer-major: a_0, b_0, a_1, b_1, ... */
    getFlatWeights() {
        const parts = [];
        let total = 0;
        for (let l = 0; l < this.layerCount; l += 1) {
            const w = this.getLayerWeights(l);
            parts.push(w.a, w.b);
            total += w.a.length + w.b.length;
        }
        const out = new Float32Array(total);
        let off = 0;
        for (const p of parts) {
            out.set(p, off);
            off += p.length;
        }
        return out;
    }
    /** Add a flat delta (same layout as {@link getFlatWeights}) to the trained weights in place. */
    addFlatDelta(delta) {
        const d = delta instanceof Float32Array ? Array.from(delta) : [...delta];
        this.js.addFlatDelta(d);
    }
}
