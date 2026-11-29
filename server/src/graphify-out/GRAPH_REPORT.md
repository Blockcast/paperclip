# Graph Report - src  (2026-11-29)

## Corpus Check
- 1459 files · ~4,241,289 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 18459 nodes · 45913 edges · 592 communities (519 shown, 73 omitted from the detail section)
- Extraction: 97% EXTRACTED · 3% INFERRED · 0% AMBIGUOUS · INFERRED: 1229 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `3e52b540`
- Generator: graphify 0.9.62 via graphify-reindex.sh (AST-only `--force` rebuild, no LLM)
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- heartbeat.ts
- services/issues.ts
- company-portability.ts
- errorHandler
- costs-service.test.ts
- forbidden
- issueRoutes
- gc-flags-metrics.ts
- services/company-skills.ts
- services/pipelines.ts
- routes/issues.ts
- services/built-in-agents.ts
- issue-dependency-wakeups-routes.test.ts
- workspace-runtime.ts
- services/plugin-loader.ts
- github-webhook.ts
- routes/pipelines.ts
- cleanup-heartbeat-test-state.ts
- k8s-job-liveness.ts
- issue-rewake-throttle.ts
- services/tool-gateway.ts
- services/tool-access.ts
- routes/access.ts
- executeRun
- plugin-tool-dispatcher.ts
- heartbeatService
- productivity-review.ts
- services/teams-catalog.ts
- plugins.ts
- environment-config.ts
- evidence-gate.ts
- middleware/auth.ts
- cloud-upstreams.test.ts
- toolAccessService
- registry.ts
- tool-access-policy.ts
- recovery/index.ts
- services/attention.ts
- cases.ts
- board-claim.ts
- recoveryService
- environment-custom-images.ts
- feedback.ts
- metrics.ts
- workspace-file-resources.ts
- openapi.ts
- skills-catalog.ts
- github-app-auth.ts
- services/routines.ts
- agent-adapter-validation-routes.test.ts
- effective-run-config-fingerprints.ts
- readNonEmptyString
- penstock-availability-gate.ts
- authorization.ts
- routes/approvals.ts
- execution-workspace-cleanup.ts
- tool-gateway.test.ts
- reapOrphanedRuns
- issue-agent-mutation-ownership-routes.test.ts
- redaction.ts
- adapters.ts
- conflict
- services/execution-workspaces.ts
- services/issue-tree-control.ts
- better-auth.ts
- environment-runtime.ts
- storage/types.ts
- issue-attachment-routes.test.ts
- createPluginJobScheduler
- plugin-database.ts
- local-service-supervisor.ts
- services/projects.ts
- org-chart-svg.ts
- environment-run-orchestrator.ts
- issue-thread-interactions.ts
- plugin-host-services.ts
- run-liveness.ts
- services/cloud-upstreams.ts
- agentService
- company-search.ts
- task-watchdogs.ts
- git-worktree-ownership.ts
- services/smoke-lab.ts
- workspace-runtime.test.ts
- heartbeat-process-recovery.test.ts
- worktree-config.ts
- index.ts
- pluginManagedRoutineService
- environment-custom-image-terminal-ws.ts
- plugin-routes-authz.test.ts
- ensureRegistry
- config.ts
- listBlockedInboxIssues
- recovery/service.ts
- agent-instructions.ts
- issue-checkout-status.ts
- hot-restart.ts
- process-crash-guard.ts
- productivity-review-service.test.ts
- aws-secrets-manager-provider.ts
- issue-comment-reopen-routes.test.ts
- pipelines-aggregation.ts
- plugin-environment-driver.ts
- execution-workspace-policy.ts
- plugin-runtime-sandbox.ts
- plugin-worker-manager.ts
- sweep-wake-preflight.ts
- issue-execution-policy-routes.test.ts
- tool-access-service.test.ts
- budgetService
- external-objects.ts
- environment-routes.test.ts
- services/dashboard.ts
- identifier-allocator.ts
- issue-execution-policy.ts
- scrape-metrics-collector.ts
- ui-branding.ts
- agent-cross-tenant-authz-routes.test.ts
- agent-permissions-routes.test.ts
- heartbeat-workspace-branch-containment.test.ts
- services/index.ts
- company-artifacts.ts
- productivityReviewService
- plugin-config-masking.ts
- pluginLifecycleManager
- api-compression.ts
- github-review-gate-authority.ts
- live-events-ws.ts
- normalizeIssueExecutionPolicy
- source-trust.ts
- issue-continuation-summary.ts
- run-log-store.ts
- github-status-delivery-outbox.ts
- opencode-k8s-seed-transport.test.ts
- utils.ts
- server-info.ts
- low-trust-red-team-routes.test.ts
- PluginWorkerManager
- issue-pull-requests.ts
- issues-service.test.ts
- getMetricsRegistry
- trust-preset-resolver.ts
- agent-skills-routes.test.ts
- issues-goal-context-routes.test.ts
- accessService
- logger
- heartbeat-run-runtime-status.ts
- ensurePersistedExecutionWorkspaceAvailable
- synthetic-ssh-probe.ts
- environment-custom-image-terminal-ws.test.ts
- issue-efficiency.ts
- issueService
- successful-run-handoff.ts
- companies-route-cross-company-authz.test.ts
- version.ts
- human-gated-ageing.ts
- environmentCustomImageTerminalConnectionRegistry
- worker-tier-proxy.ts
- agent-start-lock.ts
- routes/agents.ts
- pr-comment-review-gate.ts
- pr-review-state-reconciler.ts
- recovery-observability.ts
- asNumber
- db-retry.ts
- authorizationService
- human-gated-ageing-digest.ts
- ensureHumanRoleDefaultGrants
- unregisterServerAdapter
- ac-policy-assignee-routing.ts
- company-portability-routes.test.ts
- company-issue-identity-guard.test.ts
- environment-custom-image-routes.test.ts
- github-rate-limit-sampler.ts
- plugin-metric-exposition.test.ts
- company-search-extract.ts
- plugin-dev-watcher.ts
- createToolRuntimeSupervisor
- git-checkout-identity.ts
- FakeRuntime
- human-gated-gate-revalidation.ts
- native-memory-metrics.ts
- issue-comment-cancel-routes.test.ts
- cursor-models.ts
- health.ts
- bootstrap-claim-routes.test.ts
- work-timeline.ts
- agent-invokability.ts
- pipelineService
- issue-recovery-actions.ts
- body
- issue-workspace-command-authz.test.ts
- heartbeat-pr-review-gate-replay.test.ts
- startServer
- heartbeat-stop-metadata.ts
- remote-http-endpoint-guard.ts
- run-scratch.ts
- pr-review-duplicate-issue-guard.ts
- adapter-model-refresh-routes.test.ts
- agent-instructions-routes.test.ts
- issue-feedback-routes.test.ts
- join-request-dedupe.ts
- issue-recovery-actions.test.ts
- heartbeat-run-scoped-job-liveness-dispatch.test.ts
- execution-policy-bootstrap.ts
- __resetMetricsForTest
- gbrain-client-factory.ts
- issueReferenceService
- issue-list-truncation-signal.test.ts
- agent-model-registry-validation.test.ts
- cgroup-memory-metrics.test.ts
- claude-local-execute.test.ts
- issue-document-restore-routes.test.ts
- workspace-runtime-routes-authz.test.ts
- pr-review-request-ageing.ts
- logger.ts
- dev-server-status.ts
- openapi-routes.test.ts
- heartbeat-dependency-scheduling.test.ts
- execution-allowlist.ts
- visibleIssueCondition
- dispatch-readiness.ts
- project-checkout-origin-reconciler.ts
- plugin-job-scheduler.ts
- isolation-workspace-reaper.ts
- approvals-service.test.ts
- recovery-stranded-attendance-batch.test.ts
- environment-custom-image-terminal-sessions.ts
- services/company-skill-policy.ts
- plugin-managed-agents.ts
- plugin-managed-skills.ts
- execution-workspace-per-run-isolation.test.ts
- approval-routes-idempotency.test.ts
- approval-withdraw-routes.test.ts
- company-portability.test.ts
- docker-opencode-runtime-pin.test.ts
- done-gate-durable-artifact.test.ts
- environment-selection-route-guards.test.ts
- isolation-reclaim-job.ts
- routines-routes.test.ts
- approval-gate-reconciler.ts
- stranded-blocked-issue-reconciler.ts
- buildOpenApiDocument
- routes/projects.ts
- runtime-api.ts
- pluginRegistryService
- routineService
- renderMetrics
- codex-auth-reconciliation.ts
- deriveSkillExportDirCandidates
- accepted-interaction-outcome-sweep.ts
- scheduler-lease.ts
- workspace-operation-log-store.ts
- github-api-refusal-metric.test.ts
- document-annotation-routes.test.ts
- external-object-routes.test.ts
- issue-activity-events-routes.test.ts
- isPlainRecord
- middleware/index.ts
- project-goal-telemetry-routes.test.ts
- routine-document-annotation-routes.test.ts
- agent-scope-pinned-config-keys-routes.test.ts
- ccrotate-state-hook.ts
- exportBundle
- plugin-secrets-handler.ts
- workspace-response-withholding-guard.test.ts
- workspace-reuse-refusal-class.ts
- branch-run-claims.ts
- http-metrics-transient-db-sqlstate.test.ts
- dev-runner-snapshot.test.ts
- env
- badRequest
- issue-comment-effects.ts
- invite-accept-existing-member.test.ts
- issue-closed-workspace-routes.test.ts
- project-routes-env.test.ts
- model-profile-hint.ts
- accessRoutes
- issue-repo-binding-guard.ts
- terminal-gate-reconciler.ts
- cases-routes.test.ts
- approval-enforcement-reconciler.ts
- workspace-dir-claim.ts
- agent-run-health.ts
- managed-checkout-push-guard.ts
- agent-inbox-lite.ts
- parseIssueExecutionState
- approval-payload-edit-routes.test.ts
- importBundle
- issue-park-expiry.ts
- environmentRoutes
- heartbeat-timer-suppression-park-bypass.test.ts
- summarySlotService
- agent-hires-instructions-materialize.test.ts
- cpu-profile.ts
- built-in-agent-routes.test.ts
- codex-local-execute.test.ts
- issueRecoveryActionService
- run-secret-redaction.ts
- agent-profile-change-gate-mixing.test.ts
- instrumentation.ts
- http-log-policy.ts
- issue-update-comment-wakeup-routes.test.ts
- issue-blocker-diagnostics-routes.test.ts
- managed-checkout-partial-clone.ts
- ccrotate-capacity-retry.ts
- zoned-cron.ts
- approval-budget-assertion-required.test.ts
- issue-wake-diagnostics-routes.test.ts
- builtInAgentService
- invite-rate-limit.ts
- startup-banner.ts
- plugin-event-bus.ts
- process-loss-classification.ts
- foreign-commit-notice.ts
- isolation-reclaim-self.ts
- environment-live-ssh.test.ts
- heartbeat-zombie-guard.test.ts
- process-crash-guard-exit.test.ts
- security-audit-overrides.test.ts
- pod-log-sweeper.ts
- agent-pinned-config-keys-survive-heartbeat-mock.test.ts
- agent-shell-guard.ts
- attachment-types.ts
- logActivity
- zodToOpenApiSchema
- openrouter/execute.ts
- company-export-readme.ts
- environment-capabilities-k8s.test.ts
- collectEvidence
- lifecycle-hook-command-audit.ts
- fd-class-metrics.ts
- boardAuthService
- pluginCapabilityValidator
- pen3142-live-event-transcript-scope.test.ts
- orphaned-run-terminal-result.ts
- setupEnvironmentCustomImageTerminalWebSocketServer
- setup-supertest.ts
- isPlainRecord
- strand-comment-provider-capacity.test.ts
- queued-run-age-metrics.ts
- agent-secret-bindings.ts
- readPortableCatalogProvenance
- gbrain-client-factory.test.ts
- zoned-cron-equivalence.test.ts
- pen3142-run-transcript-scope.test.ts
- approval-link-requested-by-self.test.ts
- successful-run-handoff-state.ts
- routes/routines.ts
- budgets.ts
- services/costs.ts
- cursor-local-execute.test.ts
- docker-entrypoint.test.ts
- heartbeat-issue-liveness-escalation.test.ts
- pipeline-case-outputs.ts
- buildPortableProjectWorkspaces
- issue-comment-effect-outbox-routes.test.ts
- pipelines-service.test.ts
- issue-liveness.test.ts
- approval-create-issue-link-authorization.test.ts
- pull-request-work-products.ts
- linear-webhook.test.ts
- kkroo-bundled-plugins.ts
- dev-watch-ignore.ts
- first-admin-claim.ts
- approval-link-route-equivalence.test.ts
- applyDocumentFixups
- heartbeat-hintless-transient-upstream.test.ts
- pr-review-request-ageing-producer.ts
- approval-agent-config-authz-routes.test.ts
- done-gate.ts
- heartbeat-stale-queue-invalidation.test.ts
- plugin-config-write-race.test.ts
- authorization-service.test.ts
- routine-fire-gap-metrics.test.ts
- routines-service.test.ts
- issue-comment-mention-fallback-routes.test.ts
- agent-budget-mirror-write.test.ts
- graceful-shutdown-exit.test.ts
- invite-create-route.test.ts
- invite-summary-route.test.ts
- issue-comment-unkeyed-outbox-routes.test.ts
- mcp-seed-scrub-coverage.test.ts
- stacked-pr-auto-retarget.test.ts
- access-column-projections.test.ts
- agent-hire-source-issue-authorization.test.ts
- taskWatchdogService
- issue-monitor-scheduler.test.ts
- key
- agent-live-run-routes.test.ts
- readPenstockCapacity
- chain-pass-timing.ts
- HEARTBEAT.md -- CEO Heartbeat Checklist
- task-watchdog-scope.ts
- heartbeat-workspace-finalize-branch.test.ts
- createToolGatewayService
- services/runtime-prompt.ts
- docker-onboard-smoke-contract.test.ts
- gemini-local-execute.test.ts
- approval-payload-title-guard.test.ts
- openclaw-invite-prompt-route.test.ts
- workspace-dir-claims.ts
- documentAnnotationService
- sandbox-provider-runtime.ts
- Ally — Consolidated PR Review
- paperclip-skill-utils.test.ts
- values
- issue-runtime-service-command-masking.test.ts
- issue-list-assignee-filter-routes.test.ts
- isolation-reclaim-job-port.ts
- heartbeat-cancelled-monitor-recovery.test.ts
- live-events.ts
- ccrotate-plugin-retirement.test.ts
- environment-test-harness.test.ts
- human-gated-gate-revalidation-wiring.test.ts
- file
- blocked-inbox-count-list-parity.test.ts
- collectClassifierInput
- issue-monitor-convergence-guard.test.ts
- ac-policy-sweep.ts
- scrape-metrics-collector.test.ts
- app.ts
- issue-tree-hold-metrics.ts
- github-fetch.ts
- README.md
- server-package-build-script.test.ts
- tar-security-override.test.ts
- environment-run-orchestrator.test.ts
- heartbeat-reviewer-evidence-live-head.test.ts
- extractEnforcementAssertions
- unprocessable
- pr-review-state-reconciler.test.ts
- issue-stale-execution-lock-routes.test.ts
- plugin-manifest-validator.ts
- plugin-state-store.ts
- event-loop-stall-log.ts
- embedded-postgres.ts
- approval-enforcement-reconciler.test.ts
- heartbeat-post-terminal-run-event.test.ts
- PluginWorkerHandle
- issue-monitor-queue-lock.ts
- routes/decision-training.ts
- Ally — Consolidated PR Review
- human-gated-gate-revalidation-backfill.test.ts
- startup-filesystem-io.test.ts
- chain
- ceo/AGENTS.md
- EnvironmentCustomImageSshShell
- penstock-availability-gate.test.ts
- Ally — Consolidated PR Review
- companySkillService
- live-events-ws.test.ts
- pod-failure-label-corpus.test.ts
- issue-telemetry-routes.test.ts
- renderYamlBlock
- workspaceFileResourceService
- plugin-worker-invocation-scope.cjs
- billing-classification.ts
- pipeline-stage-workspace-runtime-authz.test.ts
- heartbeat-run-summary.ts
- startup-dispatch-isolation.test.ts
- reflection-coach/AGENTS.md
- Recent agent reflection sweep
- summarizer/AGENTS.md
- Refresh stale summary slots
- metrics-route-no-db.test.ts
- reviewer-wake-outcome-log-fields.test.ts
- SOUL.md -- CEO Persona
- Wake Pre-flight (do this FIRST when woken)
- app-plugin-takeover-resync.test.ts
- authz-existence-oracle-guard.test.ts
- plugin-worker-delayed.cjs
- plugin-worker-terminated.cjs
- unclaimable-queued-run-reap-postgres.test.ts
- readNonEmptyString
- recovery-candidate-phase-timer-coverage.test.ts
- default/AGENTS.md
- recovery-pause-hold-guard-call-shape.test.ts
- express.d.ts
- TOOLS.md
- fetchIssueSearchData
- approval-gate-already-terminal.test.ts
- heartbeat-accepted-plan-workspace-refresh.test.ts
- scrape-metrics-routine-fire-gap-work.test.ts
- syncPipelineStageAutomation
- ws-upgrade-url-log-guard.test.ts
- activityService
- inspectExecutionWorkspaceBranchForReconcile
- workspace-runtime-read-model.ts
- execution-workspaces-service.test.ts
- plugin-orchestration-apis.test.ts
- plan-review-context.ts
- workspace-dir-claims-route.test.ts
- readProjectWorkspaceRuntimeConfig
- heartbeat-quota-recovery-wake-scope.test.ts
- pause-hold-guard.ts
- agents-service-secret-bindings.test.ts
- heartbeat-preferred-workspace-fail-loud.test.ts
- heartbeat-worktree-suppression.test.ts
- recovery-chain-pass-timing-wiring.test.ts
- linear-auth.ts
- off-cpu-sampler.ts
- feedback-service.test.ts
- issue-approvals-link-coverage-read-boundary.test.ts
- pen4902-heartbeat-runs-route-params.test.ts
- workspace-operation-secret-scrub.test.ts
- routine-pipeline-workspace-command-authz.test.ts
- healthz-probe-route.test.ts
- orphan-reap-per-run-sub-stage-audit.test.ts
- documents.ts
- github-webhook-dedicated-pool.test.ts
- plugin-webhook-not-ready-retryable.test.ts
- SandboxProvider
- environment-probe-k8s.test.ts
- buildLocalUpstreamExportBundle
- database-backup-health.ts
- classifyTaskWatchdogSubtree
- heartbeat-ccrotate-capacity-retry.test.ts
- skills-catalog-service.test.ts
- db-inherited-timeout-metric.test.ts
- heartbeat-worker-crash-marking.test.ts
- pr-review-issue-scope-locks.test.ts
- approval-list-pagination.test.ts
- budgets-service.test.ts
- company-skills-catalog-service.test.ts
- issue-watchdogs-routes.test.ts
- file-resources.test.ts
- issue-monitor-convergence-message.test.ts
- company-search-service.test.ts
- approval-enforcement-executor.test.ts
- task-watchdogs-scheduler.test.ts
- responsible-user-denial-run-outcomes.ts
- upsertIssueWatchdogForIssue
- instance-settings-routes.test.ts
- issue-assigned-backlog-contract-routes.test.ts
- recovery-manual-resolution-guidance-sites.test.ts
- work-product-external-id-write-canonicalization.test.ts
- TerminalWsSocket
- OAuthMintBearer
- attention-service.test.ts
- issue-adoption-execution-agent-name-key.test.ts
- issue-blocked-by-update-routes.test.ts
- issue-checkout-routine-lock-conflict.test.ts
- issue-detail-workspace-runtime-withholding.test.ts
- logger-tz.test.ts
- ccrotate-target.ts
- handBackOneCandidate
- issue-goal-fallback.ts
- readAutomationExecutionContext
- heartbeat-result-json-write-path-audit.test.ts
- monitor-clear-activity-defer-publish.test.ts
- external-wait-doc-contract.test.ts
- plugin-worker-stdin-closed.cjs

## God Nodes (most connected - your core abstractions)
1. `heartbeatService()` - 645 edges
2. `issueRoutes()` - 390 edges
3. `unprocessable()` - 383 edges
4. `notFound()` - 342 edges
5. `issueService()` - 289 edges
6. `logActivity()` - 268 edges
7. `recoveryService()` - 262 edges
8. `executeRun()` - 250 edges
9. `parseObject` - 198 edges
10. `agentRoutes()` - 197 edges

## Surprising Connections (you probably didn't know these)
- `captureLiveEvents()` --calls--> `subscribeCompanyLiveEvents()`  [EXTRACTED]
  __tests__/activity-log-transactional-publish.test.ts → services/live-events.ts
- `createApp()` --indirect_call--> `errorHandler()`  [INFERRED]
  __tests__/adapter-routes-authz.test.ts → middleware/error-handler.ts
- `createApp()` --indirect_call--> `errorHandler()`  [INFERRED]
  __tests__/adapter-routes.test.ts → middleware/error-handler.ts
- `createApp()` --indirect_call--> `errorHandler()`  [INFERRED]
  __tests__/agent-auth-middleware.test.ts → middleware/error-handler.ts
- `createApp()` --indirect_call--> `errorHandler()`  [INFERRED]
  __tests__/agent-budget-mirror-write.test.ts → middleware/error-handler.ts

## Import Cycles
- 2-file cycle: `services/issues.ts -> services/task-watchdogs.ts -> services/issues.ts`

## Communities (592 total, 73 omitted from the detail section)

### Community 0 - "heartbeat.ts"
Cohesion: 0.01
Nodes (298): appendWithByteCap, wakeRequestTargetsIssueCondition(), jitterTransientRetryFloor(), createEffectiveRunConfigFingerprints(), createEffectiveRunConfigSubcategoryFingerprints(), githubHasReviewerEvidenceForPr(), AcceptedPlanWakeRoutingDecision, ACTIVE_RUN_LOG_RUNTIME_STATUS_REFRESH_INTERVAL_MS (+290 more)

### Community 1 - "services/issues.ts"
Cohesion: 0.02
Nodes (145): STATEMENT_TIMEOUT_SQLSTATE, ParsedExecutionWorkspaceMode, getDefaultCompanyGoal(), GoalReader, ACCEPTED_PLAN_DECOMPOSITION_FINGERPRINT_CHILD_METADATA_KEYS, AcceptedPlanDecompositionInput, AcceptedPlanDocumentInteraction, ALL_ISSUE_STATUSES (+137 more)

### Community 2 - "company-portability.ts"
Cohesion: 0.05
Nodes (52): ADAPTER_DEFAULT_RULES_BY_TYPE, AgentLike, appendCodexImportArg(), applyImportAdapterRunDefaults(), asInteger(), buildLegacyRoutineTriggerFromRecurrence(), collectSelectedExportSlugs(), COMPANY_LOGO_CONTENT_TYPE_EXTENSIONS (+44 more)

### Community 3 - "errorHandler"
Cohesion: 0.02
Nodes (67): attachErrorContext(), ErrorContext, errorHandler(), getPaperclipDb(), isRedactedSkillPolicyDenial(), recordResponsibleUserDenialFromHttpError(), shouldExposeTrustedCloudTenantImportError(), noteTransientDbResponse() (+59 more)

### Community 4 - "costs-service.test.ts"
Cohesion: 0.13
Nodes (14): createApp(), createAppWithActor(), loadCostParsers(), makeDb(), mockAccessService, mockAgentService, mockBudgetService, mockCompanyService (+6 more)

### Community 5 - "forbidden"
Cohesion: 0.03
Nodes (139): forbidden(), unauthorized(), validate(), assertCanGenerateOpenClawInvitePrompt(), assertCompanyPermission(), agentImageBumpRoutes(), bumpAgentImageSchema, assertBoardCanManageAgentsForCompany() (+131 more)

### Community 6 - "issueRoutes"
Cohesion: 0.02
Nodes (139): actorMatchesExecutionParticipant(), applyCreateIssueStatusDefault(), authenticatedActorResponsibleUserId(), buildCreateIssueActivityStatusDetails(), buildExecutionStageWakeContext(), buildExecutionStageWakeup(), captureUnrecognizedInteractionPayloadKeys(), classifyIssueMentionWake() (+131 more)

### Community 7 - "gc-flags-metrics.ts"
Cohesion: 0.05
Nodes (58): GC_CYCLES_METRIC, GC_FLAG_BITS, GC_FLAGS_NONE, GC_KIND_UNKNOWN, GC_KINDS, GcCycleClassCount, GcCycleWindow, GcEntryDetail (+50 more)

### Community 8 - "services/company-skills.ts"
Cohesion: 0.03
Nodes (119): skillImportPolicyResource(), ALLOWED_SKILL_TEST_TEMPLATE_PLACEHOLDERS, assertImportedSkillSourceAllowed(), assertNoSymlinksInLocalTree(), assertVersionMatchesSkill(), buildHarnessIssueDescription(), buildInventoryContentHash(), buildMissingLocalSourceMarker() (+111 more)

### Community 9 - "services/pipelines.ts"
Cohesion: 0.05
Nodes (82): PIPELINE_STAGE_EXIT_CANCELLATION_REASON, actorOwnsLease(), addFormVariablesForStage(), adjustParentCounts(), assertActorCanApproveStageExit(), assertCaseKey(), assertJsonSize(), assertLatestReviewApprovalStillCurrent() (+74 more)

### Community 10 - "routes/issues.ts"
Cohesion: 0.02
Nodes (146): ACTIVE_REVIEW_APPROVAL_STATUSES, ActivityExecutionParticipant, activityExecutionParticipantKey(), ActivityIssueRelationSummary, attachmentArtifactMetadataInputSchema, AutoApprovalIssueMissingError, blockerDiagnosticLabel(), buildAttachmentContentPath() (+138 more)

### Community 11 - "services/built-in-agents.ts"
Cohesion: 0.04
Nodes (53): BUILT_IN_AGENT_METADATA_KEY, BuiltInAgentMarker, isPlainRecord(), normalizeFeatureKeys(), readBuiltInAgentMarker(), withBuiltInAgentMarker(), BUILT_IN_AGENT_DEFAULT_GRANTS, BUILT_INS_DIR (+45 more)

### Community 12 - "issue-dependency-wakeups-routes.test.ts"
Cohesion: 0.20
Nodes (10): createApp(), mockDb, mockFindExistingIssueBlockersResolvedWake, mockIssueService, mockListBlockedDependentIssueIds, mockRecomputeBlockedIssuesStatusIfReady, mockTx, mockTxInsertValues (+2 more)

### Community 13 - "workspace-runtime.ts"
Cohesion: 0.03
Nodes (115): ExecutionWorkspaceTeardownTrigger, applyIssueIdentifierToBranchName(), applyRunScopeToBranchName(), assertDirtyQuarantineRuntimeServicesStopped(), assertServerGitDoesNotPublish(), branchIncoherenceValidationFailure(), buildDirtyQuarantineRescueBranch(), buildWorkspaceTemplateData() (+107 more)

### Community 14 - "services/plugin-loader.ts"
Cohesion: 0.02
Nodes (111): BUNDLED_PLUGIN_PACKAGES, isIsolatedSdkPluginPackage(), ISOLATED_SDK_PLUGIN_PACKAGES, isolatedPluginsRoot(), resolveDefaultInstallDir(), sanitizePackageNameForPath(), ActivationLatchClassification, ADAPTER_ENV_PASSTHROUGH (+103 more)

### Community 15 - "github-webhook.ts"
Cohesion: 0.02
Nodes (201): acquirePrReviewerWakeSlot(), ACTIVE_PR_REVIEWER_RUN_STATUSES, attemptPrReviewerWake(), AUTHOR_DELIVERY_SCOPED_WAKE_REASONS, backLinkAbsoluteUrl(), bodyReRaisesPriorFinding(), buildDependabotAlertIssueBody(), buildDependabotRefireComment() (+193 more)

### Community 16 - "routes/pipelines.ts"
Cohesion: 0.04
Nodes (93): acknowledgeDriftSchema, activityActorForPipelineRoute(), actorForMutation(), assertCaseAccess(), assertCurrentStageAutomationTargetWriteAccess(), assertNoAgentStageConfigCommandMutation(), assertNoAgentStageConfigWorkspaceRuntimeMutation(), assertPipelineAccess() (+85 more)

### Community 17 - "cleanup-heartbeat-test-state.ts"
Cohesion: 0.03
Nodes (23): runningProcesses, STARVATION_ABSOLUTE_ESCALATION_MS, STARVATION_FULL_ESCALATION_MS, mockAdapterExecute, getRunStatus(), mockAdapterExecute, waitForStatus(), mockAdapterExecute (+15 more)

### Community 18 - "k8s-job-liveness.ts"
Cohesion: 0.03
Nodes (81): applyImageBumpToAgent(), ApplyResult, bumpAgentImagesForCompany(), BumpBatchSummary, ELIGIBLE_ADAPTER_TYPES, EligibleAgent, EXECUTING_RUN_STATUSES, isAgentExecuting() (+73 more)

### Community 19 - "issue-rewake-throttle.ts"
Cohesion: 0.11
Nodes (22): computeIssueRewakeCooldownMs(), evaluateIssueRewakeThrottle(), isIssueRewakeNewInputActivity(), isIssueRewakeProgressActivity(), ISSUE_COMMENT_ADDED_ACTION, ISSUE_NEW_INPUT_ACTIVITY_ACTION_SET, ISSUE_NEW_INPUT_ACTIVITY_ACTIONS, ISSUE_PROGRESS_ACTIVITY_ACTION_SET (+14 more)

### Community 20 - "services/tool-gateway.ts"
Cohesion: 0.05
Nodes (45): looksLikeJsonRpcMessage(), MCP_HTTP_ACCEPT, mcpHttpRequestHeaders(), parseMcpHttpResponseBody(), AgentToolDescriptor, ACTIVE_GATEWAY_RUN_STATUSES, approvalSnapshotsMatch(), buildHumanizedActionPreview() (+37 more)

### Community 21 - "services/tool-access.ts"
Cohesion: 0.05
Nodes (58): ACTIVE_BROKER_RUN_STATUSES, activityLogActionToLifecycleType(), actorBinding(), ActorInfo, APPROVED_STDIO_TEMPLATES, assertClass3ToolCredentialRefAllowed(), assertSameOAuthActor(), buildProfileDetails() (+50 more)

### Community 22 - "routes/access.ts"
Cohesion: 0.04
Nodes (76): createCompanyInviteForCompany(), addCompanyMemberRemovalAccess(), agentJoinGrantsFromDefaults(), assertCanManageCompanyMember(), AvailableSkill, buildJoinDefaultsPayloadForAccept(), buildOnboardingConnectionCandidates(), buildOnboardingDiscoveryDiagnostics() (+68 more)

### Community 23 - "executeRun"
Cohesion: 0.03
Nodes (124): getServerAdapter(), listAdapterModelProfiles(), isWorkspaceLessFallbackWorkspaceDir(), resolveAgentEmptyWorkspaceSourceDir(), resolveDefaultAgentWorkspaceDir(), agentScopeOnlyConfigKeyOverrides(), applyAgentGitIdentityToRuntimeConfig(), applyPersistedExecutionWorkspaceConfig() (+116 more)

### Community 24 - "plugin-tool-dispatcher.ts"
Cohesion: 0.06
Nodes (16): PluginRouteToolDeps, createPluginToolDispatcher(), handlePluginEnabled(), registerFromDb(), PluginToolDispatcher, PluginToolDispatcherOptions, createPluginToolRegistry(), addTool() (+8 more)

### Community 25 - "heartbeatService"
Cohesion: 0.02
Nodes (267): parseObject, describeDbError(), findPgError(), isDbError(), runWithTransientDbRetry(), publishPluginDomainEvent(), shouldCancelRunsForNonInvokableAgent(), markAgentStartLockPhase() (+259 more)

### Community 26 - "productivity-review.ts"
Cohesion: 0.03
Nodes (89): ACTIVE_RUN_STATUSES, AgentRow, APPROVAL_GATE_SUPPRESSION_STATUSES, ApprovalGatedSuppression, buildThresholds(), DbOrTx, DEFAULT_HEARTBEAT_SCHEDULER_INTERVAL_MS, DEFAULT_PRODUCTIVITY_REVIEW_APPROVAL_GATE_MAX_AGE_MS (+81 more)

### Community 27 - "services/teams-catalog.ts"
Cohesion: 0.05
Nodes (58): buildPortabilityInput(), CatalogManifestFile, catalogManifestPath, catalogPackageRootCandidates, catalogProvenance(), CatalogTargetManagerReference, CatalogTeamActorContext, CatalogTeamFileDetail (+50 more)

### Community 28 - "plugins.ts"
Cohesion: 0.03
Nodes (66): AvailableBundledPlugin, bundledPluginMetadata(), __dirname, discoverBundledPlugins(), DiscoveredBundledPlugin, EXPERIMENTAL_BUNDLED_PLUGIN_PACKAGE_NAMES, fileExists(), findPackageJsonFiles() (+58 more)

### Community 29 - "environment-config.ts"
Cohesion: 0.15
Nodes (31): collectEnvironmentSecretRefs(), createEnvironmentSecret(), fakeSandboxEnvironmentConfigSchema, getSandboxProvider(), getSandboxProviderConfigSchema(), normalizeEnvironmentConfig(), normalizeEnvironmentConfigForPersistence(), normalizeEnvironmentConfigForProbe() (+23 more)

### Community 30 - "evidence-gate.ts"
Cohesion: 0.06
Nodes (54): ALL_SHAPES, BLOCKABLE_TRUTH_SHAPES, buildAgentEvidenceText(), countDoneWhenBullets(), CriteriaSection, detectAll(), detectChecklistDoneWhen(), detectCiGreen() (+46 more)

### Community 31 - "middleware/auth.ts"
Cohesion: 0.06
Nodes (36): BetterAuthSessionResult, actorMiddleware(), ActorMiddlewareOptions, auditAgentJwtMissingResponsibleUser(), auditAgentJwtRunHeaderMismatch(), auditAgentKeyMissingResponsibleUser(), cloudTenantCompanyId(), constantTimeStringEqual() (+28 more)

### Community 32 - "cloud-upstreams.test.ts"
Cohesion: 0.18
Nodes (9): fetchWithTimeout(), parseRemoteResponse(), postJson(), proofHeaders(), remoteGet(), remotePost(), safeParseJson(), sealCloudUpstreamCredential() (+1 more)

### Community 33 - "toolAccessService"
Cohesion: 0.04
Nodes (129): HttpError, asRecord(), builtInStdioTemplate(), googleSheetsAllowedSpreadsheetIds(), isGoogleSheetsConnectionConfig(), normalizeGoogleSheetsConnectionConfig(), normalizeToolDescriptor(), readStdioTemplateId() (+121 more)

### Community 34 - "registry.ts"
Cohesion: 0.04
Nodes (61): BUILTIN_ADAPTER_TYPES, acpxLocalAdapter, adapterAcceptsModelForConfig(), adapterModelRegistryIsClosed(), adaptersByType, buildCursorRuntimeCommandSpec(), buildNpmRuntimeCommandSpec(), builtinFallbacks (+53 more)

### Community 35 - "tool-access-policy.ts"
Cohesion: 0.06
Nodes (72): argumentConditionMatches(), argumentFiltersMatch(), assertGenericPolicyType(), assertSupportedGenericPolicyShape(), assertSupportedPolicyConditions(), asToolRiskLevel(), auditOutcome(), boolCondition() (+64 more)

### Community 36 - "recovery/index.ts"
Cohesion: 0.04
Nodes (106): listIssueBlockedInboxAttentionMap(), addAgentChainCandidates(), addOwnerCandidate(), classifyIssueGraphLiveness(), blockedFindingForLeaf(), blockedWithoutBlockersFinding(), firstBlockedChainFinding(), hasAnyBlockerEdge() (+98 more)

### Community 37 - "services/attention.ts"
Cohesion: 0.07
Nodes (50): activeDismissalState(), approvalDetail(), approvalTitle(), ATTENTION_SOURCE_KINDS, AttentionListOptions, attentionService(), betterDuplicate(), blockingIssueMap() (+42 more)

### Community 38 - "cases.ts"
Cohesion: 0.07
Nodes (51): normalizeContentType(), annotationActorInput(), assertCaseAccess(), assertCasesEnabled(), assertLabelsBelongToCompany(), assertParentCaseBelongsToCompany(), assertProjectBelongsToCompany(), autoLinkRunIssue() (+43 more)

### Community 39 - "board-claim.ts"
Cohesion: 0.36
Nodes (8): ChallengeStatus, claimBoardOwnership(), ClaimChallenge, createChallenge(), getBoardClaimWarningUrl(), getChallengeStatus(), initializeBoardClaimChallenge(), inspectBoardClaimChallenge()

### Community 40 - "recoveryService"
Cohesion: 0.03
Nodes (153): redactRunResultJson(), isTerminalIssueStatus(), issueLockOwnerStateMatches(), lockIssueOwnership(), buildIssueBlockersResolvedWakeIdempotencyKey(), findExistingIssueBlockersResolvedWakeForAnyKey(), lockIssueParentMutationCompany(), terminateLocalService() (+145 more)

### Community 41 - "environment-custom-images.ts"
Cohesion: 0.07
Nodes (62): applyCustomImageTemplateToSandboxConfig(), classifyEnvironmentCustomImageConfigChange(), defaultEnvironmentCustomImageRuntimeConfigBinding(), ENVIRONMENT_CUSTOM_IMAGE_CONFIG_FINGERPRINT_EXCLUDED_PATHS, ENVIRONMENT_CUSTOM_IMAGE_RUNTIME_CONFIG_BINDING_METADATA_KEY, ENVIRONMENT_CUSTOM_IMAGE_TEMPLATE_SOURCE_FIELDS, EnvironmentCustomImageConfigChangeKind, EnvironmentCustomImageRuntimeConfigBinding (+54 more)

### Community 42 - "feedback.ts"
Cohesion: 0.08
Nodes (59): appendNote(), asBoolean(), asNumber(), asRecord(), asString(), buildAgentContext(), buildClaudeTraceFiles(), buildCodexTraceFiles() (+51 more)

### Community 43 - "metrics.ts"
Cohesion: 0.01
Nodes (258): createBetterAuthHandler(), normalizeAuthLocationHeader(), ACCEPTED_INTERACTION_OUTCOME_METRIC, ACCEPTED_INTERACTION_OUTCOME_METRICS_REFRESH_SUCCESS_METRIC, ACCEPTED_INTERACTION_OUTCOME_OLDEST_AGE_METRIC, ACCEPTED_INTERACTION_OUTCOME_RECENT_METRIC, AGENT_ERROR_REASON_NONE, AGENT_ERROR_REASON_OTHER (+250 more)

### Community 44 - "workspace-file-resources.ts"
Cohesion: 0.07
Nodes (47): AutoDiscovered, availableFileList(), candidateFromExecutionWorkspace(), contentTypeForPath(), DENIED_SEGMENTS, denyReasonForPathSegments(), directoryResource(), enumerateWorkspaceDirectoryChildren() (+39 more)

### Community 45 - "openapi.ts"
Cohesion: 0.04
Nodes (47): ACCEPTED_OPERATIONS, AUTHENTICATED_OPERATIONS, AUTHENTICATED_SECURITY, BOARD_ONLY_OPERATIONS, BOARD_ONLY_PREFIXES, BOARD_SECURITY, cloudCompanyBodySchema, cloudCompanyQuerySchema (+39 more)

### Community 46 - "skills-catalog.ts"
Cohesion: 0.12
Nodes (29): CatalogManifestFile, CatalogManifestUnavailableError, copyCatalogSkillFile(), devCatalogManifestPath, devCatalogPackageRoot, getCatalogManifest(), getCatalogSkillOrThrow(), getCatalogSkills() (+21 more)

### Community 47 - "github-app-auth.ts"
Cohesion: 0.03
Nodes (154): __test_stackedChildDirective, asCommitStatusFailure(), base64Url(), BranchState, ClassifiedGithubHttpFailure, classifyGithubHttpFailure(), classifyPullRequestNotFound(), classifyWorkflowRunNotFound() (+146 more)

### Community 48 - "services/routines.ts"
Cohesion: 0.07
Nodes (47): ACTIVITY_GATE_IGNORED_ACTIONS, Actor, assertRoutineCanEnable(), assertRoutineVariableDefinitions(), assertScheduleCompatibleVariables(), buildRoutineRevisionSnapshot(), canonicalSnapshot(), collectProvidedRoutineVariables() (+39 more)

### Community 49 - "agent-adapter-validation-routes.test.ts"
Cohesion: 0.11
Nodes (18): createApp(), externalAdapter, mockAccessService, mockAgentInstructionsService, mockAgentService, mockApprovalService, mockBudgetService, mockCompanySkillService (+10 more)

### Community 50 - "effective-run-config-fingerprints.ts"
Cohesion: 0.08
Nodes (42): buildSecretManifestIndex(), CanonicalizeContext, canonicalizeEffectiveRunConfigCategory(), canonicalizeEnvRecord(), canonicalizePlainEnvValueForHash(), canonicalizeValue(), canonicalRecord(), canonicalSecretMetadata() (+34 more)

### Community 51 - "readNonEmptyString"
Cohesion: 0.03
Nodes (89): extractWakeCommentIds(), describeGitFailure(), assertGitSensitiveAdapterWorkspaceValid(), assertGitWorktreeBaseWorkspaceReady(), assertPushCapabilityCheckoutValid(), buildPaperclipTaskMarkdown(), buildPaperclipWakePayload(), clearInteractionContinuationWakeContext() (+81 more)

### Community 52 - "penstock-availability-gate.ts"
Cohesion: 0.10
Nodes (32): PenstockProbeOutcomeLabel, PenstockProbePathLabel, asRecord(), buildCapacityUrl(), buildMessagesUrl(), CacheEntry, capacityRetryFromBody(), isPenstockCapacityBody() (+24 more)

### Community 53 - "authorization.ts"
Cohesion: 0.08
Nodes (37): AGENT_UNASSIGNED_CLAIM_DENIED_ORIGIN_KINDS, AgentAuthorizationRow, AgentHierarchyRow, agentIsInSubtree(), AssignmentPolicyEffect, AuthorizationAction, assignmentPolicyEffect(), loadIssueAuthorizationPolicy() (+29 more)

### Community 54 - "routes/approvals.ts"
Cohesion: 0.04
Nodes (63): AgentWorkspaceCommandViewer, assertHireSourceIssueLinksAllowed(), ALLOWED, approvalResolutionResponse(), approvalRoutes(), approvalReadOptions(), assertApprovalMutationAllowedByRunContext(), assertIssueLinksAllowed() (+55 more)

### Community 55 - "execution-workspace-cleanup.ts"
Cohesion: 0.09
Nodes (36): classifyRemovalProof(), decodeRunAttribution(), encodeRetainedReason(), EXECUTION_WORKSPACE_IDLE_GRACE_MS, EXECUTION_WORKSPACE_LEGACY_IDLE_MS, ExecutionWorkspaceCleanupResult, executionWorkspaceCleanupService(), reconcileExecutionWorkspaceCleanup() (+28 more)

### Community 56 - "tool-gateway.test.ts"
Cohesion: 0.09
Nodes (6): awaitRateLimitWindow(), createApprovedToolAction(), createTestToolGatewayService(), Db, FakeMcpRequest, ToolGatewayServiceOptions

### Community 57 - "reapOrphanedRuns"
Cohesion: 0.04
Nodes (83): bindExternalRuntimeReservationIsolation(), claimRunWithExternalRuntimeSlot(), claimRunWithExternalRuntimeSlotOutcome(), claimRunWithExternalRuntimeSlotPool(), ExternalRuntimeClaim, ExternalRuntimeClaimOutcome, ExternalRuntimeClaimRefusal, ExternalRuntimeIsolationConflictCause (+75 more)

### Community 58 - "issue-agent-mutation-ownership-routes.test.ts"
Cohesion: 0.05
Nodes (35): cheapRecoveryDedupeHarness(), collectSqlParams(), createApp(), createAuthorizationDecisionDb(), createRunContextDb(), createWatchdogDb(), DeniedWriteLookupKind, deniedWriteLookupLimitStub() (+27 more)

### Community 59 - "redaction.ts"
Cohesion: 0.03
Nodes (142): CLAUDE_CODE_EXACT_VERSION_RE, CLAUDE_CODE_RUNTIME_FROM_IMAGE, CLAUDE_CODE_VERSION_CONFIG_KEY, ClaudeCodeVersionPreviousScope, findInadmissibleClaudeCodeVersion(), InadmissibleClaudeCodeVersion, introducesClaudeCodeVersion(), isAdmissibleClaudeCodeVersion() (+134 more)

### Community 60 - "adapters.ts"
Cohesion: 0.11
Nodes (43): buildExternalAdapters(), extractUiParserSource(), getOrExtractUiParserSource(), getUiParserSource(), loadExternalAdapterPackage(), loadFromRecord(), reloadExternalAdapter(), resolvePackageDir() (+35 more)

### Community 61 - "conflict"
Cohesion: 0.08
Nodes (58): conflict(), archiveMember(), assertAssignableArchiveTarget(), assertCanRemoveActiveOwner(), updateMember(), updateMemberAndPermissions(), AgentAssignmentConflictReason, AgentAssignmentKind (+50 more)

### Community 62 - "services/execution-workspaces.ts"
Cohesion: 0.09
Nodes (39): assertBranchReconcileRuntimeServicesStopped(), assertBranchReconcileWorkspaceIsSafe(), assertLockedBranchReconcileWorkspaceStillMatchesInspection(), assigneeMatchesExecutionPrincipal(), cloneRecord(), deriveAgentCwd(), ExecutionWorkspaceBranchReconcileActor, ExecutionWorkspaceBranchReconcileInspection (+31 more)

### Community 63 - "services/issue-tree-control.ts"
Cohesion: 0.07
Nodes (48): ACTIVE_RUN_STATUSES, ActiveCancelSnapshot, ActiveIssueTreePauseHoldGate, activePauseHoldPredicate(), ActiveRunRow, ActorInput, actorMatchesComment(), buildAffectedAgents() (+40 more)

### Community 64 - "better-auth.ts"
Cohesion: 0.08
Nodes (36): BetterAuthGetSessionApi, BetterAuthHandlerTarget, BetterAuthInstance, BetterAuthSessionResolver, BetterAuthSessionUser, buildBetterAuthAdvancedOptions(), buildBetterAuthRateLimitOptions(), buildDexOAuthProviderConfigFromEnv() (+28 more)

### Community 65 - "environment-runtime.ts"
Cohesion: 0.07
Nodes (27): buildEnvironmentSecretMetadataForLeaseFingerprint(), buildReusableSandboxLeaseFingerprint(), buildReusableSandboxLeaseScope(), resolvePluginDriver(), resolvePluginDriverForRelease(), resolveSandboxProviderPlugin(), createUnreachablePaperclipApiError(), delay() (+19 more)

### Community 66 - "storage/types.ts"
Cohesion: 0.09
Nodes (25): DurableRunLogStoreOptions, resolveRunLogS3(), createStorageServiceFromConfig(), getStorageService(), signatureForConfig(), createLocalDiskStorageProvider(), normalizeObjectKey(), resolveWithin() (+17 more)

### Community 67 - "issue-attachment-routes.test.ts"
Cohesion: 0.08
Nodes (25): normalizeIssueAttachmentMaxBytes(), DEFAULT_JSON_BODY_LIMIT, PORTABLE_JSON_BODY_LIMIT, PORTABLE_JSON_BODY_LIMIT_BYTES, captureRawBody(), registerBodyParsers(), shouldCaptureRawBody(), findRawNulInBody() (+17 more)

### Community 68 - "createPluginJobScheduler"
Cohesion: 0.14
Nodes (23): advanceToNextMonth(), FIELD_SPECS, FieldSpec, findNext(), nextCronTick(), nextCronTickFromExpression(), parseCron(), ParsedCron (+15 more)

### Community 69 - "plugin-database.ts"
Cohesion: 0.05
Nodes (49): ApplyPluginMigrationsOptions, assertAllowedPublicRead(), assertIdentifier(), assertNoBannedSql(), assertNoEscapeStringLiterals(), assertNoGucWrite(), assertNoUnextractedSchemaRefs(), assertNoUnextractedSchemaRefsInAll() (+41 more)

### Community 70 - "local-service-supervisor.ts"
Cohesion: 0.09
Nodes (53): renderTemplate, adoptLocalServiceFromPortOwner(), createLocalServiceKey(), doesLocalServiceRecordMatchCwd(), execFileAsync, findAdoptableLocalService(), findLocalServiceRegistryRecordByRuntimeServiceId(), getRuntimeServiceRegistryPath() (+45 more)

### Community 71 - "services/projects.ts"
Cohesion: 0.10
Nodes (32): recordProjectPrimaryWorkspaceFallback(), attachGoals(), attachListMetrics(), attachWorkspaces(), buildManagedProjectDefaults(), buildProjectListMetricMaps(), CreateWorkspaceInput, deriveNameFromCwd() (+24 more)

### Community 72 - "org-chart-svg.ts"
Cohesion: 0.10
Nodes (34): avatarGridHeight(), avatarGridRows(), avatarGridWidth(), cardHeight(), cardWidth(), collapseToAvatars(), countNodes(), defaultRenderCard() (+26 more)

### Community 73 - "environment-run-orchestrator.ts"
Cohesion: 0.10
Nodes (33): DEFAULT_K8S_REMOTE_CWD, DEFAULT_SANDBOX_REMOTE_CWD, isPlainObject(), isStringRecord(), resolveEnvironmentExecutionTarget(), resolveEnvironmentExecutionTransport(), EnvironmentAcquisitionResult, EnvironmentErrorCode (+25 more)

### Community 74 - "issue-thread-interactions.ts"
Cohesion: 0.05
Nodes (67): ACKNOWLEDGEABLE_OUTCOME_INTERACTION_KINDS, assertExpectedOutcomeRefResolves(), assertRequestConfirmationTargetIsCurrent(), buildInteractionResolvedCounts(), buildIssueDocumentTargetFromDocument(), buildIssueDocumentTargetFromSnapshot(), buildStaleTargetResult(), buildSupersededByCommentResult() (+59 more)

### Community 75 - "plugin-host-services.ts"
Cohesion: 0.05
Nodes (64): RFC-1918, assertBelongsToCompany(), FinanceDateRange, financeService(), rangeConditions(), WakeupDispatchOutcome, ADAPTER_OVERRIDE_ALLOWED_KEYS, ALLOWED_PROTOCOLS (+56 more)

### Community 76 - "run-liveness.ts"
Cohesion: 0.11
Nodes (35): findCommentNextAction(), actionabilityText(), classifyRunActionability(), classifyRunLiveness(), combinedOutput(), compactReason(), declaredBlocker(), DEFAULT_EVIDENCE (+27 more)

### Community 77 - "services/cloud-upstreams.ts"
Cohesion: 0.07
Nodes (58): activationChecklistFromReport(), activationEntityLabel(), asRecord(), assertActivationEntityType(), buildWarnings(), cloudUpstreamRemoteFailureReport(), cloudUpstreamRunStatus(), cloudUpstreamService() (+50 more)

### Community 78 - "agentService"
Cohesion: 0.07
Nodes (57): defaultPermissionsForRole(), normalizeAgentPermissions(), NormalizedAgentPermissions, describeAgentStartLockDispatchHealth(), forgetExpiredAborts(), AgentConfigSnapshot, agentService(), assertBuiltInAgentMetadataMutationAllowed() (+49 more)

### Community 79 - "company-search.ts"
Cohesion: 0.10
Nodes (41): artifactResult(), companySearchService(), countAgents(), countArtifacts(), countProjects(), countTotalNonIssue(), fetchAgentRows(), fetchArtifactRows() (+33 more)

### Community 80 - "task-watchdogs.ts"
Cohesion: 0.10
Nodes (24): ActorFields, isActiveTaskWatchdogUniqueConflict(), isIssueWatchdogUniqueConflict(), IssueRow, IssueWatchdogRow, IssueWatchdogUpsertInput, isUniqueConstraintConflict(), normalizeStopFingerprint() (+16 more)

### Community 81 - "git-worktree-ownership.ts"
Cohesion: 0.13
Nodes (31): authorizeOwnedGitWorktreeCleanup(), classifyWorktreeOwnership(), describeDeclinedCleanup(), describeOwner(), describeUnreadableRegistry(), directoryExists(), findGitWorktreeRegistration(), formatWorktreeOwnerLockReason() (+23 more)

### Community 82 - "services/smoke-lab.ts"
Cohesion: 0.05
Nodes (42): allocateFetchAllowedLoopbackPort(), appendRedirectParam(), asRecord(), assertSmokeOAuthRedirectUri(), escapeHtml(), FETCH_BLOCKED_PORTS, FIXTURE_TOOLS, FixtureTool (+34 more)

### Community 83 - "workspace-runtime.test.ts"
Cohesion: 0.05
Nodes (52): WorkspaceOperationRecorder, createGitLinkExclusively(), createGitLinkExclusivelyForTests, executeProcessForTests, GIT_INDEX_LOCK_STALE_MS, GitCommandFailedError, GitCommandTimeoutError, isInconclusiveGitFailure() (+44 more)

### Community 84 - "heartbeat-process-recovery.test.ts"
Cohesion: 0.04
Nodes (43): PROCESS_LOST_LIVENESS_NULL_METRIC, PROCESS_LOST_TOTAL_METRIC, ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT, allowPenstockGate, drainInFlightExecutions(), expectSourceScopedStrandedRecoveryAction(), expectStrandedRecoveryArtifacts(), isPidAlive() (+35 more)

### Community 85 - "worktree-config.ts"
Cohesion: 0.13
Nodes (30): buildIsolatedConfig(), buildLegacyConfig(), ORIGINAL_CWD, ORIGINAL_ENV, applyRuntimePortSelectionToConfig(), buildIsolatedWorktreeConfig(), collectSiblingWorktreePorts(), expandHomePrefix() (+22 more)

### Community 86 - "index.ts"
Cohesion: 0.08
Nodes (31): BetterAuthSessionResult, BetterAuthSessionUser, EmbeddedPostgresCtor, EmbeddedPostgresInstance, StartedServer, InstanceDatabaseBackupRunResult, InstanceDatabaseBackupTrigger, EXTERNAL_LIFECYCLE_COLD_BOOT_REATTACH_GRACE_MS (+23 more)

### Community 87 - "pluginManagedRoutineService"
Cohesion: 0.23
Nodes (22): buildRoutineDefaults(), managedByPlugin(), normalizeRef(), pluginManagedRoutineService(), createManagedRoutine(), declarationFor(), ensureDefaultTriggers(), get() (+14 more)

### Community 88 - "environment-custom-image-terminal-ws.ts"
Cohesion: 0.12
Nodes (21): AuthenticatedTerminalContext, closeUpgradeSocket(), CUSTOM_IMAGE_TERMINAL_UTF8_ENV, CustomImageTerminalService, decodeClientMessage(), IncomingMessageWithTerminalContext, isWritableUpgradeSocket(), parseJsonClientFrame() (+13 more)

### Community 89 - "plugin-routes-authz.test.ts"
Cohesion: 0.12
Nodes (7): ragHealthBucketCache, createApp(), maskingSchema, mockLifecycle, mockRegistry, mockSecretService, withTransactionSupport()

### Community 90 - "ensureRegistry"
Cohesion: 0.08
Nodes (40): getActiveAgentIds(), rethrowIfAgentStartLockAborted(), noteDispatchDeclined(), noteQueuedRunClaimRefused(), probeNoActionPrReviewRows(), publishAgentWakeupTerminalFailedGauge(), recordZeroTokenCompletedRunStreak(), refreshOrphanedRuntimeResourceMetrics() (+32 more)

### Community 91 - "config.ts"
Cohesion: 0.06
Nodes (40): CWD_ENV_PATH, DatabaseMode, describeNumericCandidate(), detectTailnetBindHost(), loadConfig(), MAX_TIMER_DELAY_MS, NUMERIC_SETTING_BOUNDS, numericEnv() (+32 more)

### Community 92 - "listBlockedInboxIssues"
Cohesion: 0.07
Nodes (38): activeRunMapForIssues(), activeRunMapKey(), blockedByMapForIssues(), blockedInboxAttentionResponseFields(), blockedInboxResponseDescription(), blockedInboxSearchText(), chunkList(), countBlockedInboxIssues() (+30 more)

### Community 93 - "recovery/service.ts"
Cohesion: 0.02
Nodes (135): FRESHNESS, ISSUE_REF, findExistingIssueBlockersResolvedWake(), IDEMPOTENT_DEPENDENCY_WAKE_STATUSES, ISSUE_BLOCKERS_RESOLVED_WAKE_REASON, POD_GIT_TRANSPORT_FAILURE, ACTION_SCOPED_SWEEP_NAMES, ActionScopedSweepName (+127 more)

### Community 94 - "agent-instructions.ts"
Cohesion: 0.14
Nodes (40): AgentInstructionsBundle, AgentInstructionsFileDetail, AgentInstructionsFileSummary, agentInstructionsService(), deleteFile(), ensureWritableBundle(), exportFiles(), getBundle() (+32 more)

### Community 95 - "issue-checkout-status.ts"
Cohesion: 0.06
Nodes (28): externalWaitDescriptionCandidate, externalWaitFromDescription(), WakeupOptions, checkoutRestoreStatusExpression, checkoutRestoreTargetStatus(), DbOrTransaction, hasCancelledBlocker, hasPendingBlocker (+20 more)

### Community 96 - "hot-restart.ts"
Cohesion: 0.13
Nodes (26): reconcileHotRestartAdoption(), isProcessAlive(), isTrackedLocalChildProcessAdapter(), mergeHotRestartAdoptionResultJson(), asBoolean(), asNumber(), asString(), HOT_RESTART_INTENT_FILENAME (+18 more)

### Community 97 - "process-crash-guard.ts"
Cohesion: 0.06
Nodes (34): CrashTimeRunMarker, installWorkerCrashGuard(), markInFlightRunsForWorkerCrash(), registerCrashTimeRunMarker(), resetCrashTimeRunMarkerForTest(), CRASH_GUARD_EXIT_CODE, CrashGuardContext, CrashGuardLogger (+26 more)

### Community 98 - "productivity-review-service.test.ts"
Cohesion: 0.05
Nodes (24): DEFAULT_PRODUCTIVITY_REVIEW_HIGH_CHURN_HOURLY, DEFAULT_PRODUCTIVITY_REVIEW_HIGH_CHURN_SIX_HOURS, DEFAULT_PRODUCTIVITY_REVIEW_MAX_REFRESH_COMMENTS, DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS, DEFAULT_PRODUCTIVITY_REVIEW_REFRESH_INTERVAL_MS, ISSUE_MONITOR_WAKE_CLAIM_TTL_MS, PRODUCTIVITY_REVIEW_MIN_REFRESH_INTERVAL_MS, PRODUCTIVITY_REVIEW_REFRESH_COMMENT_PREFIX (+16 more)

### Community 99 - "aws-secrets-manager-provider.ts"
Cohesion: 0.02
Nodes (118): resolveDefaultSecretsKeyFilePath(), asAwsSecretsManagerMaterial(), asOptionalNonEmptyString(), assertNotManagedNamespaceExternalRef(), AwsCredentialIdentity, awsCredentialProviders, awsDateParts(), awsProviderSafeMessage() (+110 more)

### Community 100 - "issue-comment-reopen-routes.test.ts"
Cohesion: 0.06
Nodes (37): commentEffectLedger, drizzleTableName, insertedTableNames(), installActor(), lastSelectedTable, LedgerRow, ledgerRows, mockAccessService (+29 more)

### Community 101 - "pipelines-aggregation.ts"
Cohesion: 0.08
Nodes (29): ActiveWork, AttentionCaller, boundedLimit(), CASE_CHILDREN_TREE_MAX_DEPTH, CASE_CHILDREN_TREE_MAX_NODES, CaseChildNode, CaseChildrenRollup, caseDisplay() (+21 more)

### Community 102 - "plugin-environment-driver.ts"
Cohesion: 0.12
Nodes (30): ParsedEnvironmentConfig, probeEnvironment(), probeK8sEnvironment(), raceWithTimeout(), createPluginEnvironmentDriver(), cancelPluginEnvironmentInteractiveSetup(), capturePluginEnvironmentTemplate(), deletePluginEnvironmentTemplate() (+22 more)

### Community 103 - "execution-workspace-policy.ts"
Cohesion: 0.10
Nodes (34): asString, buildExecutionWorkspaceAdapterConfig(), cloneRecord(), defaultIssueExecutionWorkspaceSettingsForProject(), ExecutionWorkspaceEnvironmentResolution, ExecutionWorkspaceEnvironmentSource, executionWorkspaceUsesGitWorktree(), executionWorkspaceUsesPerRunScope() (+26 more)

### Community 104 - "plugin-runtime-sandbox.ts"
Cohesion: 0.19
Nodes (12): CapabilityScopedInvoker, DEFAULT_GLOBALS, isWithinRoot(), LoadedModule, loadPluginModuleInSandbox(), looksLikeEsm(), MODULE_PATH_SUFFIXES, normalizeModuleExports() (+4 more)

### Community 105 - "plugin-worker-manager.ts"
Cohesion: 0.05
Nodes (67): ActiveInvocation, ANTHROPIC_ROUTING_ENV_KEYS, anthropicRoutingEnv(), appendStderrExcerpt(), createPluginWorkerHandle(), attachStdioHandlers(), callInternal(), cancelPendingRestart() (+59 more)

### Community 106 - "sweep-wake-preflight.ts"
Cohesion: 0.11
Nodes (32): compareSweepWakeFrame(), currentMinuteBucket(), detectSweepWakeRace(), equalStringArrays(), getIssueSnapshot(), isCompanyFlagEnabled(), isValidIsoDate(), isValidSweepWakeFrame() (+24 more)

### Community 107 - "issue-execution-policy-routes.test.ts"
Cohesion: 0.09
Nodes (21): createApp(), issueWithClearedStalledMonitor(), issueWithTriggeredMonitor(), makeInReviewIssue(), makeStuckReviewIssue(), mockAccessService, mockDb, mockDbInsert (+13 more)

### Community 108 - "tool-access-service.test.ts"
Cohesion: 0.08
Nodes (27): canonicalToolArguments(), hashToolValue(), isPlainObject(), PROMPT_INJECTION_PATTERNS, readSignedToolArguments(), readSignedToolArgumentsPayload(), resolveToolActionSigningSecret(), scanPromptInjection() (+19 more)

### Community 109 - "budgetService"
Cohesion: 0.17
Nodes (17): budgetService(), clearExpiredBudgetPause(), describeClearedCause(), enforcedObservedAmount(), getPolicyRow(), hardStopForgivenSince(), hardStopStillBinds(), pauseAndCancelScopeForBudget() (+9 more)

### Community 110 - "external-objects.ts"
Cohesion: 0.05
Nodes (69): runSingleFileUpload(), addSeconds(), createExternalObjectDetectorRegistry(), detect(), createExternalObjectResolverRegistry(), find(), createPluginProviderDetector(), ExternalObjectDetection (+61 more)

### Community 111 - "environment-routes.test.ts"
Cohesion: 0.08
Nodes (23): createApp(), currentActor, mockAccessService, mockAgentService, mockCancelPluginEnvironmentInteractiveSetup, mockCapturePluginEnvironmentTemplate, mockDeletePluginEnvironmentTemplate, mockEnvironmentCustomImageService (+15 more)

### Community 112 - "services/dashboard.ts"
Cohesion: 0.11
Nodes (22): AgentReviewCounts, AgentRunCounts, AgentScorecard, AgentScorecardInput, AgentScorecardOptions, AgentScorecardsResult, computeAgentScorecards(), MIN_SAMPLE_DONE (+14 more)

### Community 113 - "identifier-allocator.ts"
Cohesion: 0.13
Nodes (16): allocateFromLinear(), allocateFromPaperclip(), allocateIdentifier(), AllocateIdentifierInput, AllocateIdentifierResult, allocationFromLinearIssue(), CreatedLinearIssue, createLinearIssue() (+8 more)

### Community 114 - "issue-execution-policy.ts"
Cohesion: 0.07
Nodes (56): applyActorMonitorScheduledBy(), rearmClaimedIssueMonitorIfDeliverable(), triggeredMonitorForPrompt(), ActorLike, applyIssueExecutionStageTransition(), applyMonitorTransition(), AssigneeLike, assigneePrincipal() (+48 more)

### Community 115 - "scrape-metrics-collector.ts"
Cohesion: 0.03
Nodes (79): describeHeldAgentStartLocks(), BOARD_DECISION_STATUSES, MERGE_GATE_DECISION, PENDING_SINCE, refreshApprovalQueueMetrics(), EXTERNAL_RUNTIME_RESERVATION_STRAND_SILENCE_MS, refreshExternalRuntimeReservationStrandMetrics(), TERMINAL_RUN_STATUSES (+71 more)

### Community 116 - "ui-branding.ts"
Cohesion: 0.09
Nodes (31): readBrandedStaticIndexHtml(), tempDir(), applyUiBranding(), createFaviconDataUrl(), DEFAULT_FAVICON_LINKS, deriveColorFromSeed(), escapeHtmlAttribute(), getWorktreeUiBranding() (+23 more)

### Community 117 - "agent-cross-tenant-authz-routes.test.ts"
Cohesion: 0.09
Nodes (24): assertAuthenticated(), assertBoard(), assertCompanyAccess(), assertInstanceAdmin(), baseAgent, baseKey, createApp(), getAccessibleResource() (+16 more)

### Community 118 - "agent-permissions-routes.test.ts"
Cohesion: 0.07
Nodes (25): agentActorApp(), baseAgent, createApp(), createDbStub(), mockAccessService, mockAgentInstructionsService, mockAgentService, mockApprovalService (+17 more)

### Community 119 - "heartbeat-workspace-branch-containment.test.ts"
Cohesion: 0.12
Nodes (22): adapterExecute, asRecord(), BranchContainmentCallSite, createForwardBranchMismatch(), createGitRepo(), Db, drainInFlightExecutions(), execFileAsync (+14 more)

### Community 120 - "services/index.ts"
Cohesion: 0.05
Nodes (43): ALLOWED_COMPANY_LOGO_CONTENT_TYPES, assetRoutes(), sanitizeSvgBuffer(), inboxDismissalRoutes(), inboxDismissalSchema, requireBoardUser(), logMembershipChange(), requireBoardUserId() (+35 more)

### Community 121 - "company-artifacts.ts"
Cohesion: 0.14
Nodes (24): ArtifactCursor, ArtifactGroupBy, attachmentContentPath(), buildArtifactGroups(), buildArtifactsGroupHref(), buildIssueHref(), classifyMediaKind(), companyArtifactsService() (+16 more)

### Community 122 - "productivityReviewService"
Cohesion: 0.07
Nodes (64): extractReviewTriggerFromDescription(), isActiveProductivityReviewUniqueConflict(), isApprovalGatedSuppression(), isMonitorScheduledSuppression(), isSoftStopTrigger(), isTerminalGateClosableTriggerSet(), isTerminalIssueStatus(), isUnchangedSampleClosableTriggerSet() (+56 more)

### Community 123 - "plugin-config-masking.ts"
Cohesion: 0.12
Nodes (25): RFC-6901, AMBIGUOUS_SCHEMA_NODE, collectDiscardedPointerStringLeaves(), collectPluginConfigSecretValues(), collectStringLeaves(), declaresSecret(), DROP_KEY, INERT_SCHEMA_KEYWORDS (+17 more)

### Community 124 - "pluginLifecycleManager"
Cohesion: 0.07
Nodes (16): isValidTransition(), LifecycleEventName, LifecycleEventPayload, PluginLifecycleEvents, pluginLifecycleManager, assertTransition(), deactivatePluginRuntime(), emitDomain() (+8 more)

### Community 125 - "api-compression.ts"
Cohesion: 0.15
Nodes (21): API_COMPRESSION_THRESHOLD_BYTES, apiCompression(), ApiCompressionOptions, deflateAsync, EncodingPreference, gzipAsync, isJsonContentType(), normalizeEndArgs() (+13 more)

### Community 126 - "github-review-gate-authority.ts"
Cohesion: 0.06
Nodes (55): deriveGithubWebhookMaxConcurrentDeliveries(), derivePrReviewerWakeMaxConcurrency(), githubWebhookRoutes(), activateGithubReviewGateDelivery(), affectsProtectedBase(), approvalAddsOnlyClearingEvidence(), Candidate, claimDueGithubReviewGateDeliveries() (+47 more)

### Community 127 - "live-events-ws.ts"
Cohesion: 0.14
Nodes (15): authorizeUpgrade(), closeUpgradeSocket(), hashToken(), headersFromIncomingMessage(), IncomingMessageWithContext, isWritableUpgradeSocket(), parseBearerToken(), parseCompanyId() (+7 more)

### Community 128 - "normalizeIssueExecutionPolicy"
Cohesion: 0.13
Nodes (25): writeIssueMonitor(), reconcileUndeliverableIssueMonitors(), applyIssueExecutionPolicyTransition(), applyIssueMonitorPolicyTransition(), buildIssueMonitorClear(), buildIssueMonitorEligibilityClear(), issueHoldsClearableMonitor(), mergeIssueExecutionPolicyMonitor() (+17 more)

### Community 129 - "source-trust.ts"
Cohesion: 0.16
Nodes (18): sourceTrustForActorWrite(), fenceMarkdown(), formatPipelineConversationBodyDocumentContextMarkdown(), loadPipelineConversationBodyDocumentContext(), PIPELINE_CASE_BODY_CASE_DOCUMENT_KEY, PipelineConversationBodyDocumentContext, QueryableDb, truncateWithFlag() (+10 more)

### Community 130 - "issue-continuation-summary.ts"
Cohesion: 0.14
Nodes (24): AgentSummaryInput, asNonEmptyString(), buildContinuationSummaryMarkdown(), bulletList(), extractContinuationSummaryNextAction(), extractMarkdownSection(), extractPathCandidates(), extractPreviousNextAction() (+16 more)

### Community 131 - "run-log-store.ts"
Cohesion: 0.10
Nodes (22): resolveRunLogBasePath(), resolveRunLogBasePathOverride(), readFullRunLog(), createDurableRunLogStore(), ensureDir(), readLocalRange(), readS3Range(), s3Key() (+14 more)

### Community 132 - "github-status-delivery-outbox.ts"
Cohesion: 0.06
Nodes (51): GitHubCommitStatusState, acquireGithubStatusKeyLease(), appendDeliveryRunEvent(), claimDueGitHubCommitStatusDeliveries(), classifyReviewerEvidenceError(), COALESCED_REEVALUATION_DELAY_MS, DbHandle, deferBehindLiveEvaluation() (+43 more)

### Community 133 - "opencode-k8s-seed-transport.test.ts"
Cohesion: 0.12
Nodes (24): CapturedCall, classifyCall(), completionChunk(), initializeResult(), JsonRpcMessage, listen(), opencodeBin, opencodeEnv() (+16 more)

### Community 134 - "utils.ts"
Cohesion: 0.09
Nodes (27): ClaudeExecute, stampClaudeAgentIdHeader(), ExecuteCtx, execute(), httpAdapter, normalizeMethod(), summarizeStatus(), testEnvironment() (+19 more)

### Community 135 - "server-info.ts"
Cohesion: 0.15
Nodes (16): DEFAULT_BUILD_COMMIT_PATH, parseBuildCommit(), readBuildCommit(), ReadTextFile, BuildCommitCommand, buildCommitGitInfo(), createServerInfoSnapshot(), getGitLocalChanges() (+8 more)

### Community 136 - "low-trust-red-team-routes.test.ts"
Cohesion: 0.14
Nodes (7): createApp(), Db, deleteCompaniesAfterSideEffectsDrain(), deleteDocuments(), deleteHeartbeatRunsAndWakeupsAfterActivityLogDrains(), Fixture, isHeartbeatCleanupFkError()

### Community 137 - "PluginWorkerManager"
Cohesion: 0.08
Nodes (31): PluginRouteWebhookDeps, createK8sEnvironmentDriver(), createLocalEnvironmentDriver(), createSshEnvironmentDriver(), EnvironmentRuntimeService, getDriver(), requireDriver(), requireDriverKey() (+23 more)

### Community 138 - "issue-pull-requests.ts"
Cohesion: 0.06
Nodes (58): collectCiBranchIdentifiers(), AUTHORED_LOC_EXCLUSION_RULES, AuthoredLocResult, computeAuthoredLoc(), ExclusionRule, GithubPullFile, isExcludedFromAuthoredLoc(), LOCKFILE_BASENAMES (+50 more)

### Community 139 - "issues-service.test.ts"
Cohesion: 0.06
Nodes (20): extractExecutiveHoldMarker(), findActiveExecutiveHold(), issueSearchArmsJoinOn(), issueSearchArmsSubquery(), issueSearchRankExpr(), parseExecutiveHoldMarkerTimestamp(), searchArmsColumn(), agentRow() (+12 more)

### Community 140 - "getMetricsRegistry"
Cohesion: 0.04
Nodes (55): GITHUB_REVIEW_DELIVERY_COUNT_KEY, JOB_FAILED_HEARTBEAT_RETRY_REASON, AGENT_ERROR_DURATION_SECONDS_METRIC, AGENT_ERROR_REASON_AGENTS_METRIC, AGENT_ERROR_REASON_OLDEST_AGE_METRIC, AGENT_HEARTBEAT_AGE_SECONDS_METRIC, AGENT_HEARTBEAT_INTERVAL_SECONDS_METRIC, AGENT_WAKEUP_TERMINAL_FAILED_OLDEST_AGE_METRIC (+47 more)

### Community 141 - "trust-preset-resolver.ts"
Cohesion: 0.15
Nodes (22): assertLowTrustWorkspaceIsolation(), issueIdIsDescendantOf(), LOW_TRUST_RUNTIME_MANAGEMENT_TOOL_CLASS, workspaceIssueWithinLowTrustBoundary(), asRecord(), deny(), hasBoundaryScope(), intersectSets() (+14 more)

### Community 142 - "agent-skills-routes.test.ts"
Cohesion: 0.08
Nodes (17): createApp(), mockAccessService, mockAdapter, mockAgentInstructionsService, mockAgentService, mockApprovalService, mockBudgetService, mockCompanySkillService (+9 more)

### Community 143 - "issues-goal-context-routes.test.ts"
Cohesion: 0.08
Nodes (21): createApp(), legacyProjectLinkedIssue, mockAccessService, mockAgentService, mockDb, mockDocumentsService, mockEnvironmentService, mockExecutionWorkspaceService (+13 more)

### Community 144 - "accessService"
Cohesion: 0.04
Nodes (58): createLiveEventTranscriptGate(), decisionReason(), defaultTranscriptStreamAuditor(), GateOutcome, LIVE_EVENT_TRANSCRIPT_AUDIT_ACTION, LiveEventSubscriberContext, LiveEventTranscriptAuditEntry, MembershipReader (+50 more)

### Community 145 - "logger"
Cohesion: 0.05
Nodes (54): logger, driveIsolationReclaim(), DriveIsolationReclaimOptions, messageOf(), ReclaimClaimFailureKind, ReclaimClaimOutcome, ReclaimClaimPhase, ReclaimClaimTemplate (+46 more)

### Community 146 - "heartbeat-run-runtime-status.ts"
Cohesion: 0.21
Nodes (17): clearAllHeartbeatRunRuntimeStatuses(), cloneStatus(), getHeartbeatRunRuntimeStatus(), HEARTBEAT_RUN_RUNTIME_STATUS_TTL_MS, HeartbeatRunRuntimeStatus, isExpired(), MAX_HEARTBEAT_RUN_RUNTIME_ASSISTANT_SNIPPET_CHARS, MAX_HEARTBEAT_RUN_RUNTIME_STATUS_MESSAGE_CHARS (+9 more)

### Community 147 - "ensurePersistedExecutionWorkspaceAvailable"
Cohesion: 0.08
Nodes (50): classifyGitCheckoutProbeFailure(), describeSubmoduleInspectionDegradation(), detectDefaultBranch(), directoryExists(), ensureGitSubmodulesReady(), ensurePersistedExecutionWorkspaceAvailable(), findVerifiedManagedProjectPrimaryCheckout(), formatCommandForDisplay() (+42 more)

### Community 148 - "synthetic-ssh-probe.ts"
Cohesion: 0.14
Nodes (12): classifyError(), computeMedian(), execFileAsync, extractSshHandshakeMs(), readSshdAuthAttempts(), runProbeOnce(), SyntheticProbeAlert, SyntheticProbeOptions (+4 more)

### Community 149 - "environment-custom-image-terminal-ws.test.ts"
Cohesion: 0.09
Nodes (10): closeServer(), createSession(), FakeSshShell, flushPromises(), futureDate(), listen(), require, startHarness() (+2 more)

### Community 150 - "issue-efficiency.ts"
Cohesion: 0.17
Nodes (16): AdapterUsage, adapterUsageForIssues(), ApportionedAdapter, apportionIssueAcrossAdapters(), CostSource, coverageForWindow(), CoverageReport, IssueEfficiency (+8 more)

### Community 151 - "issueService"
Cohesion: 0.03
Nodes (91): activeInboxArchiveFields(), alertmanagerAggregateCreationFingerprint(), appendAcceptanceCriteriaToDescription(), applyStatusSideEffects(), assertTransition(), assertValidAssigneeAgentFilter(), blockedInboxIssueConditions(), buildPreRealizationExecutionWorkspaceSettings() (+83 more)

### Community 152 - "successful-run-handoff.ts"
Cohesion: 0.06
Nodes (54): isAlertEscalationLadderOriginKind(), agentLinkRow(), AgentRow, boundedLinkText(), buildSuccessfulRunHandoffExhaustedNotice(), buildSuccessfulRunHandoffInstruction(), buildSuccessfulRunHandoffRequiredNotice(), decideSuccessfulRunHandoff() (+46 more)

### Community 153 - "companies-route-cross-company-authz.test.ts"
Cohesion: 0.12
Nodes (16): createApp(), createCompany(), exportPreviewResult(), exportRequest, exportResult(), importResult(), mockAccessService, mockAgentService (+8 more)

### Community 154 - "version.ts"
Cohesion: 0.14
Nodes (17): compactRecord(), DebugLog, GitDescribeCommand, hasGitMetadataBeforeNodeModulesBoundary(), hasPathSegment(), isPackagedInstall(), normalizeErrorField(), PackageJson (+9 more)

### Community 155 - "human-gated-ageing.ts"
Cohesion: 0.08
Nodes (45): AgedHumanGatedIssue, BlockerEdge, BlockerGraphInput, classifyHumanGatedWait(), comparePriority(), computeTransitivePayoff(), DEFAULT_ESCALATE_AFTER_DAYS_BY_PRIORITY, escalateAfterDaysFor() (+37 more)

### Community 157 - "worker-tier-proxy.ts"
Cohesion: 0.09
Nodes (28): RFC-7230, boardOrgAccessProxyGuard(), CONNECT_PHASE_ERROR_CODES, createWorkerProxyHandler(), fetchWithStartupRetry(), forwardRequestHeaders(), hasRequestBody(), HOP_BY_HOP_HEADERS (+20 more)

### Community 158 - "agent-start-lock.ts"
Cohesion: 0.04
Nodes (59): AgentStartLockAbortedError, AgentStartLockDispatchHealth, AgentStartLockOptions, agentStartLockSweepContext, currentAgentStartLockSignal(), abortedAgentId(), abortReason(), CancellableQuery (+51 more)

### Community 159 - "routes/agents.ts"
Cohesion: 0.02
Nodes (134): describeInadmissibleClaudeCodeVersion(), describeUnregisteredModel(), restoreRedactedAgentRuntimeConfig, ISSUE_LIST_APPLIED_LIMIT_HEADER, ISSUE_LIST_TRUNCATED_HEADER, parseOffsetParam(), parseUnsupportedPaginationParams(), parseUnsupportedTimeFilterParams() (+126 more)

### Community 160 - "pr-comment-review-gate.ts"
Cohesion: 0.02
Nodes (154): ActionableFeedbackOptions, ALLY_CONSOLIDATED_REVIEW_HEADING_PATTERN, ALLY_VERDICT_BLOCK_PATTERN, ALLY_VERDICT_OPENER_PATTERN, allyClaimedReviewHead(), AllyDispositionedPriorFinding, AllyFindingRef, AllyPriorFindingDisposition (+146 more)

### Community 161 - "pr-review-state-reconciler.ts"
Cohesion: 0.11
Nodes (26): DEFAULT_MAX_GATE_REDRIVES_PER_REPO, EMPTY_RESULT, emptyGateRedriveResult(), GateRedriveCandidate, GateRedriveResult, gateStatusIsStale(), isPlainResultObject(), latestReviewerReviewAt() (+18 more)

### Community 162 - "recovery-observability.ts"
Cohesion: 0.08
Nodes (26): RESOLVED_ASSIGNEE_AGENT_ID_EVIDENCE_KEY, RESOLVED_ISSUE_STATUS_EVIDENCE_KEY, ACTIVE_STATUSES, classifyRecoveryHandoff(), DEFAULT_RECOVERY_RATE_THRESHOLD_PERCENT, evaluateRecoveryRateAlert(), HandoffClass, MAX_WINDOW_WEEKS (+18 more)

### Community 163 - "asNumber"
Cohesion: 0.12
Nodes (25): asBoolean, asNumber, countRunsOccupyingSlots(), EXTERNAL_LIFECYCLE_ADAPTERS, hasExternalLifecycleAdapter(), isRunOccupyingSlot(), normalizeMaxConcurrentRuns(), resolveAgentConcurrencyPolicy() (+17 more)

### Community 164 - "db-retry.ts"
Cohesion: 0.10
Nodes (21): compactErrorText(), isPostgresSqlState(), isTransientDbError(), PgErrorFields, POSTGRES_SQLSTATE_CLASSES, readString(), TRANSIENT_DB_SQLSTATES, TransientDbRetryOptions (+13 more)

### Community 165 - "authorizationService"
Cohesion: 0.09
Nodes (56): activeActorMembership(), activeResponsibleUserCanAuthorizeAgentGrantedSkillChange(), activeResponsibleUserCanAuthorizeIssueAction(), allow(), authorizationService(), agentHasMentionGrantOnIssue(), agentHasProductivityReviewGrantOnIssue(), agentHasRecoveryHandoffGrantOnIssue() (+48 more)

### Community 166 - "human-gated-ageing-digest.ts"
Cohesion: 0.07
Nodes (45): db, MAX_PRS, token, DEFAULT_MAX_ESCALATED, AGGREGATE_CHUNK_SIZE, buildDigestBody(), chunk(), collectDigest() (+37 more)

### Community 167 - "ensureHumanRoleDefaultGrants"
Cohesion: 0.13
Nodes (17): approveHumanJoinRequestFromInvite(), ensureRoleDefaultGrants(), grantsForHumanRole(), HUMAN_COMPANY_MEMBERSHIP_ROLES, normalizeHumanRole(), resolveHumanInviteRole(), agentJoinGrantsFromDefaults(), grantsFromDefaults() (+9 more)

### Community 168 - "unregisterServerAdapter"
Cohesion: 0.14
Nodes (15): setOverridePaused(), unregisterServerAdapter(), createAdapter(), createApp(), installedRecord(), instanceAdmin, mocks, requestApp() (+7 more)

### Community 169 - "ac-policy-assignee-routing.ts"
Cohesion: 0.14
Nodes (15): AcPolicyAgentTargetReason, AcPolicyFilingTarget, AcPolicyFilingTargetInput, AcPolicyResolvedOwner, AcPolicySkippedAgent, AcPolicySweepAgent, AcPolicyUnroutableReason, AcPolicyUserTargetReason (+7 more)

### Community 170 - "company-portability-routes.test.ts"
Cohesion: 0.11
Nodes (13): cloudHeaders, createApp(), exportRequest, importRequest, mockAccessService, mockAgentService, mockBudgetService, mockCompanyArtifactsService (+5 more)

### Community 171 - "company-issue-identity-guard.test.ts"
Cohesion: 0.12
Nodes (24): raiseIssueCounterAfterImport(), syncIssueIdentityFromLinearTeam(), ISSUE_IDENTITY_ACTIVITY_ACTION, IssueIdentityPlan, IssueIdentityRefusal, IssueIdentityRequest, IssueIdentityState, normalizeIssuePrefix() (+16 more)

### Community 172 - "environment-custom-image-routes.test.ts"
Cohesion: 0.11
Nodes (10): createApp(), mockEnvironmentCustomImageService, mockEnvironmentService, mockExecutionWorkspaceService, mockInstanceSettingsService, mockIssueService, mockLogActivity, mockProjectService (+2 more)

### Community 173 - "github-rate-limit-sampler.ts"
Cohesion: 0.12
Nodes (19): DEFAULT_GITHUB_RATE_LIMIT_SAMPLE_INTERVAL_MS, DEFAULT_GITHUB_RATE_LIMIT_SAMPLE_REPO, defaultScheduler, GITHUB_RATE_LIMIT_SAMPLE_REPO_ENV, GithubRateLimitProbe, githubRateLimitProbes(), GithubRateLimitSamplerScheduler, headerInt() (+11 more)

### Community 174 - "plugin-metric-exposition.test.ts"
Cohesion: 0.10
Nodes (22): PLUGIN_METRIC_CARDINALITY_BUDGET, PLUGIN_METRIC_CARDINALITY_BUDGET_OVERRIDES, PLUGIN_METRIC_DROPPED_METRIC, PLUGIN_METRIC_DURATION_BUCKETS_SECONDS, PLUGIN_METRIC_DURATION_METRIC, PLUGIN_METRIC_LABEL_VALUE_MAX_LENGTH, PLUGIN_METRIC_NAME_BUDGET, PLUGIN_METRIC_OVERFLOW_NAME (+14 more)

### Community 175 - "company-search-extract.ts"
Cohesion: 0.20
Nodes (14): companySearchExtractService(), contentMatch(), escapeLikePattern(), escapeRegexPattern(), excerpt(), extractMatches(), ExtractSource, literalOccurrences() (+6 more)

### Community 176 - "plugin-dev-watcher.ts"
Cohesion: 0.11
Nodes (21): createPluginDevWatcher(), close(), handlePluginDisabled(), handlePluginEnabled(), handlePluginLoaded(), handlePluginUnloaded(), unwatchPlugin(), watchLocalPluginById() (+13 more)

### Community 177 - "createToolRuntimeSupervisor"
Cohesion: 0.14
Nodes (26): ACTIVE_SLOT_STATUSES, asRecord(), createToolRuntimeSupervisor(), activeRows(), assertCapacity(), assertLocalStdioAvailable(), assertRestartAllowed(), ensureRunningSlot() (+18 more)

### Community 178 - "git-checkout-identity.ts"
Cohesion: 0.08
Nodes (32): AgentGitIdentityEnv, buildAgentGitIdentity(), buildAgentGitIdentityEnv(), CheckoutGitIdentityResult, CheckoutGitIdentityStatus, CheckoutIdentityAgentRef, defaultGitRunner(), ensureCheckoutGitIdentity() (+24 more)

### Community 179 - "FakeRuntime"
Cohesion: 0.11
Nodes (4): FakeRuntime, LogEntry, TestAcpRuntimeOptions, runtime()

### Community 180 - "human-gated-gate-revalidation.ts"
Cohesion: 0.06
Nodes (50): ACTION_OWED_RESOLUTION_KINDS, APPROVAL_ABANDONED, APPROVAL_GRANTED, APPROVAL_REFUSED, APPROVAL_UNDECIDED, ApprovalEvidence, BLOCKER_RESOLVING_STATUSES, BLOCKER_TERMINAL_NON_RESOLVING_STATUSES (+42 more)

### Community 181 - "native-memory-metrics.ts"
Cohesion: 0.07
Nodes (41): DEFAULT_SAMPLE_INTERVAL_MS, EXTERNAL_PEAK_COMPONENT, finite(), HEAP_TOTAL_PEAK_COMPONENT, HEAP_USED_PEAK_COMPONENT, HeapPeakReading, HeapSizeReading, readHeapPeaks() (+33 more)

### Community 182 - "issue-comment-cancel-routes.test.ts"
Cohesion: 0.11
Nodes (13): HeartbeatRunFixture, installActor(), mockAccessService, mockDecisionTrainingService, mockDocumentAnnotationService, mockExternalObjectService, mockFeedbackService, mockHeartbeatService (+5 more)

### Community 183 - "cursor-models.ts"
Cohesion: 0.16
Nodes (21): dedupeModels(), fetchOpenAiModels(), fingerprint(), listCodexModels(), loadCodexModels(), mergedWithFallback(), refreshCodexModels(), resetCodexModelsCacheForTests() (+13 more)

### Community 184 - "health.ts"
Cohesion: 0.20
Nodes (11): hasDevServerStatusToken(), healthRoutes(), redactedDatabaseBackupHealth(), redactedDatabaseBackupWarning(), shouldExposeFullHealthDetails(), withHealthProbeDeadline(), tempDirs, createApp() (+3 more)

### Community 185 - "bootstrap-claim-routes.test.ts"
Cohesion: 0.19
Nodes (14): boardMutationGuard(), DEFAULT_DEV_ORIGINS, isTrustedBoardMutationRequest(), parseOrigin(), SAFE_METHODS, trustedOriginsForRequest(), createApp(), accessServiceMock (+6 more)

### Community 186 - "work-timeline.ts"
Cohesion: 0.13
Nodes (25): actorId(), dateIso(), IssueRow, maybeUuidList(), normalizeLimit(), normalizeOffset(), normalizeRunUsage(), normalizeTimelineWindow() (+17 more)

### Community 187 - "agent-invokability.ts"
Cohesion: 0.14
Nodes (17): AgentInvokability, AgentInvokabilityBlockReason, AgentOrgRow, AgentStatus, blocked(), CompanyAgentRosterReader, DIRECT_NON_INVOKABLE_STATUSES, evaluateAgentInvokability() (+9 more)

### Community 188 - "pipelineService"
Cohesion: 0.08
Nodes (42): redactRunError(), assertReviewTargetsInSet(), defaultRetryCleanup(), descendantCaseIds(), enqueueStageAutomationLedger(), getAncestorCases(), getCaseWithStageForUpdateOrThrow(), getCaseWithStageOrThrow() (+34 more)

### Community 189 - "issue-recovery-actions.ts"
Cohesion: 0.09
Nodes (33): ACTIVE_RECOVERY_ACTION_STATUSES, BLOCKED_AUTO_RESUME_SUPPRESSING_RECOVERY_ACTION_STATUSES, DbOrTransaction, isRecord(), IssueRecoveryActionRow, findSupersededRestoredClaim(), upsertSourceScopedUnlocked(), withSupersededRestoredClaimEvidence() (+25 more)

### Community 190 - "body"
Cohesion: 0.05
Nodes (35): body(), verdictBlock(), Coverage, dockerfilePath, helpersPath, repoRoot, scannedServerFilesWritingToGitHub(), scannedServerSourceFiles() (+27 more)

### Community 191 - "issue-workspace-command-authz.test.ts"
Cohesion: 0.11
Nodes (15): AGENT_PERMITTED_ISSUE_ADAPTER_CONFIG_KEYS, createApp(), mockAccessService, mockAgentService, mockDb, mockDbSelect, mockDbSelectFrom, mockDbSelectWhere (+7 more)

### Community 192 - "heartbeat-pr-review-gate-replay.test.ts"
Cohesion: 0.11
Nodes (17): GithubWebhookConfig, HeartbeatServiceOptions, allyReviewAlreadyAttestsHead(), ListPrReviewsForAttestation, PrReviewHeadAttestation, allyReview(), bodyAttestsToHead(), buildApp() (+9 more)

### Community 193 - "startServer"
Cohesion: 0.08
Nodes (43): startServer(), applyMigrationsForLabel(), assertCloudDatabaseContract(), ensureMigrations(), formatPendingMigrationSummary(), isPostgresConnectionString(), promptApplyMigrations(), collectPrunable() (+35 more)

### Community 194 - "heartbeat-stop-metadata.ts"
Cohesion: 0.21
Nodes (17): mergeRunStopMetadataForAgent(), isMaxTurnExhaustionRun(), buildHeartbeatRunStopMetadata(), defaultTimeoutSecForAdapter(), hasOwn(), HeartbeatRunOutcome, HeartbeatRunStopMetadata, HeartbeatRunStopReason (+9 more)

### Community 195 - "remote-http-endpoint-guard.ts"
Cohesion: 0.20
Nodes (11): assertPublicRemoteHttpEndpoint(), isPrivateOrReservedIp(), isPrivateOrReservedIpv4(), isPrivateOrReservedIpv6(), LookupResult, lookupWithTimeout(), parseIpv4Address(), parseMappedIpv4Hex() (+3 more)

### Community 196 - "run-scratch.ts"
Cohesion: 0.19
Nodes (13): buildHeartbeatRunScratchEnv(), cleanupHeartbeatRunScratch(), HEARTBEAT_RUN_SCRATCH_MARKER, HeartbeatRunScratch, HeartbeatRunScratchCleanupResult, HeartbeatRunScratchEnvResult, HeartbeatRunScratchMetadata, isPathInside() (+5 more)

### Community 197 - "pr-review-duplicate-issue-guard.ts"
Cohesion: 0.08
Nodes (37): readGithubPrReviewerAgentIds(), __test_buildPrReviewerTaskLockKeys, IssueAssignmentWakeupDeps, prReviewTargetFromIssue(), queueIssueAssignmentWakeup(), WakeupSource, WakeupTriggerDetail, assertNotDuplicatePrReviewIssue() (+29 more)

### Community 198 - "adapter-model-refresh-routes.test.ts"
Cohesion: 0.11
Nodes (14): createApp(), mockAccessService, mockAgentInstructionsService, mockApprovalService, mockBudgetService, mockCompanySkillService, mockEnvironmentService, mockHeartbeatService (+6 more)

### Community 199 - "agent-instructions-routes.test.ts"
Cohesion: 0.12
Nodes (13): createApp(), makeAgent(), makeReflectionCoachAgent(), mockAccessService, mockAgentInstructionsService, mockAgentService, mockBuiltInAgentService, mockCompanySkillService (+5 more)

### Community 200 - "issue-feedback-routes.test.ts"
Cohesion: 0.12
Nodes (14): createApp(), mockAccessService, mockAgentService, mockEnvironmentService, mockExecutionWorkspaceService, mockFeedbackExportService, mockFeedbackService, mockHeartbeatService (+6 more)

### Community 201 - "join-request-dedupe.ts"
Cohesion: 0.54
Nodes (6): collapseDuplicatePendingHumanJoinRequests(), findReusableHumanJoinRequest(), humanJoinRequestIdentity(), JoinRequestLike, nonEmptyTrimmed(), normalizeJoinRequestEmail()

### Community 202 - "issue-recovery-actions.test.ts"
Cohesion: 0.10
Nodes (32): backstopSweepCompletionPath, RECOVERY_SWEEP_COVERED_ISSUE_STATUSES, STRANDED_ASSIGNED_ISSUE_STATUSES, STRANDED_RECOVERY_WAKE_BACKSTOP_FOLD_ONLY_STATUSES, STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES, summarizeStrandedRecoveryHandBackPass(), AnyFn, blockSourceOnFreshIssue() (+24 more)

### Community 203 - "heartbeat-run-scoped-job-liveness-dispatch.test.ts"
Cohesion: 0.07
Nodes (29): EMPTY_ROSTER, logGuardDecision(), MetricsIngestOptions, metricsIngestRoutes(), resolveRoster(), readGuardIds(), readString(), cache (+21 more)

### Community 204 - "execution-policy-bootstrap.ts"
Cohesion: 0.17
Nodes (14): AdapterRegistryEnv, parseAdapterRegistryEnv(), setAdapterDisabled, reconcileAdapterAvailability(), ENTRY, KubernetesEnvironmentConfigInput, applyExecutionPolicyBootstrap(), bootstrapExecutionPolicyFromEnv() (+6 more)

### Community 205 - "__resetMetricsForTest"
Cohesion: 0.04
Nodes (33): body(), BlockerResolvedWakeMetricKey, counters, getBlockerResolvedWakeMetric(), resetBlockerResolvedWakeMetrics(), snapshotBlockerResolvedWakeMetrics(), BRANCH_CLAIM_CONFLICT_DEFERRAL_ATTEMPT_METRIC, BRANCH_CLAIM_CONFLICT_DEFERRALS_METRIC (+25 more)

### Community 206 - "gbrain-client-factory.ts"
Cohesion: 0.15
Nodes (12): AuthbotCredentialEnvelope, AuthbotCredentialResponse, ClientsFile, HttpServerGbrainClient, JsonRpcResponse, OAuthMintBearerOpts, parseGbrainErrorPayload(), parseMcpResponseBody() (+4 more)

### Community 207 - "issueReferenceService"
Cohesion: 0.15
Nodes (20): diffIssueSummaries(), emptySummary(), issuePath(), issueReferenceService(), issueById(), listIssueReferenceSummary(), replaceSourceMentions(), syncAllForCompany() (+12 more)

### Community 208 - "issue-list-truncation-signal.test.ts"
Cohesion: 0.10
Nodes (13): clampIssueListLimit(), ISSUE_LIST_MAX_LIMIT, OPEN_ASSIGNMENT_CENSUS_MAX_AGENT_GROUPS, OPEN_ISSUE_STATUSES, buildApp(), mockAccess, mockIssueService, seedIssues() (+5 more)

### Community 209 - "agent-model-registry-validation.test.ts"
Cohesion: 0.08
Nodes (29): ALLOW_UNLISTED_ADAPTER_MODELS_ENV, allowsUnlistedAdapterModels(), findUnregisteredAdapterModel(), findUnregisteredModel(), introducesModel(), asModels(), claudeK8sStub(), CLI_ALIASES (+21 more)

### Community 210 - "cgroup-memory-metrics.test.ts"
Cohesion: 0.09
Nodes (34): CGROUP_ACTIVE_FILE_COMPONENT, CGROUP_ANON_COMPONENT, CGROUP_FILE_COMPONENT, CGROUP_FILE_DIRTY_COMPONENT, CGROUP_FILE_MAPPED_COMPONENT, CGROUP_FILE_WRITEBACK_COMPONENT, CGROUP_INACTIVE_FILE_COMPONENT, CGROUP_KERNEL_COMPONENT (+26 more)

### Community 212 - "issue-document-restore-routes.test.ts"
Cohesion: 0.13
Nodes (12): createApp(), mockAccessService, mockAgentService, mockDocumentsService, mockHeartbeatService, mockInstanceSettingsService, mockIssueService, mockIssueThreadInteractionService (+4 more)

### Community 213 - "workspace-runtime-routes-authz.test.ts"
Cohesion: 0.13
Nodes (14): createExecutionWorkspaceApp(), createProjectApp(), mockAccessService, mockAssertCanManageExecutionWorkspaceRuntimeServices, mockAssertCanManageProjectWorkspaceRuntimeServices, mockEnvironmentService, mockExecutionWorkspaceService, mockGetTelemetryClient (+6 more)

### Community 214 - "pr-review-request-ageing.ts"
Cohesion: 0.11
Nodes (33): AgedReviewRequest, AgedReviewRequestReport, AgeingPullRequest, AGENT_AUTHOR_LOGINS, AGENT_AUTHOR_SET, ALLY_REVIEW_IDENTITY_LOGINS, ALLY_REVIEW_IDENTITY_SET, ANSWERING_REVIEW_STATES (+25 more)

### Community 215 - "logger.ts"
Cohesion: 0.06
Nodes (67): buildIssueListAnalyzeProbeQuery(), captureIssueListAnalyzeProbe(), ISSUE_LIST_ANALYZE_PROBE_FLAG, ISSUE_LIST_ANALYZE_PROBE_MAX_CAPTURES, ISSUE_LIST_ANALYZE_PROBE_OPTIONS, ISSUE_LIST_ANALYZE_PROBE_TIMEOUT_MS, issueListAnalyzeProbeCapturesTaken(), issueListAnalyzeProbeTerm() (+59 more)

### Community 216 - "dev-server-status.ts"
Cohesion: 0.24
Nodes (10): DevServerHealthStatus, DevServerRestartRequest, getDevServerRestartRequestFilePath(), normalizeStringArray(), normalizeTimestamp(), PersistedDevServerStatus, readPersistedDevServerStatus(), toDevServerHealthStatus() (+2 more)

### Community 217 - "openapi-routes.test.ts"
Cohesion: 0.14
Nodes (21): buildOpenApiSpec, openApiRoutes(), apiPrefixes, CONDITIONAL_INSTANCE_ADMIN_OPERATIONS, createApp(), __dirname, explicitOpenApiCoverageExclusions, HTTP_METHODS (+13 more)

### Community 218 - "heartbeat-dependency-scheduling.test.ts"
Cohesion: 0.18
Nodes (6): DEP_BLOCKED_RETRY_REASON, composeSweepWakeFramePage(), quoteYamlScalar(), renderYamlArray(), mockAdapterExecute, mockGbrainCall

### Community 219 - "execution-allowlist.ts"
Cohesion: 0.23
Nodes (11): evaluateExecutionAllowlist(), ExecutionAllowlistDecision, ExecutionEnvironmentCandidate, ExecutionPolicy, isExecutionForcedToKubernetes(), isKubernetesSandboxEnvironment(), KUBERNETES_PROVIDER_KEY, fakeSandboxEnv (+3 more)

### Community 220 - "visibleIssueCondition"
Cohesion: 0.05
Nodes (60): CompanyUserRow, dayKeyExpr(), isoDay(), loadDailyStats(), loadWindowStats(), PROFILE_WINDOWS, resolveCompanyUser(), slugifyUserPart() (+52 more)

### Community 221 - "dispatch-readiness.ts"
Cohesion: 0.09
Nodes (35): allowsIssueInteractionWake(), BRANCH_CLAIM_RETRY_AT_CONTEXT_KEY, CARRIES_GITHUB_WAKE_CONTEXT_KEY, classifyHeartbeatWakeClass(), classifyQueuedRunForDependencyReap(), contextCarriesGithubWake(), deriveCommentId(), isBranchClaimRetryDeferred() (+27 more)

### Community 222 - "project-checkout-origin-reconciler.ts"
Cohesion: 0.10
Nodes (21): PROJECT_CHECKOUT_ORIGIN_MISMATCH_METRIC, PROJECT_CHECKOUT_ORIGIN_RECONCILE_COMPARED_METRIC, PROJECT_CHECKOUT_ORIGIN_RECONCILE_METRICS_REFRESH_SUCCESS_METRIC, ProjectCheckoutOriginMismatchEntry, setProjectCheckoutOriginMismatchMetrics(), setProjectCheckoutOriginReconcileMetricsRefreshSuccess(), directoryExists(), mapWithConcurrency() (+13 more)

### Community 223 - "plugin-job-scheduler.ts"
Cohesion: 0.08
Nodes (19): PluginRouteJobDeps, PluginJobCoordinator, PluginJobCoordinatorOptions, PluginJobScheduler, PluginJobSchedulerOptions, SchedulerDiagnostics, TriggerJobResult, CompleteJobRunInput (+11 more)

### Community 224 - "isolation-workspace-reaper.ts"
Cohesion: 0.06
Nodes (51): AGENT_WORKSPACE_CLAIM_PREFIX, buildIsolationReclaimPlan(), classifyIsolationWorkspaceAge(), createDbUnreachableAgentCount(), createDbWorkspaceUsageLookup(), DEFAULT_MAX_DELETES_PER_TICK, defaultScheduler, deriveAgentWorkspaceClaimName() (+43 more)

### Community 225 - "approvals-service.test.ts"
Cohesion: 0.09
Nodes (12): ApprovalRecord, expectRejectedWithoutMutation(), mockAgentService, mockLogActivity, mockNotifyHireApproved, readStatus(), withdrawalActor, candidate() (+4 more)

### Community 226 - "recovery-stranded-attendance-batch.test.ts"
Cohesion: 0.12
Nodes (18): PENDING_INTERACTION_MAX_AGE_MS, createStrandedAttendancePrefetch(), windowFor(), windowIdsFor(), DEFAULT_STRANDED_ATTENDANCE_PREFETCH_TTL_MS, DEFAULT_STRANDED_ATTENDANCE_PREFETCH_WINDOW, IssueAttendanceEvidence, StrandedAttendancePrefetch (+10 more)

### Community 227 - "environment-custom-image-terminal-sessions.ts"
Cohesion: 0.13
Nodes (17): readFutureDate(), readNullableDate(), requireFutureCustomImageSetupExpiry(), EnvironmentCustomImageTerminalConnectionClose, EnvironmentCustomImageTerminalPayloadValidationFailureCode, environmentCustomImageTerminalSessionStore, hashTerminalSessionToken(), minDate() (+9 more)

### Community 228 - "services/company-skill-policy.ts"
Cohesion: 0.08
Nodes (26): companySkillPolicyService(), evaluate(), get(), hasLegacyBroadMutationGrant(), replace(), reset(), resolveAgentPrincipal(), decision() (+18 more)

### Community 229 - "plugin-managed-agents.ts"
Cohesion: 0.19
Nodes (27): adapterPreference(), applyInstructionTemplateVariables(), bindingExternalId(), declarationPatch(), declaredInstructionFiles(), fallbackAdapterType(), managedMetadata(), normalizeAdapterType() (+19 more)

### Community 230 - "plugin-managed-skills.ts"
Cohesion: 0.21
Nodes (22): buildDeclaredSkillFiles(), buildDefaultMarkdown(), buildPackageFiles(), buildSkillDefaults(), canonicalSkillKey(), pluginKeySlug(), pluginManagedSkillService(), declarationFor() (+14 more)

### Community 231 - "execution-workspace-per-run-isolation.test.ts"
Cohesion: 0.38
Nodes (5): createTempRepo(), execFileAsync, realizeRun(), runGit(), tempRoots

### Community 232 - "approval-routes-idempotency.test.ts"
Cohesion: 0.17
Nodes (13): createAgentApp(), createApp(), createRouteDb(), fileLivenessEscalation(), mockAccessService, mockApprovalService, mockDeferredActivityPublish, mockEscalationCreate() (+5 more)

### Community 233 - "approval-withdraw-routes.test.ts"
Cohesion: 0.17
Nodes (9): boardActor, createAppWithActor(), createRouteDb(), mockAccessService, mockApprovalService, mockHeartbeatService, mockIssueApprovalService, mockLogActivity (+1 more)

### Community 234 - "company-portability.test.ts"
Cohesion: 0.11
Nodes (11): accessSvc, agentInstructionsSvc, agentSvc, assetSvc, companySkillSvc, companySvc, issueSvc, projectSvc (+3 more)

### Community 235 - "docker-opencode-runtime-pin.test.ts"
Cohesion: 0.13
Nodes (13): agentRuntimeBake, agentRuntimeImagesWorkflow, designerDockerfile, designerPackageLock, dockerAgentWorkflow, dockerDesignerWorkflow, dockerWorkflow, prWorkflow (+5 more)

### Community 236 - "done-gate-durable-artifact.test.ts"
Cohesion: 0.17
Nodes (3): createApp(), LOW_TRUST_REVIEW_PRESET, patchToDone()

### Community 237 - "environment-selection-route-guards.test.ts"
Cohesion: 0.20
Nodes (10): buildApp(), createIssueApp(), createProjectApp(), mockCompanyService, mockEnvironmentService, mockIssueReferenceService, mockIssueService, mockLogActivity (+2 more)

### Community 238 - "isolation-reclaim-job.ts"
Cohesion: 0.05
Nodes (67): main(), ParsedArgs, parseReclaimArgs(), parseReclaimPlan(), runReclaimExecutor(), stderrLogger, buildIsolationReclaimJobManifest(), DEFAULT_RECLAIM_ACTIVE_DEADLINE_SECONDS (+59 more)

### Community 239 - "routines-routes.test.ts"
Cohesion: 0.15
Nodes (11): createApp(), mockAccessService, mockAnnotationService, mockGetTelemetryClient, mockLogActivity, mockRoutineService, mockTrackRoutineCreated, pausedRoutine (+3 more)

### Community 240 - "approval-gate-reconciler.ts"
Cohesion: 0.09
Nodes (33): gateAlreadyTerminalRefusal(), announcementBody(), announcementIdempotencyKey(), announcementMetadata(), ApprovalGateReconcileResult, ApprovalGateReconcilerOptions, ApprovalGateReconcilerScheduler, approvalGatesEquivalent() (+25 more)

### Community 241 - "stranded-blocked-issue-reconciler.ts"
Cohesion: 0.08
Nodes (34): createIssueDependencyReadiness(), hasValidBlockerMonitor(), listBlockedIssueAutoResumeSuppressions(), listCurrentBlockerIssueIdsFor(), listIssueDependencyReadinessMap(), listPendingFinalizeBlockerIssueIds(), lockIssuesForUpdate(), recomputeBlockedIssuesStatusIfReady() (+26 more)

### Community 242 - "buildOpenApiDocument"
Cohesion: 0.20
Nodes (8): buildOpenApiDocument(), isZodSchema(), jsonBody(), normalizeContent(), normalizeResponses(), OpenAPIRegistry, paramsSchemaFromPath(), registerCurrentRoute()

### Community 243 - "routes/projects.ts"
Cohesion: 0.05
Nodes (87): appendWithCap, maskWorkspaceRuntimeTextForRead(), maskWorkspaceStrategyShellTextForRead(), withholdWorkspaceOperationCapturedOutput(), getAccessibleResource(), runTranscriptReadGate(), executionWorkspaceRoutes(), assertRuntimeManageAllowed() (+79 more)

### Community 244 - "runtime-api.ts"
Cohesion: 0.56
Nodes (9): buildRuntimeApiCandidateUrls(), choosePrimaryRuntimeApiUrl(), collectReachableInterfaceHosts(), formatOrigin(), isLinkLocalHost(), isLoopbackHost(), isWildcardHost(), normalizeHost() (+1 more)

### Community 245 - "pluginRegistryService"
Cohesion: 0.08
Nodes (18): main(), readStdin(), LinearWebhookFixture, loadLinearWebhookFixtures(), sanitizeLinearWebhookFixture(), sanitizeLinearWebhookValue(), SECRET_HEADER_NAMES, PluginErrorStatusEntry (+10 more)

### Community 246 - "routineService"
Cohesion: 0.09
Nodes (35): incrementRoutineDispatchMetric(), mapRoutineDescriptionDocument(), mapRoutineRevision(), nextResultText(), routineService(), appendRoutineRevision(), assertRoutineAccess(), createWebhookSecret() (+27 more)

### Community 247 - "renderMetrics"
Cohesion: 0.02
Nodes (76): __test_resolvePostedReviewObservation, TIMER_PRE_DISPATCH_EXCLUSION_INTERVAL_MS, TIMER_PRE_DISPATCH_EXCLUSION_SOURCE, AGENT_START_LOCK_PHASE_SECONDS_METRIC, COLD_IN_REVIEW_ISSUE_METRICS_REFRESH_SUCCESS_METRIC, COLD_IN_REVIEW_ISSUE_OLDEST_AGE_METRIC, COLD_IN_REVIEW_LEADER_SCOPED_SELECTOR, coldInReviewLeaderScopedExpr() (+68 more)

### Community 248 - "codex-auth-reconciliation.ts"
Cohesion: 0.31
Nodes (8): ApiKeyBinding, asRecord(), classifyApiKeyBinding(), CodexAuthReconciliationSummary, readPlainEnvValue(), reconcileCodexLocalManagedHomesOnStartup(), AgentRow, managedAgentHome()

### Community 249 - "deriveSkillExportDirCandidates"
Cohesion: 0.33
Nodes (10): appendSkillExportDirSuffix(), buildSkillExportDirMap(), deriveLocalExportNamespace(), derivePrimarySkillExportDir(), deriveSkillExportDirCandidates(), hashSkillValue(), normalizeExportPathSegment(), normalizeSkillKey() (+2 more)

### Community 250 - "accepted-interaction-outcome-sweep.ts"
Cohesion: 0.11
Nodes (23): ACCEPTED_OUTCOME_SWEEP_KINDS, AcceptedInteractionOutcomeBucketReport, AcceptedInteractionOutcomeReport, AcceptedInteractionOutcomeSample, AcceptedInteractionOutcomeSource, bucketFor(), buildAcceptedInteractionOutcomeReport(), ClassifiedRow (+15 more)

### Community 251 - "scheduler-lease.ts"
Cohesion: 0.17
Nodes (21): PLUGIN_HOLDER_FORWARDED_HEADER, recordSchedulerLeaseState(), acquireSchedulerLease(), firstRow(), HEARTBEAT_TIMER_LEASE, LeaseDb, leaseHolderUrlResolver(), readSchedulerLeaseHolderId() (+13 more)

### Community 252 - "workspace-operation-log-store.ts"
Cohesion: 0.12
Nodes (10): createLocalFileWorkspaceOperationLogStore(), ensureDir(), readFileRange(), resolveWithin(), WorkspaceOperationLogFinalizeSummary, WorkspaceOperationLogHandle, WorkspaceOperationLogReadOptions, WorkspaceOperationLogReadResult (+2 more)

### Community 253 - "github-api-refusal-metric.test.ts"
Cohesion: 0.10
Nodes (15): GITHUB_API_HELD_METRIC, GITHUB_API_REFUSALS_METRIC, GITHUB_API_REQUESTS_BY_ROUTE_METRIC, GITHUB_API_REQUESTS_METRIC, KNOWN_GITHUB_API_REFUSAL_REASONS, KNOWN_GITHUB_API_REFUSAL_RESOURCES, OTHER_GITHUB_API_REFUSAL_RESOURCE, UNKNOWN_GITHUB_API_REFUSAL_RESOURCE (+7 more)

### Community 254 - "document-annotation-routes.test.ts"
Cohesion: 0.17
Nodes (10): annotationComment, annotationThread, createApp(), documentPayload, mockAnnotationService, mockDocumentService, mockHeartbeatService, mockIssueReferenceService (+2 more)

### Community 255 - "external-object-routes.test.ts"
Cohesion: 0.18
Nodes (7): createApp(), makeIssue(), mockAccessService, mockAgentService, mockExternalObjectsService, mockInstanceSettingsService, mockIssueService

### Community 256 - "issue-activity-events-routes.test.ts"
Cohesion: 0.17
Nodes (9): createApp(), defaultBoardActor, mockAccessService, mockFeedbackService, mockHeartbeatService, mockInstanceSettingsService, mockIssueService, mockLogActivity (+1 more)

### Community 257 - "isPlainRecord"
Cohesion: 0.19
Nodes (28): asBoolean(), asString(), buildManifestFromPackageFiles(), buildPortableCatalogProvenance(), buildYamlFile(), clonePortableRecord(), deriveManifestSkillKey(), derivePortableCommentAuthorType() (+20 more)

### Community 258 - "middleware/index.ts"
Cohesion: 0.03
Nodes (54): httpLogger, createApp(), mockBumpAgentImagesForCompany, createApp(), mockAccessService, mockAgentService, mockBoardAuthService, mockLogActivity (+46 more)

### Community 259 - "project-goal-telemetry-routes.test.ts"
Cohesion: 0.18
Nodes (9): mockAccessService, mockEnvironmentService, mockGetTelemetryClient, mockGoalService, mockLogActivity, mockProjectService, mockSecretService, mockTelemetryTrack (+1 more)

### Community 260 - "routine-document-annotation-routes.test.ts"
Cohesion: 0.17
Nodes (10): annotationComment, annotationThread, createApp(), descriptionDocument, mockAnnotationService, mockLogActivity, mockRoutineService, routine (+2 more)

### Community 261 - "agent-scope-pinned-config-keys-routes.test.ts"
Cohesion: 0.10
Nodes (15): createApp(), hire(), mockAccessService, mockAgentService, mockBuiltInAgentService, mockEnvironmentService, mockFindServerAdapter, mockLogActivity (+7 more)

### Community 262 - "ccrotate-state-hook.ts"
Cohesion: 0.40
Nodes (9): adapterToTarget(), doExport(), doImport(), exitWith(), loadPluginIdOrExit(), PersistedSnapshot, readSnapshot(), runCcrotate() (+1 more)

### Community 263 - "exportBundle"
Cohesion: 0.10
Nodes (25): bufferToPortableBinaryFile(), buildEnvInputMap(), buildMarkdown(), buildOrgTreeFromManifest(), buildReferencedSkillMarkdown(), buildSkillSourceEntry(), classifyPortableFileKind(), collectRedactedPaths() (+17 more)

### Community 264 - "plugin-secrets-handler.ts"
Cohesion: 0.11
Nodes (27): versionMaterialHasValueDigest(), assertSecretRefBinding(), coerceLegacySecretRef(), countUuidValues(), createPluginSecretsHandler(), authorizeBoundSecret(), lookupBinding(), resolveBoundSecret() (+19 more)

### Community 265 - "workspace-response-withholding-guard.test.ts"
Cohesion: 0.08
Nodes (33): classifyProjectValue(), collectProjectRowLocals(), collectWorkspaceBearingLocals(), collectWorkspaceServiceReceivers(), COVERED_ROUTE_MODULES, elideMaskedCalls(), ENV_BOUNDARY_PINS, ENV_LOCAL_WITHHOLDING_HELPERS (+25 more)

### Community 266 - "workspace-reuse-refusal-class.ts"
Cohesion: 0.10
Nodes (26): setWorkspaceReuseRefusalMetricsRefreshSuccess(), setWorkspaceReuseRefusalWindowMetrics(), WORKSPACE_REUSE_REFUSAL_METRICS_REFRESH_SUCCESS_METRIC, WORKSPACE_REUSE_REFUSAL_WINDOW_METRIC, compareProjectCheckoutOrigin(), normalizeRepoIdentity(), ProjectCheckoutOriginVerdict, classifyWorkspaceReuseRefusal() (+18 more)

### Community 267 - "branch-run-claims.ts"
Cohesion: 0.18
Nodes (14): acquireBranchRunClaim(), BranchClaimConflictError, BranchClaimReadDb, BranchRunClaim, canonicalizeGitRemoteIdentity(), computeBranchClaimKey(), getHeartbeatRunState(), isConstraintConflict() (+6 more)

### Community 268 - "http-metrics-transient-db-sqlstate.test.ts"
Cohesion: 0.05
Nodes (48): composeRouteLabel(), httpMetricsMiddleware(), InstrumentableResponse, INSTRUMENTED, isApiPath(), isEmptyListBody(), TRANSIENT_DB, TransientDbResponseTag (+40 more)

### Community 269 - "dev-runner-snapshot.test.ts"
Cohesion: 0.33
Nodes (3): readdirSync(), statSync(), tempRoots

### Community 270 - "env"
Cohesion: 0.14
Nodes (18): bootstrapDevRunnerWorktreeEnv(), expandHomePrefix(), isLinkedGitWorktreeCheckout(), parseEnvFile(), repairStaleMigratedWorktreeEnvEntries(), resolveDefaultWorktreeHome(), resolveHomeAwarePath(), resolveWorktreeEnvFilePath() (+10 more)

### Community 271 - "badRequest"
Cohesion: 0.06
Nodes (45): badRequest(), parseRunCreatedAtWindow(), activationEntityTypeBody(), cloudUpstreamRoutes(), optionalString(), stringBody(), stringQuery(), assertCloudTenantCaller() (+37 more)

### Community 272 - "issue-comment-effects.ts"
Cohesion: 0.11
Nodes (32): claimEffect(), COMMENT_EFFECT_KINDS, CommentEffectIntent, CommentEffectKind, CommentEffectRow, completeEffect(), DEFAULT_CLAIM_LEASE_MS, EFFECT_EXHAUSTED_RETRY_DELAY_MS (+24 more)

### Community 273 - "invite-accept-existing-member.test.ts"
Cohesion: 0.20
Nodes (6): accessServiceMock, ACTIVE_INVITE_EXPIRES_AT, createApp(), createAppWithActor(), logActivityMock, QueryHooks

### Community 274 - "issue-closed-workspace-routes.test.ts"
Cohesion: 0.15
Nodes (9): assigneeAgentActor, boardActor, createApp(), mockAccessService, mockExecutionWorkspaceService, mockHeartbeatService, mockIssueService, mockLogActivity (+1 more)

### Community 275 - "project-routes-env.test.ts"
Cohesion: 0.18
Nodes (8): createApp(), mockAccessService, mockEnvironmentService, mockGetTelemetryClient, mockLogActivity, mockProjectService, mockSecretService, mockWorkspaceOperationService

### Community 276 - "model-profile-hint.ts"
Cohesion: 0.11
Nodes (28): toIssueActiveRunRow(), isPlanningOnlyRecoveryContextSnapshot(), isStatusOnlyRecoveryContextSnapshot(), PLANNING_ONLY_RECOVERY_GUARD_CONTEXT, readRecoveryRunWriteClass(), RECOVERY_GUARD_CONTEXT_KEYS, RECOVERY_MODEL_PROFILE_HINT_KEYS, RECOVERY_MODEL_PROFILE_KEY (+20 more)

### Community 277 - "accessRoutes"
Cohesion: 0.06
Nodes (43): tooManyRequests(), accessRoutes(), assertInstanceAdmin(), getInviteCompanyBranding(), getInviteLogoAsset(), actorHasActiveUserMembership(), buildCliAuthApprovalPath(), buildInviteOnboardingManifest() (+35 more)

### Community 278 - "issue-repo-binding-guard.ts"
Cohesion: 0.14
Nodes (14): BOUND_SOURCE_LABEL, BoundRepo, codeSpan(), CompanyWorkspaceRow, evaluateIssueRepoBinding(), EvaluateIssueRepoBindingInput, formatIssueRepoBindingComment(), issueRepoBindingCommentIdempotencyKey() (+6 more)

### Community 279 - "terminal-gate-reconciler.ts"
Cohesion: 0.07
Nodes (40): ISSUE_MONITOR_DISPATCH_WATCHDOG_GATE_PREFIX, adjudicableGateSignals(), armedMonitorNextCheckAt(), buildTerminalGateHumanOnlyComment(), buildTerminalGateResolvedComment(), CandidateRow, defaultScheduler, gateSignalDigest() (+32 more)

### Community 280 - "cases-routes.test.ts"
Cohesion: 0.12
Nodes (17): base64UrlDecode(), base64UrlEncode(), createLocalAgentJwt(), defaultRunJwtTtlSeconds(), deriveCompanySigningKey(), jwtConfig(), JwtHeader, LocalAgentJwtClaims (+9 more)

### Community 281 - "approval-enforcement-reconciler.ts"
Cohesion: 0.11
Nodes (25): APPROVAL_ENFORCEMENT_DRIFT_ORIGIN_KIND, ApprovalCandidate, ApprovalCursor, approvalCursorFrom(), ApprovalEnforcementReconcileResult, ApprovalEnforcementReconcilerScheduler, AssertionEnforcementState, BudgetPolicyAmountAssertion (+17 more)

### Community 282 - "workspace-dir-claim.ts"
Cohesion: 0.17
Nodes (23): acquireWorkspaceDirClaim(), ClaimOwnerLiveness, classifySettledClaimAfterLostRace(), classifyWorkspaceDirClaim(), describeWorkspaceDirClaimRefusal(), electClaimSuccessor(), errnoOf(), formatWorkspaceDirClaim() (+15 more)

### Community 283 - "agent-run-health.ts"
Cohesion: 0.24
Nodes (7): AgentRunHealthInput, AgentRunHealthOptions, AgentRunHealthResult, AgentRunHealthSignal, evaluateAgentRunHealth(), WHY: heartbeat.list() orders by desc(createdAt) and truncates to a limit., NOW

### Community 284 - "managed-checkout-push-guard.ts"
Cohesion: 0.11
Nodes (29): defaultRunGit(), ensureExcluded(), ensureManagedCheckoutRejectsPushes(), execFile, isInside(), isTracked(), ManagedCheckoutPushGuardResult, ManagedCheckoutPushGuardState (+21 more)

### Community 285 - "agent-inbox-lite.ts"
Cohesion: 0.06
Nodes (34): issueListProbeLimit(), resolveIssueListTruncation(), AGENT_INBOX_LITE_STATUS_FILTER, AgentInboxLiteInput, InboxIssue, IssuesService, loadAgentInboxLite(), RecoveryActionsService (+26 more)

### Community 286 - "parseIssueExecutionState"
Cohesion: 0.13
Nodes (22): hasExecutionParticipant(), hasScheduledMonitor(), isPendingIssueThreadInteractionReviewPath(), assertAgentInReviewReviewPath(), classifySourceRecoveryRevalidation(), isLapsedMonitorRearmPatch(), summarizeIssueMonitor(), dispatchWatchdogRearmDelayMs() (+14 more)

### Community 287 - "approval-payload-edit-routes.test.ts"
Cohesion: 0.10
Nodes (17): boardActor, createAppWithActor(), createRouteDb(), mockAccessService, mockApprovalService, mockGetPullRequestGate, mockGetWorkflowRun, mockHeartbeatService (+9 more)

### Community 288 - "importBundle"
Cohesion: 0.08
Nodes (31): applySelectedFilesToSource(), collectAgentSafeImportPolicyErrors(), applyImportedAgentPermissionGrants(), buildPreview(), importBundle(), previewImport(), resolveImportedAssigneeAgentId(), detectDirectToMainBundleWarnings() (+23 more)

### Community 289 - "issue-park-expiry.ts"
Cohesion: 0.08
Nodes (19): hasLiveDeliberatePark(), isDeliberateParkActive(), isIssueParkExpiryWakeStatus(), ISSUE_PARK_EXPIRED_WAKE_REASON, ISSUE_PARK_EXPIRY_WAKE_STATUSES, IssueParkExpiryWakeStatus, IssueParkHandoffInput, issueParkOwesDestroyedHandoff() (+11 more)

### Community 290 - "environmentRoutes"
Cohesion: 0.13
Nodes (18): environmentRoutes(), assertCanAccessInstanceEnvironments(), assertCanReadSecretsForDraftProbe(), assertCustomImageCompanyAccess(), canReadFullInstanceEnvironment(), environmentDeleteBlockMessage(), logEnvironmentCustomImageActivity(), logInstanceEnvironmentActivity() (+10 more)

### Community 291 - "heartbeat-timer-suppression-park-bypass.test.ts"
Cohesion: 0.11
Nodes (4): PenstockAvailabilityGate, PenstockAvailabilityGateCheckInput, PenstockAvailabilityGateResult, mockAdapterExecute

### Community 292 - "summarySlotService"
Cohesion: 0.11
Nodes (34): mapDocument(), mapRevision(), mapSlot(), ResolvedSelector, scopeLabel(), SUMMARIZER_BUILT_IN_KEY, SummaryGenerateActor, SummarySlotRow (+26 more)

### Community 293 - "agent-hires-instructions-materialize.test.ts"
Cohesion: 0.20
Nodes (8): createApp(), mockAccessService, mockApprovalService, mockCompanySkillService, mockIssueApprovalService, mockLogActivity, mockSecretService, mockSyncInstructionsBundleConfigFromFilePath

### Community 294 - "cpu-profile.ts"
Cohesion: 0.18
Nodes (19): CPU_FLIGHT_RECORDER_PRODUCTION_OPTS, CPU_PROFILE_EXTENSION, CPU_PROFILE_SENTINEL_BASENAME, CpuProfile, CpuProfileSummary, maybeDumpStallFlightRecording(), maybeTakeCpuProfile(), onRecorder() (+11 more)

### Community 295 - "built-in-agent-routes.test.ts"
Cohesion: 0.18
Nodes (8): allowDecision(), builtInState(), createApp(), mockAccessService, mockBuiltInAgentService, mockInstanceSettingsService, mockLogActivity, stateWithMetadata()

### Community 296 - "codex-local-execute.test.ts"
Cohesion: 0.22
Nodes (4): CapturePayload, codexHomeOverrides, fakeCodexAuthJson, LogEntry

### Community 297 - "issueRecoveryActionService"
Cohesion: 0.13
Nodes (14): issueRecoveryActionService(), dischargeActionsWithRestoredExecution(), escalateExpiredWakeHorizons(), getActiveForIssue(), getById(), listActiveForIssues(), resolveActiveForIssue(), retireWakeAction() (+6 more)

### Community 298 - "run-secret-redaction.ts"
Cohesion: 0.08
Nodes (31): isSyntheticNonProgressRunLogChunk(), compactRunLogChunk(), MAX_PERSISTED_LOG_CHUNK_CHARS, redactInlineBase64ImageData(), sanitizeRunLogChunkForStorage(), orderedSecrets(), redactSecretValuesFromText(), ALWAYS_REDACT_MIN_LENGTH (+23 more)

### Community 299 - "agent-profile-change-gate-mixing.test.ts"
Cohesion: 0.06
Nodes (22): createApp(), mockAccessService, mockActivityService, mockHeartbeatService, mockIssueService, createApp(), mockAccessService, mockAgentService (+14 more)

### Community 300 - "instrumentation.ts"
Cohesion: 0.16
Nodes (7): bootstrapOtel(), ExporterProtocol, importExporter(), instrumentationReady, resolveProtocol(), shutdownInstrumentation(), importFreshInstrumentation()

### Community 301 - "http-log-policy.ts"
Cohesion: 0.09
Nodes (31): buildHttpLogProps(), createHttpLogger(), hasEntries(), LoggedRequest, LoggedResponse, normalizePath(), shouldOmitRequestBodyFromLog(), shouldSilenceHttpSuccessLog() (+23 more)

### Community 302 - "issue-update-comment-wakeup-routes.test.ts"
Cohesion: 0.12
Nodes (19): commentEffectLedger, createApp(), drizzleTableName, lastSelectedTable, ledgerRows, makeIssue(), mockCommentEffects, mockGetActiveCompanyMembership (+11 more)

### Community 303 - "issue-blocker-diagnostics-routes.test.ts"
Cohesion: 0.05
Nodes (19): CompanyRow, createApp(), Db, issuePrefix(), seed(), seedWithSecrets(), AgentRow, CompanyRow (+11 more)

### Community 304 - "managed-checkout-partial-clone.ts"
Cohesion: 0.12
Nodes (25): countMissingObjects(), defaultRunGit(), describePartialCloneConfig(), ensureManagedCheckoutCanServeClones(), execFile, ManagedCheckoutPartialCloneResult, ManagedCheckoutPartialCloneState, MissingObjectCounter (+17 more)

### Community 305 - "ccrotate-capacity-retry.ts"
Cohesion: 0.03
Nodes (66): CAPACITY_ESCALATION_AFTER_MS, CAPACITY_ESCALATION_HEADROOM_RATIO, CapacityEscalationPlan, CCROTATE_CAPACITY_DECISION_KEYS, CCROTATE_CAPACITY_FIRST_DEFERRED_AT_KEY, CCROTATE_CAPACITY_MAX_PARK_MS, CCROTATE_CAPACITY_MIN_PARK_MS, CCROTATE_CAPACITY_OVERRIDE_KEYS (+58 more)

### Community 306 - "zoned-cron.ts"
Cohesion: 0.12
Nodes (25): assertTimeZone(), isSubHourlyCronExpression(), nextCronTickInTimeZone(), buildCronMask(), CronMask, daysInMonth(), getZonedMinuteFormatter(), getZonedMinuteParts() (+17 more)

### Community 307 - "approval-budget-assertion-required.test.ts"
Cohesion: 0.11
Nodes (15): createAgentApp(), createRouteDb(), createUserApp(), fileCard(), mockAccessService, mockApprovalService, mockDeferredActivityPublish, mockHeartbeatService (+7 more)

### Community 308 - "issue-wake-diagnostics-routes.test.ts"
Cohesion: 0.09
Nodes (19): ISSUE_WAKE_DIAGNOSTIC_KNOWN_REASONS, DeferredWakeReopenEligibility, LOCKLESS_DEFERRED_WAKE_DEPENDENCY_BLOCKED_ERROR, LOCKLESS_DEFERRED_WAKE_PROMOTED_ERROR, locklessDeferredWakeDisposition, locklessDeferredWakeTerminalError(), readNonEmptyString(), WAKE_COMMENT_IDS_KEY (+11 more)

### Community 309 - "builtInAgentService"
Cohesion: 0.10
Nodes (58): assertAdapterAllowed(), assertKnownBuiltInAgentModel(), builtInAgentService(), autoProvisionBundledAgents(), bundleResourceStates(), createOrResetRoutine(), currentInstructionFiles(), defaultProvisionInput() (+50 more)

### Community 310 - "invite-rate-limit.ts"
Cohesion: 0.21
Nodes (6): createInviteRateLimiter(), INVITE_RATE_LIMIT_MAX_REQUESTS, INVITE_RATE_LIMIT_WINDOW_MS, InviteRateLimiter, InviteRateLimitResult, createApp()

### Community 311 - "startup-banner.ts"
Cohesion: 0.17
Nodes (17): readConfigFile(), resolveDefaultConfigPath(), resolveDefaultLogsDir(), resolveServerLogDir(), findConfigFileFromAncestors(), resolvePaperclipConfigPath(), resolvePaperclipEnvPath(), ansi (+9 more)

### Community 312 - "plugin-event-bus.ts"
Cohesion: 0.11
Nodes (12): createPluginEventBus(), emit(), matchesPattern(), passesFilter(), PluginEventBus, PluginEventBusEmitResult, ScopedPluginEventBus, Subscription (+4 more)

### Community 313 - "process-loss-classification.ts"
Cohesion: 0.39
Nodes (6): buildProcessLossCapture(), classifyProcessLoss(), ProcessLossCapture, ProcessLossClassification, ProcessLossJobLiveness, ProcessLossSignals

### Community 314 - "foreign-commit-notice.ts"
Cohesion: 0.16
Nodes (18): AGENT_AUTHOR_EMAIL_DOMAINS, agentUrlKeyFromAuthorEmail(), buildForeignCommitNoticeBody(), CommitAuthorRef, CommitSkipReason, ForeignCommit, foreignCommitNoticeIdempotencyKey(), ForeignCommitSelection (+10 more)

### Community 315 - "isolation-reclaim-self.ts"
Cohesion: 0.21
Nodes (15): imageRepositoryOf(), mountCoversPath(), readInClusterReclaimSelfPodIdentity(), readReclaimSelfPodIdentity(), ReadReclaimSelfPodIdentityOptions, ReclaimSelfPodIdentity, ReclaimSelfPodIdentityResult, resolveSelfDataClaimName() (+7 more)

### Community 316 - "environment-live-ssh.test.ts"
Cohesion: 0.50
Nodes (7): describeLiveSsh, readOptionalSecret(), resolveEnvLabStatePath(), resolveSshConfig(), startEnvLabForTest(), tryEnvLabFixture(), tryExplicitConfig()

### Community 317 - "heartbeat-zombie-guard.test.ts"
Cohesion: 0.13
Nodes (13): describeIntervalOverrunCoalesceBypass(), filterIntervalOverrunCoalesceTarget(), filterZombieCoalesceTarget(), isCoalesceTargetPastHeartbeatInterval(), isZombieRun(), resolveStalledCoalesceBudgetMs(), STALLED_COALESCE_BYPASS_SNAPSHOT_KEY, STALLED_COALESCE_INTERVAL_MULTIPLE (+5 more)

### Community 318 - "process-crash-guard-exit.test.ts"
Cohesion: 0.14
Nodes (12): MAX_WRITE_WAIT_MS, CrashResult, fixture, here, LATE_BACKPRESSURE_RUN, PREFILL_RUN, readRemainingStderr(), runFixtureWithStalledStderr() (+4 more)

### Community 319 - "security-audit-overrides.test.ts"
Cohesion: 0.29
Nodes (6): copyLockfileFixture(), execFileAsync, repoRoot, repoRootPath, rootPackageJson, serverPackageJson

### Community 320 - "pod-log-sweeper.ts"
Cohesion: 0.16
Nodes (14): createDbRunStatusLookup(), isReapablePodLogPath(), listDir(), Logger, POD_LOG_MAX_DELETES_PER_TICK, POD_LOG_RETENTION_MS, POD_LOG_SWEEP_NOT_BEFORE, podLogDirs() (+6 more)

### Community 321 - "agent-pinned-config-keys-survive-heartbeat-mock.test.ts"
Cohesion: 0.12
Nodes (15): createApp(), mockAccessService, mockAgentService, mockBuiltInAgentService, mockEnvironmentService, mockFindServerAdapter, mockHeartbeatTotally(), mockLogActivity (+7 more)

### Community 322 - "agent-shell-guard.ts"
Cohesion: 0.06
Nodes (53): AgentShellCommandDecision, classifyAgentShellCommand(), CMD_END_RE, CMD_START_RE, COMMAND_BUILTIN_LAUNCHER_RE, COMMAND_POSITION_RE, ENV_BULK_ACCESS_RE, ENV_LAUNCHER_ARGUMENT_RE (+45 more)

### Community 323 - "attachment-types.ts"
Cohesion: 0.14
Nodes (13): allowedPatterns, DEFAULT_ALLOWED_TYPES, DEFAULT_ATTACHMENT_CONTENT_TYPE, INLINE_ATTACHMENT_TYPES, isAllowedContentType(), isInlineAttachmentContentType(), matchesContentType(), MAX_ATTACHMENT_BYTES (+5 more)

### Community 324 - "logActivity"
Cohesion: 0.03
Nodes (102): CURRENT_USER_REDACTION_TOKEN, CurrentUserCandidates, CurrentUserRedactionOptions, defaultHomeDirs(), defaultUserNames(), escapeRegExp(), getDefaultCurrentUserCandidates(), isPlainObject() (+94 more)

### Community 325 - "zodToOpenApiSchema"
Cohesion: 0.43
Nodes (7): applyNumberChecks(), applyStringChecks(), isOptionalSchema(), parametersFromSchema(), pipeInner(), unwrapSchema(), zodToOpenApiSchema()

### Community 326 - "openrouter/execute.ts"
Cohesion: 0.13
Nodes (17): AGENT_TOOLS, callOpenRouter(), ChatMessage, execAsync, execute(), executeToolCall(), walk(), sanitize() (+9 more)

### Community 327 - "company-export-readme.ts"
Cohesion: 0.43
Nodes (6): generateOrgChartMermaid(), generateReadme(), mermaidEscape(), mermaidId(), ROLE_LABELS, skillSourceLabel()

### Community 328 - "environment-capabilities-k8s.test.ts"
Cohesion: 0.11
Nodes (17): createApp(), currentActor, mockAccessService, mockAgentService, mockEnvironmentCustomImageService, mockEnvironmentService, mockExecutionWorkspaceService, mockInstanceSettingsService (+9 more)

### Community 329 - "collectEvidence"
Cohesion: 0.10
Nodes (35): choosePrimaryTrigger(), classifyNoExecutableTurnRun(), coerceDate(), deliberateParkWindow(), deliberatePendingMonitor(), dominantErrorCode(), isDominantEpisodeShare(), isMonitorSuppressionActor() (+27 more)

### Community 330 - "lifecycle-hook-command-audit.ts"
Cohesion: 0.07
Nodes (40): assertEnvironmentSelectionForCompany(), assertCanManageInstanceSettings(), auditPatchedHookCommands(), instanceSettingsRoutes(), assertProjectEnvironmentSelection(), auditConfiguredHookCommandsOnBoot(), auditHookCommands(), basenameOf() (+32 more)

### Community 331 - "fd-class-metrics.ts"
Cohesion: 0.12
Nodes (22): boundedDirLabel(), boundedSegment(), classifyFdTarget(), CollectFdClassOptions, collectFdClassSnapshot(), FD_CLASS_MAX_ENTRIES, FD_CLASS_MAX_SEGMENT_CHARS, FD_CLASS_MAX_SERIES (+14 more)

### Community 332 - "boardAuthService"
Cohesion: 0.11
Nodes (26): BOARD_API_KEY_TTL_MS, boardApiKeyExpiresAt(), boardAuthService(), approveCliAuthChallenge(), assertCurrentBoardKey(), cancelCliAuthChallenge(), createCliAuthChallenge(), createNamedBoardApiKey() (+18 more)

### Community 333 - "pluginCapabilityValidator"
Cohesion: 0.08
Nodes (7): CapabilityCheckResult, FEATURE_CAPABILITIES, LAUNCHER_PLACEMENT_CAPABILITIES, OPERATION_CAPABILITIES, pluginCapabilityValidator, UI_SLOT_CAPABILITIES, baseManifest

### Community 334 - "pen3142-live-event-transcript-scope.test.ts"
Cohesion: 0.09
Nodes (9): connectSubscriber(), connectWithKey(), FakeClientSocket, FakeUpgradeSocket, keyDb(), mockDecide, mockLogActivity, mockPublishAudit (+1 more)

### Community 335 - "orphaned-run-terminal-result.ts"
Cohesion: 0.18
Nodes (13): locatePodLogArtifact(), OrphanedRunTerminalResult, readOptionalString(), readOrphanedRunTerminalResult(), readTerminalResult(), resultEventReportsSuccess(), runLogBasePath(), TERMINAL_RESULT_READ_DEADLINE_MS (+5 more)

### Community 336 - "setupEnvironmentCustomImageTerminalWebSocketServer"
Cohesion: 0.12
Nodes (13): clientSafeErrorMessage(), closeClient(), createSsh2EnvironmentCustomImageSshConnector(), EnvironmentCustomImageSshConnector, errorStatus(), handleClientFrame(), parseTerminalDimension(), parseTerminalPath() (+5 more)

### Community 337 - "setup-supertest.ts"
Cohesion: 0.20
Nodes (8): INSTANCE_ROOT_ARTIFACT_STORE_ENV_VARS, require, SupertestServer, SupertestTest, SupertestTestConstructor, SupertestTestInstance, viWithPatchFlag, WaitForOptions

### Community 338 - "isPlainRecord"
Cohesion: 0.22
Nodes (19): childNodesForIndex(), childNodesForKey(), containsMask(), designatedIdentityKey(), expandSchemaNodes(), hasUnsupportedSchemaKeyword(), identityOccurrences(), identityValue() (+11 more)

### Community 339 - "strand-comment-provider-capacity.test.ts"
Cohesion: 0.10
Nodes (19): PROVIDER_CAPACITY_MAX_HORIZON_MS, createPassTimer(), record(), summary(), time(), PassTimer, PassTimingSummary, percentile() (+11 more)

### Community 340 - "queued-run-age-metrics.ts"
Cohesion: 0.04
Nodes (55): deferWroteQueuedAtSql(), HeartbeatWakeClass, QUEUE_ENTERED_AT_CONTEXT_KEY, queueEnteredAtSql(), MAX_TURN_CONTINUATION_MAX_DELAY_MS, DEFERRED_ISSUE_EXECUTION_WAKE_AGE_METRICS_REFRESH_SUCCESS_METRIC, DEFERRED_ISSUE_EXECUTION_WAKE_OLDEST_AGE_METRIC, normalizeQueuedRunClaimRefusalArm() (+47 more)

### Community 341 - "agent-secret-bindings.ts"
Cohesion: 0.62
Nodes (6): AgentSecretBindingSyncService, asRecord(), collectSecretRefs(), collectUserSecretRefs(), secretBindingSignaturesByPath(), syncAgentAdapterEnvBindings()

### Community 342 - "readPortableCatalogProvenance"
Cohesion: 0.60
Nodes (5): asCatalogString(), isCatalogRecord(), PORTABLE_CATALOG_PROVENANCE_STRING_KEYS, readCatalogStringList(), readPortableCatalogProvenance()

### Community 343 - "gbrain-client-factory.test.ts"
Cohesion: 0.20
Nodes (7): BearerSource, createServerGbrainClient(), NullBearer, resolveBearerSource(), StaticBearer, clientWithFetch(), FAKE_CLIENTS_JSON

### Community 344 - "zoned-cron-equivalence.test.ts"
Cohesion: 0.13
Nodes (20): assertTimeZone(), floorToMinute(), getZonedMinuteFormatter(), getZonedMinuteParts(), matchesCronMinute(), nextCronTickInTimeZone(), WEEKDAY_INDEX, zonedMinuteFormatterCache (+12 more)

### Community 345 - "pen3142-run-transcript-scope.test.ts"
Cohesion: 0.09
Nodes (17): boardActor, createApp(), createAppWithDb(), createWorkspaceApp(), mockAgentService, mockDecide, mockExecutionWorkspaceService, mockHeartbeatService (+9 more)

### Community 346 - "approval-link-requested-by-self.test.ts"
Cohesion: 0.12
Nodes (12): attachViaCreateRoute(), attachViaLinkRoute(), createApp(), createRouteDb(), mockAccessService, mockAgentService, mockApprovalService, mockHeartbeatService (+4 more)

### Community 347 - "successful-run-handoff-state.ts"
Cohesion: 0.17
Nodes (14): listSuccessfulRunHandoffStates(), successfulRunHandoffStateFromActivity(), listSuccessfulRunHandoffMapForIssues(), readSuccessfulRunHandoffFromActivity(), hydrateSuccessfulRunHandoffLiveness(), resolveSuccessfulRunHandoffForLaterContinuation(), resolveSuccessfulRunHandoffForTerminalIssues(), SUCCESSFUL_RUN_HANDOFF_LIVE_RUN_STATUSES (+6 more)

### Community 348 - "routes/routines.ts"
Cohesion: 0.09
Nodes (38): ENV_VALUE_MASK, maskBinding(), maskEnvBindings(), plainValueOf(), restoreMaskedEnvBindings(), PROJECT_ENV_VALUE_MASK, maskRoutineEnv(), maskRoutineEnvelopeEnv() (+30 more)

### Community 349 - "budgets.ts"
Cohesion: 0.20
Nodes (17): budgetApprovalIdempotencyKey(), BudgetBurnEstimate, buildPolicySummary(), createIncidentIfNeeded(), hydrateIncidentRows(), budgetStatusFromObserved(), buildApprovalPayload(), computeWindowBurn() (+9 more)

### Community 350 - "services/costs.ts"
Cohesion: 0.16
Nodes (11): BudgetServiceHooks, consumptionCentsExpr, consumptionCentsSum, CostAgentFilter, CostDateRange, costService(), currentUtcMonthWindow(), getMonthlySpendTotal() (+3 more)

### Community 352 - "docker-entrypoint.test.ts"
Cohesion: 0.47
Nodes (5): ENTRYPOINT, execFileAsync, installStubs(), runEntrypoint(), writeStub()

### Community 353 - "heartbeat-issue-liveness-escalation.test.ts"
Cohesion: 0.11
Nodes (14): BACKSTOP_CANDIDATES_SKIPPED_METRIC, BACKSTOP_SWEEP_COMPLETED_METRIC, ABANDONED_LIVENESS_RECOVERY_MARKER, DEFAULT_LIVENESS_ABANDONED_RECOVERY_MS, DEFAULT_LIVENESS_REESCALATION_COOLDOWN_MS, DEFAULT_LIVENESS_UNCHANGED_TARGET_SUPPRESSION_MS, STALE_LIVENESS_ESCALATION_AUTO_RESOLVE_MARKER, enableAutoRecovery() (+6 more)

### Community 354 - "pipeline-case-outputs.ts"
Cohesion: 0.14
Nodes (23): buildCaseContextMarkdown(), contentPath(), contextFetchHint(), DELIVERABLE_TITLE_PATTERNS, deliverableDocumentRank(), downloadPath(), formatPipelineCaseOutputContextMarkdown(), normalizePreviewText() (+15 more)

### Community 355 - "buildPortableProjectWorkspaces"
Cohesion: 0.24
Nodes (10): buildPortableProjectWorkspaces(), containsAbsolutePathFragment(), containsSystemDependentPathValue(), derivePortableProjectWorkspaceKey(), execFileAsync, inferPortableWorkspaceGitMetadata(), readGitOutput(), readGitRemoteUrl() (+2 more)

### Community 356 - "issue-comment-effect-outbox-routes.test.ts"
Cohesion: 0.11
Nodes (14): BOARD_ACTOR, CommentEffectProcessor, createApp(), ledger, LedgerRow, mockCommentEffects, mockGetActiveCompanyMembership, mockHeartbeatService (+6 more)

### Community 357 - "pipelines-service.test.ts"
Cohesion: 0.13
Nodes (15): loadPipelineDescendantActiveWorkCounts(), PIPELINE_CASE_EVENTS_MAX_LIMIT, PIPELINE_CONTEXT_PACK_EVENT_LIMIT, PipelineActor, app(), plantedStageConfig(), seedCarrier(), seedCompany() (+7 more)

### Community 358 - "issue-liveness.test.ts"
Cohesion: 0.31
Nodes (7): waiting(), blockedBlocker(), blocks, deadEnd(), issue(), manager, monitorOnlyIssue()

### Community 359 - "approval-create-issue-link-authorization.test.ts"
Cohesion: 0.11
Nodes (10): createApp(), createRouteDb(), mockAccessService, mockApprovalService, mockHeartbeatService, mockIssueApprovalService, mockIssueService, mockLogActivity (+2 more)

### Community 360 - "pull-request-work-products.ts"
Cohesion: 0.07
Nodes (30): buildPullRequestWorkProductFields(), OPEN_PULL_REQUEST_WORK_PRODUCT_STATUSES, PULL_REQUEST_WORK_PRODUCT_METADATA_REPAIRED_BY_RECONCILER, PULL_REQUEST_WORK_PRODUCT_METADATA_SOURCE, PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST, PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST_ACTOR_ID, pullRequestExternalId(), pullRequestHasMerged() (+22 more)

### Community 361 - "linear-webhook.test.ts"
Cohesion: 0.40
Nodes (4): createWebhookApp(), parseWebhookPatch(), PRIORITY_MAP, STATUS_MAP

### Community 362 - "kkroo-bundled-plugins.ts"
Cohesion: 0.21
Nodes (16): autoConfigureAlertmanagerFromEnv(), autoConfigureLinearFromEnv(), BootstrapContext, compareVersions(), enableBundledPlugin(), FetchInternal, forceReinstallLocalPlugin(), installKkrooLocalPlugins() (+8 more)

### Community 363 - "dev-watch-ignore.ts"
Cohesion: 0.70
Nodes (3): addIgnorePath(), resolveServerDevWatchIgnorePaths(), toGlobstarPath()

### Community 364 - "first-admin-claim.ts"
Cohesion: 0.50
Nodes (3): claimFirstInstanceAdmin(), FirstAdminClaimResult, FirstAdminTransaction

### Community 365 - "approval-link-route-equivalence.test.ts"
Cohesion: 0.13
Nodes (12): attachViaCreateRoute(), attachViaLinkRoute(), createApp(), createRouteDb(), mockAccessService, mockAgentService, mockApprovalService, mockHeartbeatService (+4 more)

### Community 366 - "applyDocumentFixups"
Cohesion: 0.60
Nodes (5): applyDocumentFixups(), applyOperationStatusOverride(), isBoardOnlyOperation(), operationKey(), resolveOperationAuthLevel()

### Community 367 - "heartbeat-hintless-transient-upstream.test.ts"
Cohesion: 0.07
Nodes (30): allocationFaultStatusGate(), BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS, didRunSnapshotHitGatewayAllocationFault(), isImmediatePredecessorRepeatGatewayAllocationFault(), readExternalLifecycleProviderCapacityRefusal(), isGatewayAllocationFault(), isHintlessTransientUpstreamFault(), isRepeatedGatewayAllocationFault() (+22 more)

### Community 368 - "pr-review-request-ageing-producer.ts"
Cohesion: 0.18
Nodes (12): DigestSection, formatPullRequestRef(), buildPrReviewRequestAgeingSection(), LoadedReviewState, PR_REVIEW_REQUEST_AGEING_SECTION_KEY, prReviewRequestAgeingProducer, renderEscalationBlock(), renderMalformedBlock() (+4 more)

### Community 369 - "approval-agent-config-authz-routes.test.ts"
Cohesion: 0.12
Nodes (17): boardActor, createAppWithActor(), createRouteDb(), decideAsConfiguringPeer(), decideBy(), decideWithAgentConfigRead(), expectCommandsWithheld(), mockAccessService (+9 more)

### Community 370 - "done-gate.ts"
Cohesion: 0.60
Nodes (3): DoneGateInput, hasPrLinkEvidence(), shouldBlockNarratedDone()

### Community 371 - "heartbeat-stale-queue-invalidation.test.ts"
Cohesion: 0.21
Nodes (9): mockAdapterExecute, resumeContinuationRetry(), seedCompanyAndAgent(), seedContinuationSummary(), SeedOptions, seedParkedContinuationRetry(), seedQueuedRun(), SeedResult (+1 more)

### Community 372 - "plugin-config-write-race.test.ts"
Cohesion: 0.20
Nodes (8): createApp(), createRaceDb(), acquireAdvisoryLock(), deferred(), mockSecretService, registryFor, store, TxHandle

### Community 373 - "authorization-service.test.ts"
Cohesion: 0.24
Nodes (9): actorPrincipal(), buildFixture(), createAgent(), createCompany(), createIssue(), createProject(), grantAgentPermission(), IssueAction (+1 more)

### Community 374 - "routine-fire-gap-metrics.test.ts"
Cohesion: 0.10
Nodes (20): PROCESS_MAPPING_COUNT_METRIC, ROUTINE_DISPATCH_METRIC, ROUTINE_FIRE_GAP_METRICS_REFRESH_SUCCESS_METRIC, ROUTINE_FIRE_INTERVAL_METRIC, ROUTINE_LAST_DONE_FIRE_AGE_METRIC, ROUTINE_LAST_FIRE_START_AGE_METRIC, setRoutineFireGapMetrics(), setRoutineFireGapMetricsRefreshSuccess() (+12 more)

### Community 375 - "routines-service.test.ts"
Cohesion: 0.12
Nodes (20): AGENT_HEALTH_RECEIPT_KEY_LIKE_PATTERN, buildSchedulerFailureHeartbeatKey(), parseAgentHealthReceiptWindowKey(), describeSearchedWindow(), dispositionClause(), issueUiLink(), isWithinWindow(), postRoutineDispatchFailureHeartbeat() (+12 more)

### Community 376 - "issue-comment-mention-fallback-routes.test.ts"
Cohesion: 0.11
Nodes (14): BOARD_ACTOR, CommentEffectProcessor, createApp(), ledger, LedgerRow, mockCommentEffects, mockGetActiveCompanyMembership, mockHeartbeatService (+6 more)

### Community 377 - "agent-budget-mirror-write.test.ts"
Cohesion: 0.14
Nodes (13): agentActor, agentRow, baseAgent, boardActor, createApp(), createDbStub(), mockAccessService, mockAgentService (+5 more)

### Community 378 - "graceful-shutdown-exit.test.ts"
Cohesion: 0.40
Nodes (4): fixture, here, serverRoot, tsx

### Community 379 - "invite-create-route.test.ts"
Cohesion: 0.60
Nodes (4): createApp(), createDbStub(), logActivityMock, registerModuleMocks()

### Community 380 - "invite-summary-route.test.ts"
Cohesion: 0.29
Nodes (3): ACTIVE_INVITE_EXPIRES_AT, createApp(), mockStorage

### Community 381 - "issue-comment-unkeyed-outbox-routes.test.ts"
Cohesion: 0.11
Nodes (14): BOARD_ACTOR, CommentEffectProcessor, createApp(), ledger, LedgerRow, mockCommentEffects, mockGetActiveCompanyMembership, mockHeartbeatService (+6 more)

### Community 382 - "mcp-seed-scrub-coverage.test.ts"
Cohesion: 0.14
Nodes (10): Coverage, EntryShape, jobManifestPath, repoRoot, resolveEntryShapes(), SCRUBBING_GATEWAY_HOSTS, SEED_COVERAGE, SeedEntry (+2 more)

### Community 383 - "stacked-pr-auto-retarget.test.ts"
Cohesion: 0.17
Nodes (10): buildApp(), linkPullRequest(), mockListOpenPrsByBase, mockResolveBranchState, mockResolveMergedBase, mockResolveMergeShape, post(), seedCompany() (+2 more)

### Community 384 - "access-column-projections.test.ts"
Cohesion: 0.22
Nodes (8): membershipColumns, principalGrantColumns, Access, Exactly, GrantRow, ListedMemberRow, MemberRow, mutation()

### Community 385 - "agent-hire-source-issue-authorization.test.ts"
Cohesion: 0.15
Nodes (10): createApp(), createDb(), mockAccessService, mockAgentService, mockApprovalService, mockIssueApprovalService, mockIssueService, mockLogActivity (+2 more)

### Community 386 - "taskWatchdogService"
Cohesion: 0.21
Nodes (15): buildStoppedFingerprintComment(), isTerminalIssueStatus(), isWatchdogReviewDisposition(), stoppedFingerprintMetadata(), taskWatchdogService(), ensureReusableWatchdogIssue(), evaluateWatchdog(), findTaskWatchdogIssue() (+7 more)

### Community 387 - "issue-monitor-scheduler.test.ts"
Cohesion: 0.12
Nodes (12): ISSUE_MONITOR_DISPATCH_LAPSE_MS, ISSUE_MONITOR_DISPATCH_WATCHDOG_MAX_WAIT_MS, ISSUE_MONITOR_LIVE_CONSUMER_MAX_AGE_MS, ISSUE_MONITOR_TRIGGERED_STALL_GRACE_MS, monitorState(), cleanupRows(), createHeartbeatWithClaimRace(), heartbeatSideEffectFingerprint() (+4 more)

### Community 388 - "key"
Cohesion: 0.10
Nodes (17): COMPANY_SEARCH_RATE_LIMIT_MAX_REQUESTS, COMPANY_SEARCH_RATE_LIMIT_WINDOW_MS, CompanySearchRateLimitActor, CompanySearchRateLimiter, CompanySearchRateLimitResult, createCompanySearchRateLimiter(), key(), findWakeIdempotencyReceipt() (+9 more)

### Community 389 - "agent-live-run-routes.test.ts"
Cohesion: 0.12
Nodes (10): createApp(), mockAccessDecide, mockAgentService, mockHeartbeatService, mockInstanceSettingsService, mockIssueService, mockLogActivity, mockWorkspaceOperationService (+2 more)

### Community 390 - "readPenstockCapacity"
Cohesion: 0.29
Nodes (10): capacityEndpointUnavailable(), defaultCapacityRetry(), denyObservation(), inconclusiveCapacityReadback(), isAuthoritativeCapacityReason(), isProbeAuthFault(), logProbeAuthFault(), PenstockAvailabilityGateLogger (+2 more)

### Community 391 - "chain-pass-timing.ts"
Cohesion: 0.17
Nodes (9): createRecoveryChainTimer(), RECOVERY_CHAIN_PASS_TIMING_MESSAGE, RECOVERY_CHAIN_TIMING_MESSAGE, RecoveryChainPassOutcome, RecoveryChainPassRecord, RecoveryChainTimer, RecoveryChainTimerOptions, harness() (+1 more)

### Community 392 - "HEARTBEAT.md -- CEO Heartbeat Checklist"
Cohesion: 0.17
Nodes (11): 1. Identity and Context, 2. Local Planning Check, 3. Approval Follow-Up, 4. Get Assignments, 5. Checkout and Work, 6. Delegation, 7. Fact Extraction, 8. Exit (+3 more)

### Community 393 - "task-watchdog-scope.ts"
Cohesion: 0.32
Nodes (7): AgentRunActor, isPlainRecord(), IssueScopeTarget, readString(), readTaskWatchdogContext(), TASK_WATCHDOG_ORIGIN_KIND, TaskWatchdogMutationScope

### Community 394 - "heartbeat-workspace-finalize-branch.test.ts"
Cohesion: 0.14
Nodes (8): adapterExecute, createGitRepo(), Db, drainInFlightExecutions(), execFileAsync, Heartbeat, runGit(), seedRunTarget()

### Community 395 - "createToolGatewayService"
Cohesion: 0.04
Nodes (111): parseRemoteHttpEndpoint(), remoteEndpoint(), asRecord(), auditSafeEndpoint(), createToolGatewayService(), allowPrivateRemoteEndpoints(), allTools(), approvalRequiredInstructions() (+103 more)

### Community 396 - "services/runtime-prompt.ts"
Cohesion: 0.17
Nodes (10): runtimePromptRoutes(), mockReadRuntimePrompt, MAX_RUNTIME_PROMPT_BYTES, readRuntimePrompt(), RUNTIME_PROMPT_TTL_MS, RuntimePromptIdentity, runtimePromptPath(), stageRuntimePrompt() (+2 more)

### Community 399 - "docker-onboard-smoke-contract.test.ts"
Cohesion: 0.50
Nodes (3): repoRoot, smokeScript, smokeWorkflow

### Community 401 - "approval-payload-title-guard.test.ts"
Cohesion: 0.29
Nodes (10): findPayloadProperty(), isApprovalsInsertValuesCall(), listSourceFiles(), objectHasTitleKey(), payloadObjectLiteralsOf(), propertyNameIs(), scanFile(), visit() (+2 more)

### Community 402 - "openclaw-invite-prompt-route.test.ts"
Cohesion: 0.25
Nodes (8): createApp(), createDbStub(), createSelectChain(), mockAccessService, mockAgentService, mockBoardAuthService, mockLogActivity, mockStorage

### Community 403 - "workspace-dir-claims.ts"
Cohesion: 0.24
Nodes (15): claimBodySchema, DEFAULT_CLAIM_ROOTS, isInsideRootInclusive(), isStrictlyInsideRoot(), realRoots(), refuseUnresolvablePath(), releaseBodySchema, resolveWorkspaceClaimRoots() (+7 more)

### Community 404 - "documentAnnotationService"
Cohesion: 0.12
Nodes (9): ActorInput, CaseDocumentRow, commentSelect, documentAnnotationService(), assertLinkedIssueComment(), IssueDocumentRow, RoutineDocumentRow, snapshotFromThread() (+1 more)

### Community 405 - "sandbox-provider-runtime.ts"
Cohesion: 0.09
Nodes (35): createSandboxEnvironmentDriver(), cleanupObsoleteReusableSandboxLeases(), destroyReusableSandboxLease(), releasePluginBackedSandboxLease(), resolvePluginSandboxRuntimeConfig(), resolvePluginSandboxRpcTimeoutMs(), reusableLeaseCanBeCleanedUp(), sandboxConfigForLeaseMetadata() (+27 more)

### Community 406 - "Ally — Consolidated PR Review"
Cohesion: 0.18
Nodes (10): Ally — Consolidated PR Review, Critical Issues (0), Important Issues (0), On the one open gate, Prior Findings Dispositioned (2), Re-verified at this head (fresh, not carried forward), Recommended Action, Strengths (+2 more)

### Community 408 - "values"
Cohesion: 0.22
Nodes (6): values(), chartDir, BUDGET_PATH, readNumber(), readValuesInt(), VALUES_PATH

### Community 409 - "issue-runtime-service-command-masking.test.ts"
Cohesion: 0.22
Nodes (8): createApp(), makeQueryChain(), makeRuntimeService(), makeWorkspace(), mockAccessService, mockAgentService, mockExecutionWorkspaceService, mockIssueService

### Community 410 - "issue-list-assignee-filter-routes.test.ts"
Cohesion: 0.17
Nodes (7): __clearIssueListResponseCacheForTests(), __getIssueListResponseCacheSizeForTests(), ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES, createApp(), seedCloudTenantMember(), createApp(), seedFixture()

### Community 411 - "isolation-reclaim-job-port.ts"
Cohesion: 0.22
Nodes (8): createInClusterIsolationReclaimJobPort(), createIsolationReclaimJobPort(), IsolationReclaimJobPortClients, RECLAIM_JOB_NAME_LABEL, RECLAIM_PORT_LOG_TIMEOUT_MS, RECLAIM_PORT_REQUEST_TIMEOUT_MS, Recorded, STATUS_SHAPES

### Community 412 - "heartbeat-cancelled-monitor-recovery.test.ts"
Cohesion: 0.13
Nodes (5): CLEARED_AT, GATE_SIGNALS, InertLine, LONG_PAST_CLEARED_AT, MonitorResidue

### Community 413 - "live-events.ts"
Cohesion: 0.11
Nodes (14): emitter, LiveEventListener, LiveEventPayload, publishGlobalLiveEvent(), subscribeCompanyLiveEvents(), toLiveEvent(), captureActivityEvents(), captureActivityEvents() (+6 more)

### Community 421 - "human-gated-gate-revalidation-wiring.test.ts"
Cohesion: 0.20
Nodes (3): humanGatedAgeingProducer, collect(), NOW

### Community 425 - "file"
Cohesion: 0.21
Nodes (12): Agent, api(), backfillAgentBundles(), backfillOne(), BackfillResult, main(), readWakePreflight(), sleep() (+4 more)

### Community 426 - "blocked-inbox-count-list-parity.test.ts"
Cohesion: 0.31
Nodes (6): createCompany(), EXTERNAL_WAIT_DECLARATION, insertIssue(), parkDeclaredEarly(), seedExternallyParkedRowWithCoveredBlocker(), seedParkedRows()

### Community 427 - "collectClassifierInput"
Cohesion: 0.16
Nodes (12): wakeRequestTargetsAnyIssueCondition(), issueIdFromRunContext(), issueIdFromWakePayload(), readNonEmptyString(), collectClassifierInput(), collectCompletedRunIssueIds(), loadWatchdogSubtreeIssues(), revalidateMutationScope() (+4 more)

### Community 428 - "issue-monitor-convergence-guard.test.ts"
Cohesion: 0.23
Nodes (13): buildIssueMonitorTriggeredPatch(), computeIssueMonitorGateFingerprint(), evaluateIssueMonitorConvergence(), normalizeGateToken(), normalizeIssueMonitorConvergenceThreshold(), normalizeIssueMonitorGateSignals(), arm(), checkAt() (+5 more)

### Community 431 - "ac-policy-sweep.ts"
Cohesion: 0.24
Nodes (11): AcPolicyCandidateClassification, AcPolicyIssueRef, AcPolicyStaleCandidate, classifyAcPolicyStaleCandidate(), formatAcPolicyStaleDashboardSections(), formatHumanClock(), formatIssueRef(), partitionAcPolicyStaleCandidates() (+3 more)

### Community 433 - "scrape-metrics-collector.test.ts"
Cohesion: 0.15
Nodes (9): DB, refreshAcceptedInteractionOutcomeMetrics, refreshApprovalQueueMetrics, refreshDeferredIssueExecutionWakeAgeMetrics, refreshExternalRuntimeReservationMetrics, refreshExternalRuntimeReservationStrandMetrics, refreshOverdueScheduledRetryAgeMetrics, refreshQueuedRunAgeMetrics (+1 more)

### Community 437 - "app.ts"
Cohesion: 0.03
Nodes (79): hermesGatewayAgentConfigurationDoc, acceptsGzip(), createApp(), createPrecompressedStaticMiddleware(), isDatabaseConnectionUnavailableError(), pluginStateFingerprint(), pluginStateSnapshot(), PRECOMPRESSED_STATIC_EXTENSIONS (+71 more)

### Community 438 - "issue-tree-hold-metrics.ts"
Cohesion: 0.21
Nodes (12): ActivePauseHoldRow, activePauseHoldsGauge(), AGE_BUCKETS, AgeBucket, countActivePauseHolds(), ISSUE_TREE_ACTIVE_PAUSE_HOLDS_METRIC, IssueTreeHoldCollectorOptions, setActivePauseHolds() (+4 more)

### Community 442 - "github-fetch.ts"
Cohesion: 0.08
Nodes (35): classifyGithubApiRoute(), classifyGithubRefusal(), classifyGithubRefusalResource(), countGithubApiAttempt(), countGithubApiHeld(), countGithubRefusal(), GITHUB_FETCH_DEADLINE_MS, GITHUB_REQUEST_TIMEOUT_MS (+27 more)

### Community 446 - "environment-run-orchestrator.test.ts"
Cohesion: 0.19
Nodes (10): makeEnvironment(), makeExecutionWorkspace(), makeLease(), makeRealizeInput(), mockAdapterExecutionTargetToRemoteSpec, mockBuildWorkspaceRealizationRequest, mockLogActivity, mockResolveEnvironmentExecutionTarget (+2 more)

### Community 447 - "heartbeat-reviewer-evidence-live-head.test.ts"
Cohesion: 0.21
Nodes (9): _resetInstallationTokenCache(), FakeReview, graphQlReviewsEnvelope(), h, isReviewsQuery(), jsonResponse(), PRIVATE_KEY_PEM, { privateKey } (+1 more)

### Community 450 - "extractEnforcementAssertions"
Cohesion: 0.27
Nodes (11): stampPriors(), asArray(), asFiniteNumber(), asNonEmptyString(), asRecord(), extractEnforcementAssertions(), readAmountCents(), readPriorAmountCents() (+3 more)

### Community 460 - "unprocessable"
Cohesion: 0.04
Nodes (117): notFound(), unprocessable(), assertAgentDefaultEnvironmentSelection(), normalizeAgentReference(), assertBuiltInAgentsEnabled(), assertEnabled(), validatePolicyBody(), assertActiveUserMembership() (+109 more)

### Community 461 - "pr-review-state-reconciler.test.ts"
Cohesion: 0.11
Nodes (16): buildPluginInstallArgs(), execFileAsync, npmInstallPlugin(), npmMock, tornSharedStore(), writeInstalledPackageVersion(), writeLockfileVersion(), ghFetchMock (+8 more)

### Community 462 - "issue-stale-execution-lock-routes.test.ts"
Cohesion: 0.20
Nodes (5): createApp(), pendingReviewExecutionState(), seedCompanyAgentAndRuns(), seedPendingReviewIssueOwnedByRun(), seedPendingReviewStageIssue()

### Community 463 - "plugin-manifest-validator.ts"
Cohesion: 0.22
Nodes (5): ManifestParseFailure, ManifestParseResult, ManifestParseSuccess, pluginManifestValidator, SUPPORTED_VERSIONS

### Community 464 - "plugin-state-store.ts"
Cohesion: 0.15
Nodes (16): normalizeGbrainRecallStatus(), recordGbrainRecallOutcome(), assertIdentifier(), assertPluginFencingGeneration(), FENCING_GENERATION_LOST_CODE, PluginFencingPreconditionInput, quoteIdentifier(), ResolvedPluginFencingPrecondition (+8 more)

### Community 465 - "event-loop-stall-log.ts"
Cohesion: 0.22
Nodes (8): EventLoopDelayHistogram, EventLoopStallLogOptions, resolveStallThresholdMs(), setEventLoopStallListener(), startEventLoopStallLogging(), blockEventLoop(), sleep(), stallTheLoop()

### Community 466 - "embedded-postgres.ts"
Cohesion: 0.03
Nodes (26): seedIssue(), seedPromotedIssue(), LAPSED_UNTIL(), ATTRIBUTED_SUB_STAGES, listManagedAgentJobsMock, probeAgentPodActivityMock, readAgentJobRunStatusByNameMock, createApp() (+18 more)

### Community 467 - "approval-enforcement-reconciler.test.ts"
Cohesion: 0.18
Nodes (9): BUDGET_POLICY_AMOUNT_ASSERTION, diffEnforcementAssertions(), EnforcedBudgetPolicy, parseJsonBodyStrict(), AMOUNT_MOVED_AFTER_DECISION, AMOUNT_UNMOVED_SINCE_DECISION, CARD_6F45844E_DECIDED_AT, CARD_6F45844E_EXACT_CHANGES (+1 more)

### Community 468 - "heartbeat-post-terminal-run-event.test.ts"
Cohesion: 0.08
Nodes (19): registerServerAdapter(), HEARTBEAT_POST_TERMINAL_RUN_EVENT_DROPPED_METRIC, adapterExecute, execFile, mockDeleteAgentJobExact, mockHasActiveJobForAgent, mockListAgentJobRunStatuses, mockListLiveAgentJobRunIds (+11 more)

### Community 469 - "PluginWorkerHandle"
Cohesion: 0.16
Nodes (4): PluginWorkerHandle, ApiTierPluginWorkerError, createApiTierPluginWorkerManagerStub(), WorkerDiagnostics

### Community 470 - "issue-monitor-queue-lock.ts"
Cohesion: 0.67
Nodes (3): AdvisoryLockDb, lockIssueMonitorQueue(), withIssueMonitorQueueLock()

### Community 471 - "routes/decision-training.ts"
Cohesion: 0.15
Nodes (18): createSchema, decisionTrainingRoutes(), exampleIdSchema, parseExampleId(), previewSchema, requireExampleOwner(), requireHumanUser(), sourceKindSchema (+10 more)

### Community 472 - "Ally — Consolidated PR Review"
Cohesion: 0.25
Nodes (7): Ally — Consolidated PR Review, Critical Issues (0), Important Issues (0), Prior Findings Dispositioned (1), Recommended Action, Strengths, Suggestions (0)

### Community 473 - "human-gated-gate-revalidation-backfill.test.ts"
Cohesion: 0.25
Nodes (4): NOW, Stub, StubInteraction, StubIssue

### Community 474 - "startup-filesystem-io.test.ts"
Cohesion: 0.40
Nodes (4): repoRoot, serverSource, statefulSet, tempDirs

### Community 476 - "ceo/AGENTS.md"
Cohesion: 0.29
Nodes (6): Delegation (critical), Keeping work moving, Memory and Planning, References, Safety Considerations, What you DO personally

### Community 478 - "penstock-availability-gate.test.ts"
Cohesion: 0.33
Nodes (4): createPenstockAvailabilityGate(), gateWith(), gateWith(), log

### Community 479 - "Ally — Consolidated PR Review"
Cohesion: 0.29
Nodes (6): Ally — Consolidated PR Review, Critical Issues (0), Important Issues (0), Recommended Action, Strengths, Suggestions (2)

### Community 480 - "companySkillService"
Cohesion: 0.04
Nodes (130): assertImportedSkillKeyAllowed(), asString(), auditInstalledSkillBytes(), buildMissingRuntimeSourceDetail(), buildSkillRuntimeName(), builtInSkillTestRunTemplate(), bundledFolderLabel(), companySkillService() (+122 more)

### Community 482 - "pod-failure-label-corpus.test.ts"
Cohesion: 0.29
Nodes (4): executePath, FIXTURE_PATTERNS, repoRoot, testsDir

### Community 483 - "issue-telemetry-routes.test.ts"
Cohesion: 0.17
Nodes (9): createApp(), mockAgentService, mockDb, mockDbSelect, mockDbSelectFrom, mockDbSelectWhere, mockGetTelemetryClient, mockIssueService (+1 more)

### Community 484 - "renderYamlBlock"
Cohesion: 0.53
Nodes (6): compareYamlKeys(), isEmptyObject(), orderedYamlEntries(), renderFrontmatter(), renderYamlBlock(), renderYamlScalar()

### Community 485 - "workspaceFileResourceService"
Cohesion: 0.44
Nodes (14): candidateFromProjectWorkspace(), isHttpStatus(), normalizeWorkspaceRelativePath(), workspaceFileResourceService(), discoverUniqueProjectWorkspaceMatch(), getIssue(), list(), listCandidates() (+6 more)

### Community 486 - "plugin-worker-invocation-scope.cjs"
Cohesion: 0.40
Nodes (5): pendingNested, readline, rl, send(), sendNestedHostRequest()

### Community 487 - "billing-classification.ts"
Cohesion: 0.35
Nodes (9): CASH_ZEROING_BILLING_TYPE, DIRECT_METERED_BILLING_TYPES, isBrokeredLane(), isPenstockBaseUrl(), LaneBillingInput, normalizeLedgerBillingType(), PROVIDER_BASE_URL_ENV, readEnvString() (+1 more)

### Community 488 - "pipeline-stage-workspace-runtime-authz.test.ts"
Cohesion: 0.14
Nodes (11): AGENT_ACTOR, BOARD_ACTOR, createPipelineApp(), MASKED_ECHO, mockAccessService, mockDb, mockLogActivity, mockPipelineService (+3 more)

### Community 489 - "heartbeat-run-summary.ts"
Cohesion: 0.33
Nodes (9): buildHeartbeatRunIssueComment(), HEARTBEAT_RUN_RESULT_OUTPUT_MAX_CHARS, HEARTBEAT_RUN_RESULT_SUMMARY_MAX_CHARS, HEARTBEAT_RUN_SAFE_RESULT_JSON_MAX_BYTES, mergeHeartbeatRunResultJson(), readCommentText(), readNumericField(), summarizeHeartbeatRunResultJson() (+1 more)

### Community 490 - "startup-dispatch-isolation.test.ts"
Cohesion: 0.33
Nodes (4): analyzeRecoveryIife(), ESCAPE_CALLS, repoRoot, serverSource

### Community 491 - "reflection-coach/AGENTS.md"
Cohesion: 0.40
Nodes (4): Applying changes (permission is gated, not automatic), Core responsibilities, Execution contract, Hard boundaries

### Community 492 - "Recent agent reflection sweep"
Cohesion: 0.40
Nodes (4): Hard limits for this routine, Output, Recent agent reflection sweep, What this run must do

### Community 493 - "summarizer/AGENTS.md"
Cohesion: 0.40
Nodes (4): Core responsibilities, Cost discipline, Execution contract, Hard boundaries

### Community 494 - "Refresh stale summary slots"
Cohesion: 0.40
Nodes (4): Hard limits for this routine, Output, Refresh stale summary slots, What this run must do

### Community 495 - "metrics-route-no-db.test.ts"
Cohesion: 0.40
Nodes (3): APP_SOURCE, DB_REFRESHES, INLINE_REFRESHES

### Community 496 - "reviewer-wake-outcome-log-fields.test.ts"
Cohesion: 0.50
Nodes (4): OutcomeLine, outcomeLines(), strippedSource(), WEBHOOK_SOURCE

### Community 497 - "SOUL.md -- CEO Persona"
Cohesion: 0.50
Nodes (3): SOUL.md -- CEO Persona, Strategic Posture, Voice and Tone

### Community 498 - "Wake Pre-flight (do this FIRST when woken)"
Cohesion: 0.50
Nodes (3): Fall-through write protocol, Short-circuit protocol, Wake Pre-flight (do this FIRST when woken)

### Community 499 - "app-plugin-takeover-resync.test.ts"
Cohesion: 0.20
Nodes (9): boot(), BOOT_ROWS, bootLoaded(), fakeDb, handleIds, loader, pluginRows, state (+1 more)

### Community 503 - "unclaimable-queued-run-reap-postgres.test.ts"
Cohesion: 0.24
Nodes (6): counters, DepBlockedMetricKey, getDepBlockedMetric(), resetDepBlockedMetrics(), snapshotDepBlockedMetrics(), UNCLAIMABLE_QUEUED_RUN_REAP_MIN_AGE_MS

### Community 504 - "readNonEmptyString"
Cohesion: 0.27
Nodes (13): assertMonitorArmingAllowedByRunContext(), cancelScheduledRetrySupersededByComment(), resolveRunIssueWorkspaceInheritanceSource(), queueResolvedInteractionContinuationWakeup(), readCheckboxSelectionForWake(), readConfirmationResultForWake(), readInteractionWithdrawalReason(), readNonEmptyString() (+5 more)

### Community 511 - "fetchIssueSearchData"
Cohesion: 0.19
Nodes (13): activeIssueFilters(), enrichIssueSnippets(), fetchIssueSearchData(), flagFuzzyMatch(), flagScopeCondition(), flagTextMatch(), emptyFilterOptionCounts(), matchedFacetConditions() (+5 more)

### Community 513 - "approval-gate-already-terminal.test.ts"
Cohesion: 0.10
Nodes (15): createAgentApp(), createRouteDb(), found(), MISMATCHED_GATE, mockAccessService, mockApprovalService, mockDeferredActivityPublish, mockGetPullRequestGate (+7 more)

### Community 515 - "heartbeat-accepted-plan-workspace-refresh.test.ts"
Cohesion: 0.29
Nodes (7): adapterExecute, allowPenstockGate, createGitRepo(), createGitRepoWithOrigin(), drainInFlightExecutions(), execFileAsync, runGit()

### Community 516 - "scrape-metrics-routine-fire-gap-work.test.ts"
Cohesion: 0.22
Nodes (5): db, rows, settle(), tickAt(), TRIGGERS

### Community 517 - "syncPipelineStageAutomation"
Cohesion: 0.18
Nodes (13): activityActorPatch(), assertActorProvenance(), eventActorPatch(), legacyPipelineAutomationTitle(), appendPipelineAutomationRoutineRevision(), stampPipelineAutomationRoutine(), syncPipelineStageAutomation(), reconcilePipelineStageConfigVariables() (+5 more)

### Community 518 - "ws-upgrade-url-log-guard.test.ts"
Cohesion: 0.31
Nodes (8): argumentText(), COVERED, here, identifierPattern(), rawUrlLogCalls(), serverSrc, taintedLocals(), tsFilesUnder()

### Community 519 - "activityService"
Cohesion: 0.18
Nodes (15): ActivityFilters, activityService(), asRecord(), backfillMissingRunLivenessForIssue(), countValue(), dateValue(), latestDate(), readNumber() (+7 more)

### Community 520 - "inspectExecutionWorkspaceBranchForReconcile"
Cohesion: 0.32
Nodes (8): execFileAsync, explainGitWorktreeBranchReconcileInspection(), fingerprintWorkspaceBranchIncoherence(), getGitWorktreeBranchAncestryVerdict(), inspectExecutionWorkspaceBranchForReconcile(), readGitStdout(), runGit(), stableStringify()

### Community 521 - "workspace-runtime-read-model.ts"
Cohesion: 0.39
Nodes (7): loadEffectiveRuntimeServicesByExecutionWorkspace(), listCurrentRuntimeServicesForExecutionWorkspaces(), listCurrentRuntimeServicesForProjectWorkspaces(), runtimeServiceIdentityKey(), RuntimeServiceReadDb, selectCurrentRuntimeServiceRows(), WorkspaceRuntimeServiceRow

### Community 522 - "execution-workspaces-service.test.ts"
Cohesion: 0.46
Nodes (6): createTempRepo(), execFileAsync, fingerprintWorkspaceBranchIncoherenceForTest(), readGit(), runGit(), stableStringifyForTest()

### Community 523 - "plugin-orchestration-apis.test.ts"
Cohesion: 0.32
Nodes (3): issuePrefix(), seedCompanyAndAgent(), seedIssueWithWorktree()

### Community 524 - "plan-review-context.ts"
Cohesion: 0.28
Nodes (9): authorFrom(), buildPlanReviewContext(), BuildPlanReviewContextInput, getPlanInteractionContext(), nonEmptyString(), PLAN_REVIEW_CONTEXT_LIMITS, readPlanTarget(), readResult() (+1 more)

### Community 525 - "workspace-dir-claims-route.test.ts"
Cohesion: 0.18
Nodes (8): link(), createApp(), dbReturning(), load(), loadModule(), makeDir(), makeLinkedWorktree(), mockIssueService

### Community 526 - "readProjectWorkspaceRuntimeConfig"
Cohesion: 0.81
Nodes (6): cloneRecord(), isRecord(), mergeProjectWorkspaceRuntimeConfig(), readDesiredState(), readProjectWorkspaceRuntimeConfig(), readServiceStates()

### Community 528 - "pause-hold-guard.ts"
Cohesion: 0.20
Nodes (10): ActivePauseHoldRow, ActivePauseHoldPrefilter, ActivePauseHoldPrefilterStats, DEFAULT_ACTIVE_PAUSE_HOLD_PREFILTER_TTL_MS, IssueTreeControlService, db, FakeHold, FakeSvc (+2 more)

### Community 530 - "heartbeat-preferred-workspace-fail-loud.test.ts"
Cohesion: 0.33
Nodes (4): adapterExecute, allowPenstockGate, createGitRepo(), execFileAsync

### Community 531 - "heartbeat-worktree-suppression.test.ts"
Cohesion: 0.33
Nodes (4): armWorktreeRunExecution(), deleteHeartbeatRunsWithDependents(), drainInFlightExecutions(), isHeartbeatRunDependentFkError()

### Community 532 - "recovery-chain-pass-timing-wiring.test.ts"
Cohesion: 0.29
Nodes (4): heartbeatSrc, here, indexSrc, recoverySrc

### Community 533 - "linear-auth.ts"
Cohesion: 0.11
Nodes (20): LinearTeam, LinearTeamExpectation, LinearTeamFailure, LinearTeamMatch, LinearTeamResolution, linearTeamResolutionError(), resolveLinearTeam(), registerLinearWebhook() (+12 more)

### Community 534 - "off-cpu-sampler.ts"
Cohesion: 0.29
Nodes (9): OffCpuSample, offCpuSamplerWorkerForTest(), OffCpuSummary, readOffCpuSamples(), retire(), Sampler, startOffCpuSampler(), stopOffCpuSampler() (+1 more)

### Community 536 - "issue-approvals-link-coverage-read-boundary.test.ts"
Cohesion: 0.18
Nodes (9): agentActor, createApp(), createRouteDb(), mockAccessService, mockAgentService, mockHeartbeatService, mockIssueApprovalService, mockIssueService (+1 more)

### Community 537 - "pen4902-heartbeat-runs-route-params.test.ts"
Cohesion: 0.17
Nodes (10): boardActor, createApp(), mockAgentService, mockDecide, mockExecutionWorkspaceService, mockHeartbeatService, mockInstanceSettingsService, mockIssueService (+2 more)

### Community 538 - "workspace-operation-secret-scrub.test.ts"
Cohesion: 0.40
Nodes (5): capturedAppends, capturedInserts, capturedUpdates, makeFakeDb(), runOperation()

### Community 539 - "routine-pipeline-workspace-command-authz.test.ts"
Cohesion: 0.17
Nodes (10): AGENT_ACTOR, BOARD_ACTOR, createPipelineApp(), createRoutineApp(), HOSTILE_SETTINGS, mockAccessService, mockDb, mockLogActivity (+2 more)

### Community 540 - "healthz-probe-route.test.ts"
Cohesion: 0.40
Nodes (3): HEALTH_PROBE_DEADLINE_MS, appSource, repoRoot

### Community 541 - "orphan-reap-per-run-sub-stage-audit.test.ts"
Cohesion: 0.50
Nodes (4): KNOWN_ORPHAN_REAP_STAGES, HEARTBEAT_SOURCE, readPerRunLoop(), stripComments()

### Community 542 - "documents.ts"
Cohesion: 0.31
Nodes (7): documentService(), extractLegacyPlanBody(), issueDocumentSelect, isUniqueViolation(), mapIssueDocumentRow(), nextAvailableDocumentKey(), normalizeDocumentKey()

### Community 548 - "plugin-webhook-not-ready-retryable.test.ts"
Cohesion: 0.18
Nodes (8): MAX_TRACKED_WEBHOOK_REJECTION_PLUGIN_KEYS, OVERFLOW_WEBHOOK_REJECTION_PLUGIN_KEY, PLUGIN_WEBHOOK_DELIVERY_REJECTED_METRIC, createApp(), mockLifecycle, mockRegistry, READY_MANIFEST, rejectionSeries()

### Community 550 - "environment-probe-k8s.test.ts"
Cohesion: 0.24
Nodes (6): FakeKubeConfig, mockGetCode, mockLoadFromCluster, mockLoadFromString, mockMakeApiClient, mockResolveSecretValue

### Community 551 - "buildLocalUpstreamExportBundle"
Cohesion: 0.29
Nodes (10): buildEntitiesFromPortableExport(), buildLocalChunks(), buildLocalUpstreamExportBundle(), canonicalJson(), buildBundle(), countEntityTypesForManifest(), normalizedContentHash(), normalizePortableFileEntry() (+2 more)

### Community 552 - "database-backup-health.ts"
Cohesion: 0.29
Nodes (9): alertFileCandidates(), DatabaseBackupHealthStatus, DatabaseBackupHealthWarning, DatabaseBackupHealthWarningCode, findLatestBackup(), inspectDatabaseBackupHealth(), InspectDatabaseBackupHealthOptions, readLastFailure() (+1 more)

### Community 553 - "classifyTaskWatchdogSubtree"
Cohesion: 0.24
Nodes (9): classifyTaskWatchdogSubtree(), issueUpdatedAtIso(), optionalIso(), pathIssueIds(), stableStopFingerprint(), TaskWatchdogClassifierIssue, waitingPathIds(), classify() (+1 more)

### Community 555 - "skills-catalog-service.test.ts"
Cohesion: 0.20
Nodes (7): catalogSkill(), mockExistsSync, mockLoggerWarn, mockReadFile, mockReadFileSync, mockRequireResolve, mockStatSync

### Community 556 - "db-inherited-timeout-metric.test.ts"
Cohesion: 0.31
Nodes (7): dbInheritedTimeoutSeries(), DB_INHERITED_TIMEOUT_METRIC, DbInheritedTimeoutSetting, POOL_IDLE_IN_TRANSACTION_SERIES, setDbInheritedTimeouts(), readings(), seriesFor()

### Community 557 - "heartbeat-worker-crash-marking.test.ts"
Cohesion: 0.25
Nodes (3): HeartbeatEnvironmentRuntime, insertRun(), seedCrashMarkedRun()

### Community 558 - "pr-review-issue-scope-locks.test.ts"
Cohesion: 0.25
Nodes (8): DuplicatePrReviewIssueCandidate, classify(), fakeDb(), GuardTx, ONE_PR, OPTIONS, Statement, TWO_PRS

### Community 559 - "approval-list-pagination.test.ts"
Cohesion: 0.22
Nodes (7): createApp(), mockAccessService, mockApprovalService, mockHeartbeatService, mockIssueApprovalService, mockIssueService, mockSecretService

### Community 560 - "budgets-service.test.ts"
Cohesion: 0.28
Nodes (5): createBudgetFixture(), insertCostEvent(), latchAgentOnBudget(), mockLogActivity, SelectResult

### Community 561 - "company-skills-catalog-service.test.ts"
Cohesion: 0.25
Nodes (7): contentHash(), createService(), mockCatalogService, sampleAssetBytes, sampleCatalogSkill, sampleFiles, sha256()

### Community 562 - "issue-watchdogs-routes.test.ts"
Cohesion: 0.28
Nodes (5): createApp(), seedCloudTenantMember(), seedCompany(), seedWatchdogRun(), uniqueIssuePrefix()

### Community 563 - "file-resources.test.ts"
Cohesion: 0.25
Nodes (5): WorkspaceFileResourceService, WORKSPACE_FILE_TEXT_MAX_BYTES, createApp(), execFileAsync, TestGraph

### Community 564 - "issue-monitor-convergence-message.test.ts"
Cohesion: 0.32
Nodes (6): loadIssueUnblockOwners(), recordMonitorConvergenceEscalation(), IssueUnblockOwner, monitorConvergenceComment(), convergence, owner()

### Community 568 - "responsible-user-denial-run-outcomes.ts"
Cohesion: 0.43
Nodes (4): row(), normalizeResponsibleUserDenialCode(), recordResponsibleUserDenialOnActiveRun(), publishLiveEventMock

### Community 569 - "upsertIssueWatchdogForIssue"
Cohesion: 0.33
Nodes (7): assertWatchdogAgentInvokable(), assertWatchedIssue(), normalizeInstructions(), summarizeIssueWatchdog(), toIssueWatchdog(), updateIssueWatchdogRow(), upsertIssueWatchdogForIssue()

### Community 570 - "instance-settings-routes.test.ts"
Cohesion: 0.29
Nodes (5): createApp(), mockEnvironmentService, mockHeartbeatService, mockInstanceSettingsService, mockLogActivity

### Community 571 - "issue-assigned-backlog-contract-routes.test.ts"
Cohesion: 0.29
Nodes (4): createApp(), mockIssueService, mockLogActivity, mockWakeup

### Community 572 - "recovery-manual-resolution-guidance-sites.test.ts"
Cohesion: 0.29
Nodes (4): EMITTING_FILES, EmittingFile, Handoff, SERVICES_DIR

### Community 576 - "attention-service.test.ts"
Cohesion: 0.40
Nodes (3): app(), pendingAgentExecutionState(), pendingUserExecutionState()

### Community 577 - "issue-adoption-execution-agent-name-key.test.ts"
Cohesion: 0.53
Nodes (4): seedAgent(), seedCompany(), seedContendedIssue(), seedRun()

### Community 578 - "issue-blocked-by-update-routes.test.ts"
Cohesion: 0.47
Nodes (4): createApp(), expectStillBlockedAfterLiveRecompute(), seedIssue(), statusOf()

### Community 579 - "issue-checkout-routine-lock-conflict.test.ts"
Cohesion: 0.53
Nodes (4): seedAgent(), seedCompany(), seedDuplicateRoutineExecutions(), seedRun()

### Community 580 - "issue-detail-workspace-runtime-withholding.test.ts"
Cohesion: 0.40
Nodes (3): createApp(), seedScenario(), workspaceMetadata()

### Community 581 - "logger-tz.test.ts"
Cohesion: 0.40
Nodes (3): mockPino, mockTransport, PinoTransportOptions

### Community 582 - "ccrotate-target.ts"
Cohesion: 0.60
Nodes (3): CcrotateTarget, mapAdapterToCcrotateTarget(), mapPenstockProviderToCcrotateTarget()

### Community 583 - "handBackOneCandidate"
Cohesion: 0.60
Nodes (5): reconcileCancelledIssueMonitorRecoveries(), handBackOneCandidate(), sourceOwnsOpenWorkProduct(), stampHandoffDisposition(), takeCancelledMonitorInertLogSlot()

### Community 584 - "issue-goal-fallback.ts"
Cohesion: 0.60
Nodes (3): MaybeId, resolveIssueGoalId(), resolveNextIssueGoalId()

### Community 585 - "readAutomationExecutionContext"
Cohesion: 0.60
Nodes (5): readAutomationExecutionContext(), readExecutionWorkspacePreference(), readExecutionWorkspaceSettings(), readOptionalTrimmedString(), readStageAutomationRequest()

### Community 587 - "monitor-clear-activity-defer-publish.test.ts"
Cohesion: 0.50
Nodes (3): clearAudit(), helperInput(), publishLiveEvent

### Community 588 - "external-wait-doc-contract.test.ts"
Cohesion: 0.67
Nodes (3): docPath, documentedSection(), documentedSnippet()

### Community 589 - "plugin-worker-stdin-closed.cjs"
Cohesion: 0.50
Nodes (3): fs, readline, rl

## Knowledge Gaps
- **4326 isolated node(s):** `CEO`, `OPERATOR`, `ENGINEER`, `Access`, `MemberRow` (+4321 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 6473 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **73 communities omitted from the detail section** — 1–15 nodes each in graph.json, 42 of them ≥3; graphify omits a community with <3 nodes once file-hub and AST-stub nodes are discounted — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `reconcileApprovedBuiltInAgent()` connect `logActivity` to `services/built-in-agents.ts`?**
  _High betweenness centrality (0.005) - this node is a cross-community bridge._
- **Why does `heartbeatService()` connect `heartbeatService` to `heartbeat.ts`, `normalizeIssueExecutionPolicy`, `source-trust.ts`, `run-log-store.ts`, `github-status-delivery-outbox.ts`, `taskWatchdogService`, `forbidden`, `PluginWorkerManager`, `branch-run-claims.ts`, `services/runtime-prompt.ts`, `trust-preset-resolver.ts`, `workspace-runtime.ts`, `github-webhook.ts`, `k8s-job-liveness.ts`, `heartbeat-run-runtime-status.ts`, `issue-rewake-throttle.ts`, `model-profile-hint.ts`, `ensurePersistedExecutionWorkspaceAvailable`, `executeRun`, `cases-routes.test.ts`, `issueService`, `successful-run-handoff.ts`, `agent-start-lock.ts`, `parseIssueExecutionState`, `issue-park-expiry.ts`, `asNumber`, `recovery/index.ts`, `recoveryService`, `run-secret-redaction.ts`, `issue-monitor-convergence-guard.test.ts`, `github-app-auth.ts`, `managed-checkout-partial-clone.ts`, `ccrotate-capacity-retry.ts`, `readNonEmptyString`, `execution-workspace-cleanup.ts`, `responsible-user-denial-run-outcomes.ts`, `reapOrphanedRuns`, `process-loss-classification.ts`, `redaction.ts`, `agent-invokability.ts`, `conflict`, `services/execution-workspaces.ts`, `services/issue-tree-control.ts`, `heartbeat-stop-metadata.ts`, `logActivity`, `run-scratch.ts`, `ccrotate-target.ts`, `handBackOneCandidate`, `local-service-supervisor.ts`, `environment-run-orchestrator.ts`, `unprocessable`, `execution-policy-bootstrap.ts`, `run-liveness.ts`, `orphaned-run-terminal-result.ts`, `gbrain-client-factory.test.ts`, `ensureRegistry`, `config.ts`, `execution-allowlist.ts`, `dispatch-readiness.ts`, `services/costs.ts`, `visibleIssueCondition`, `companySkillService`, `hot-restart.ts`, `issue-checkout-status.ts`, `penstock-availability-gate.test.ts`, `execution-workspace-policy.ts`, `billing-classification.ts`, `heartbeat-run-summary.ts`, `pull-request-work-products.ts`, `sweep-wake-preflight.ts`, `budgetService`, `heartbeat-hintless-transient-upstream.test.ts`, `issue-execution-policy.ts`, `routes/projects.ts`, `productivityReviewService`?**
  _High betweenness centrality (0.004) - this node is a cross-community bridge._
- **Why does `companyService()` connect `badRequest` to `logActivity`, `PluginWorkerManager`, `unprocessable`, `builtInAgentService`, `heartbeatService`?**
  _High betweenness centrality (0.004) - this node is a cross-community bridge._
- **Are the 46 inferred relationships involving `heartbeatService()` (e.g. with `decorateHeartbeatRunRuntimeStatus()` and `buildIssueGraphLivenessAutoRecoveryPreview()`) actually correct?**
  _`heartbeatService()` has 46 INFERRED edges - model-reasoned connections that need verification._
- **Are the 7 inferred relationships involving `issueRoutes()` (e.g. with `applyCreateIssueStatusDefault()` and `captureUnrecognizedInteractionPayloadKeys()`) actually correct?**
  _`issueRoutes()` has 7 INFERRED edges - model-reasoned connections that need verification._
- **Are the 3 inferred relationships involving `issueService()` (e.g. with `cancelStaleIssueContextRuns()` and `clearCheckoutRunIfTerminal()`) actually correct?**
  _`issueService()` has 3 INFERRED edges - model-reasoned connections that need verification._
- **What connects `CEO`, `OPERATOR`, `ENGINEER` to the rest of the system?**
  _4326 weakly-connected nodes found - possible documentation gaps or missing edges._