// Core types
export type {
  Status, IssueSpec, Issue, RawOrchestratorConfig, OrchestratorConfig,
  MergePolicy, RunOptions, PostCheckResult, OrchestratorHooks, PostSessionCheckContext,
  ParsedMode, ParsedArgs, StatusStore, ProcessHandle, ProcessRunner,
  Logger, IssueMetadata, FailureReason, StopStage, MetadataStore, DeathMarker, DeathStore, Deps, EngineInfo, EngineRegistry, RunRecord, IssueCommentsConfig, LabelSyncConfig, RetryOnCheckFailureConfig,
} from "./types.js";

// Engine
export { Orchestrator, cleanUpMergedIssues } from "./engine.js";
export { validateConfig } from "./schema.js";
export type { ValidateConfigOptions } from "./schema.js";
export { computeWaves } from "./dag.js";
export type { ComputeWavesOptions } from "./dag.js";
export { parseArgs } from "./cli.js";

// Topological-sort core — to be shared with ship-dag's planner (C2b) so the two won't drift.
export { readySet, layeredTopoSort } from "./topo.js";
export type { TopoNode, ReadySet, BlockedNode, LayeredPartition } from "./topo.js";

// Composite issue identity (the ref rules both planners key on).
export {
  refOf, normalizeDep, repoOfRef, compareRef, compareRefString,
  encodeRefForFilename, decodeRefFromFilename,
} from "./ref.js";
export type { RefLike } from "./ref.js";

// Stores
export { FileStatusStore, FileMetadataStore, InMemoryStatusStore, InMemoryMetadataStore, FileDeathStore, InMemoryDeathStore } from "./status.js";

// Logging & display
export { consoleLogger, createSilentLogger, colors } from "./log.js";
export { createPrintSummary } from "./summary.js";
export type { SummaryColumn, SummaryOptions } from "./summary.js";

// Process management
export { ProcessPool } from "./process-pool.js";
export type { ProcessPoolOptions } from "./process-pool.js";
export { createCapacityGovernor } from "./capacity-governor.js";
export type { CapacityGovernor, CapacityTransition } from "./capacity-governor.js";
export { StallMonitor } from "./stall-monitor.js";
export type { StallMonitorOptions } from "./stall-monitor.js";

// Watch
export { startWatch, renderDashboard, readLastLogLine } from "./watch.js";
export type { WatchOptions, WatchHandle, RenderOptions, WriteFn, ReadFileTail } from "./watch.js";

// PR & merge
export { extractPrUrl, extractPrUrlCandidates, repoOfPrUrl } from "./pr-tracker.js";
export { mergePrs } from "./merge.js";
export type { MergeResult, MergeOptions, MergeDeps } from "./merge.js";

// History & reports
export { writeRunRecord, listRuns } from "./run-history.js";
export { getDependencyFiles } from "./dependency-files.js";
export { generateReport, formatReport } from "./report.js";
export type { ReportData } from "./report.js";

// Process runner & main factory
export { createRealProcessRunner } from "./real-process-runner.js";
export {
  authBanner,
  claudeExecOptions,
  claudeSessionEnv,
  usesApiKeyBilling,
  API_CREDENTIAL_ENV_VARS,
  USE_API_KEY_ENV_VAR,
} from "./claude-env.js";
export {
  applyPressureOverride,
  cachedPressureSampler,
  defaultPressureSampler,
  heavyCapacity,
  leaseDirectory,
  pressurePolicyFromEnv,
  readMemoryPressure,
  readMemorySignals,
  sessionCapacity,
  reservePctFromEnv,
  unmatchedBytesFromEnv,
  sessionSlotsFromEnv,
  stopAtCritical,
  usableBytes,
  freeBytes,
} from "./memory-pressure.js";
export type { MemorySignals, PressureLevel, PressurePolicy, PressureSampler } from "./memory-pressure.js";
export { DEFAULT_STEP_TABLE, headroomCapacity, headroomStep, heavyBudget, RAMP_MS, sessionHeadroomCapacity } from "./headroom.js";
export { defaultHeadroomSampler, levelView } from "./headroom-sampler.js";
export type { HeadroomReading, HeadroomSampler } from "./headroom-sampler.js";
export type { HeadroomState, StepBand, StepTable } from "./headroom.js";
export { acquireLease, acquireSessionLease, tryAcquireLease, leaseStatus, defaultLeaseOptions, releaseHolder } from "./lease.js";
export { createFileEngineRegistry } from "./engine-registry.js";
export type { FileEngineRegistryOptions } from "./engine-registry.js";
export { jsonlSink, leaseEventSink, EVENTS_FILE } from "./lease-events.js";
export { readEventWindow, computeQueueStats, formatQueueStats } from "./lease-stats.js";
export { StatsCache } from "./lease-stats.js";
export type { QueueStats, QueueSummary } from "./lease-stats.js";
export { isHeavyCommand } from "./lease-hook.js";
export type { CpuTicks, HolderInfo, HolderMeta, LeaseEvent, LeaseHandle, LeaseOptions, LeasePriority, LeaseRefusal, LeaseStatus, SessionMeta, WaitingTicket } from "./lease.js";
export { createMain } from "./create-main.js";
export type { ConfigFactory, MainOptions } from "./create-main.js";

// YAML config
export { loadYamlConfig, resolveYamlPaths } from "./yaml-loader.js";
export type { LoadYamlConfigOptions } from "./yaml-loader.js";
export { deriveHooks, buildClaimCommand } from "./yaml-hooks.js";
export type { DeriveHooksDeps } from "./yaml-hooks.js";
export { deriveWorktreeHooks } from "./worktree-hooks.js";
export type { DeriveWorktreeHooksOptions, WorktreeHooks } from "./worktree-hooks.js";
export { resolveRepoSettings, allAppendableFiles, unknownRepoKeys } from "./repo-settings.js";
export type { ResolvedRepoSettings } from "./repo-settings.js";
export {
  resolveModelEffort,
  modelEffortArgs,
  extraDirsArgs,
  modelEffortInputs,
  perIssueSpawnArgs,
  EFFORT_LADDER,
  DEFAULT_MODEL,
  DEFAULT_EFFORT,
} from "./model-effort.js";
export type { Effort, Complexity, ModelEffortInputs, ResolvedModelEffort } from "./model-effort.js";
export { isModeNode, isCommandNode, isManualGate, manualGateLabel, cutoverReason, MODE_NODE_KINDS } from "./mode-node.js";
export type { ModeNodeKind } from "./mode-node.js";
export { renderPlanPreview } from "./plan-preview.js";
export type { PlanPreviewConfig } from "./plan-preview.js";
export { interpolate } from "./interpolate.js";
export type {
  YamlConfig,
  HooksOverride,
  YamlSummaryColumn,
  YamlSummary,
  YamlPostSessionCheck,
  YamlIssue,
  SequentialPathConfig,
  SequentialDomainConfig,
  AppendableFileSpec,
  RepoConfig,
} from "./yaml-types.js";

// Journal-aware merge driver (issue #37)
export {
  getNestedArray,
  setNestedArray,
  extractJsonObjects,
  parseConflictSections,
  mergeJsonArrays,
  mergeJsonDocuments,
  resolveConflict,
} from "./merge-appendable.js";
export type { AppendableFileConfig } from "./merge-appendable.js";
export { parseMergeAppendableArgs, runMergeDriver, runResolve } from "./cli-merge-appendable.js";
export type {
  MergeDriverArgs,
  ResolveArgs,
  MergeAppendableArgs,
  RunMergeDriverDeps,
  RunResolveDeps,
} from "./cli-merge-appendable.js";

// Sequential-number coordination (issue #25)
export {
  InMemoryCounterStore,
  FileCounterStore,
} from "./counter-store.js";
export type { CounterStore, FileCounterStoreOptions } from "./counter-store.js";
export { seedFromGit } from "./seed-from-git.js";
export type { SeedFromGitDeps, SeedFromGitOptions } from "./seed-from-git.js";
export { parseClaimArgs, runClaim } from "./cli-claim.js";
export type { ClaimArgs, ClaimResult, RunClaimOptions } from "./cli-claim.js";

// Decompose
export { decompose } from "./decompose.js";
export type { DecomposeInput, DecomposeResult, DecomposedIssue, DecomposeDeps } from "./decompose-types.js";

// Upstream context
export { gatherUpstreamContext } from "./upstream-context.js";
export type { UpstreamContextDeps } from "./upstream-context.js";

// Issue comments
export { postRunSummaryComments } from "./issue-comments.js";
export type { IssueCommentConfig, IssueCommentDeps } from "./issue-comments.js";

// Label sync
export { createLabelSyncHandler } from "./label-sync.js";
export type { LabelSyncHandlerConfig, LabelSyncDeps } from "./label-sync.js";

// Dashboard
export { createDashboardServer } from "./dashboard.js";
export type { DashboardDeps, DashboardOptions, DashboardHandle } from "./dashboard-types.js";
export { renderDashboardHtml } from "./dashboard-html.js";

// GitHub integration
export { addIssueLabel, removeIssueLabel, postIssueComment, ensureLabelExists } from "./github.js";
export type { GitHubDeps, LabelOptions } from "./github.js";
