export { initWasm, wasmHealthCheck, selectBackends } from "./browser/wasm_loader.js";
export type { BrowserInitOptions } from "./browser/wasm_loader.js";
export {
  buildPrivacyDashboardText,
  formatEpsilon,
  pauseContributions,
  resumeContributions,
  toggleContributions
} from "./browser/dashboard.js";
export type { PrivacyDashboardControlState } from "./browser/dashboard.js";
export { buildHeatMapModel, normalizeIntensity } from "./browser/heatmap.js";
export { openAdapterDb, saveAdapterRecord, loadAdapterRecord } from "./browser/adapter_store.js";
export { validateNoForbiddenFields } from "./browser/adapter_store.js";
export {
  DEFAULT_LEARNING_RATE,
  LocalAdapter,
  LocalSession,
  TrainingDivergedError
} from "./local_adapter.js";
export { verifyLocalDataFlow } from "./local_adapter.js";
export type {
  ApplyResult,
  BudgetSpendResult,
  LocalAdapterOptions,
  MemorySummary,
  SessionDelta,
  SessionInteraction,
  TrainingExample
} from "./local_adapter.js";
export { DEFAULT_EMBED_DIM, embedText, extractFeatures } from "./vectorizer.js";
export {
  MIN_MESSAGES_FOR_GUIDE,
  StyleStoreCorruptError,
  approveStyleWords,
  emptyStyleProfile,
  holdStyleStoreLock,
  learnStyleFromMessages,
  loadStyleProfile,
  observeMessage,
  redactForStyle,
  renderStyleGuide,
  renderStylePreview,
  resetStyleProfile,
  saveStyleProfile,
  setStyleEnabled,
  sharedWords,
  styleStorePath,
  summarizeStyle,
  unapproveStyleWords
} from "./style_profile.js";
export type { StyleProfile, StyleSummary } from "./style_profile.js";
export {
  GENERATED_RULE_RELATIVE,
  reconcileGeneratedWordingRules,
  wordingSectionIsOldFormat
} from "./wording_rules.js";
export { applyGaussianDp, clipL2, fillStandardNormal, l2Norm } from "./dp.js";
export type { DpConfig, DpResult } from "./dp.js";
export {
  BudgetExhaustedError,
  BudgetTamperedError,
  DEFAULT_DELTA,
  DEFAULT_RENYI_ORDERS,
  DEFAULT_TOTAL_EPSILON,
  budgetSigningBytes,
  computeRenyiEpsilon,
  freshBudget,
  previewRenyiSpend,
  renyiGaussianIncrement,
  signBudget,
  verifyBudget
} from "./privacy_budget.js";
export type { BudgetPreview } from "./privacy_budget.js";
export {
  FederationHttpError,
  PlaintextDpFederationClient,
  prepareChatUpdate
} from "./federation_client.js";
export type {
  FederationClientOptions,
  PlaintextRoundResult,
  PreparedChatUpdate
} from "./federation_client.js";
export type { BudgetRecord } from "./browser/adapter_store.js";
export {
  adaptivePct,
  barWidth,
  macroProgress,
  microProgress,
  personalisationPct,
  sessionDelta,
  sessionLabel
} from "./personalisation.js";
export type { PersonalisationState, SigmoidConfig } from "./personalisation.js";
export {
  SecAggFederationClient,
  deriveChatDpUpdate,
  expandFpMask,
  splitSecret32
} from "./secagg_client.js";
export type {
  AdvertisedPeer,
  ChatDpOptions,
  ChatDpUpdateResult,
  ConsistencyBundle,
  ConsistencyProposal,
  ConsistencySignature,
  EncryptedShareEnvelope,
  KeyAdvertisement,
  PeerMaskCommitment,
  Round0Directory,
  Round1Mailbox,
  Round1SharePackage,
  Round2MaskedInput,
  Round4UnmaskSubmission,
  SecAggClientOptions,
  SecAggFinalResult,
  SecretShare32
} from "./secagg_client.js";

export interface RuntimeInfo {
  runtime: "browser";
  wasmInitialized: boolean;
}

