// Engine
export { Orchestrator, cleanUpMergedIssues } from "./engine.js";
export { validateConfig } from "./schema.js";
export { computeWaves } from "./dag.js";
export { parseArgs } from "./cli.js";
// Topological-sort core — to be shared with ship-dag's planner (C2b) so the two won't drift.
export { readySet, layeredTopoSort } from "./topo.js";
// Composite issue identity (the ref rules both planners key on).
export { refOf, normalizeDep, repoOfRef, compareRef, compareRefString, encodeRefForFilename, decodeRefFromFilename, } from "./ref.js";
// Stores
export { FileStatusStore, FileMetadataStore, InMemoryStatusStore, InMemoryMetadataStore, FileDeathStore, InMemoryDeathStore } from "./status.js";
// Logging & display
export { consoleLogger, createSilentLogger, colors } from "./log.js";
export { createPrintSummary } from "./summary.js";
// Process management
export { ProcessPool } from "./process-pool.js";
export { createCapacityGovernor } from "./capacity-governor.js";
export { StallMonitor } from "./stall-monitor.js";
// Watch
export { startWatch, renderDashboard, readLastLogLine } from "./watch.js";
// PR & merge
export { extractPrUrl, extractPrUrlCandidates, repoOfPrUrl } from "./pr-tracker.js";
export { mergePrs } from "./merge.js";
// History & reports
export { writeRunRecord, listRuns } from "./run-history.js";
export { getDependencyFiles } from "./dependency-files.js";
export { generateReport, formatReport } from "./report.js";
// Process runner & main factory
export { createRealProcessRunner } from "./real-process-runner.js";
export { authBanner, claudeExecOptions, claudeSessionEnv, usesApiKeyBilling, API_CREDENTIAL_ENV_VARS, USE_API_KEY_ENV_VAR, } from "./claude-env.js";
export { applyPressureOverride, cachedPressureSampler, defaultPressureSampler, heavyCapacity, leaseDirectory, pressurePolicyFromEnv, readMemoryPressure, readMemorySignals, sessionCapacity, reservePctFromEnv, unmatchedBytesFromEnv, sessionSlotsFromEnv, stopAtCritical, usableBytes, freeBytes, } from "./memory-pressure.js";
export { DEFAULT_STEP_TABLE, headroomCapacity, headroomStep, heavyBudget, RAMP_MS, sessionHeadroomCapacity } from "./headroom.js";
export { defaultHeadroomSampler, levelView } from "./headroom-sampler.js";
export { acquireLease, acquireSessionLease, tryAcquireLease, leaseStatus, defaultLeaseOptions, releaseHolder } from "./lease.js";
export { createFileEngineRegistry } from "./engine-registry.js";
export { jsonlSink, leaseEventSink, EVENTS_FILE } from "./lease-events.js";
export { readEventWindow, computeQueueStats, formatQueueStats } from "./lease-stats.js";
export { StatsCache } from "./lease-stats.js";
export { isHeavyCommand } from "./lease-hook.js";
export { createMain } from "./create-main.js";
// YAML config
export { loadYamlConfig, resolveYamlPaths } from "./yaml-loader.js";
export { deriveHooks, buildClaimCommand } from "./yaml-hooks.js";
export { deriveWorktreeHooks } from "./worktree-hooks.js";
export { resolveRepoSettings, allAppendableFiles, unknownRepoKeys } from "./repo-settings.js";
export { resolveModelEffort, modelEffortArgs, extraDirsArgs, modelEffortInputs, perIssueSpawnArgs, EFFORT_LADDER, DEFAULT_MODEL, DEFAULT_EFFORT, } from "./model-effort.js";
export { isModeNode, isCommandNode, isManualGate, manualGateLabel, cutoverReason, MODE_NODE_KINDS } from "./mode-node.js";
export { renderPlanPreview } from "./plan-preview.js";
export { interpolate } from "./interpolate.js";
// Journal-aware merge driver (issue #37)
export { getNestedArray, setNestedArray, extractJsonObjects, parseConflictSections, mergeJsonArrays, mergeJsonDocuments, resolveConflict, } from "./merge-appendable.js";
export { parseMergeAppendableArgs, runMergeDriver, runResolve } from "./cli-merge-appendable.js";
// Sequential-number coordination (issue #25)
export { InMemoryCounterStore, FileCounterStore, } from "./counter-store.js";
export { seedFromGit } from "./seed-from-git.js";
export { parseClaimArgs, runClaim } from "./cli-claim.js";
// Decompose
export { decompose } from "./decompose.js";
// Upstream context
export { gatherUpstreamContext } from "./upstream-context.js";
// Issue comments
export { postRunSummaryComments } from "./issue-comments.js";
// Label sync
export { createLabelSyncHandler } from "./label-sync.js";
// Dashboard
export { createDashboardServer } from "./dashboard.js";
export { renderDashboardHtml } from "./dashboard-html.js";
// GitHub integration
export { addIssueLabel, removeIssueLabel, postIssueComment, ensureLabelExists } from "./github.js";
//# sourceMappingURL=index.js.map