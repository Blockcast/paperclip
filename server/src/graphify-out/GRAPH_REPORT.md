# Graph Report - src  (2026-12-27)

## Corpus Check
- 1478 files · ~4,312,383 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 18690 nodes · 46745 edges · 584 communities (518 shown, 66 omitted from the detail section)
- Extraction: 97% EXTRACTED · 3% INFERRED · 0% AMBIGUOUS · INFERRED: 1269 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `02986879`
- Generator: graphify 0.9.62 via graphify-reindex.sh (AST-only `--force` rebuild, no LLM)
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- heartbeat.ts
- services/issues.ts
- company-portability.ts
- embedded-postgres.ts
- services/index.ts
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
- parseObject
- productivity-review.ts
- services/teams-catalog.ts
- plugins.ts
- environment-config.ts
- evidence-gate.ts
- middleware/auth.ts
- body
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
- pluginLoader
- penstock-availability-gate.ts
- authorization.ts
- activity-log.ts
- execution-workspace-cleanup.test.ts
- tool-gateway.test.ts
- external-runtime-reservations.ts
- issue-agent-mutation-ownership-routes.test.ts
- redaction.ts
- adapters.ts
- conflict
- services/execution-workspaces.ts
- scrape-metrics-collector.ts
- better-auth.ts
- EnvironmentRuntimeDriver
- storage/types.ts
- body-parsers.ts
- createPluginJobScheduler
- plugin-database.ts
- local-service-supervisor.ts
- services/projects.ts
- org-chart-svg.ts
- environment-run-orchestrator.ts
- issue-thread-interactions.ts
- tool-access-service.test.ts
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
- worker-singleton-supervisor.ts
- pluginManagedRoutineService
- secrets/types.ts
- plugin-job-scheduler.ts
- heartbeatService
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
- sandbox-provider-runtime.ts
- execution-workspace-policy.ts
- plugin-host-services.ts
- plugin-worker-manager.ts
- sweep-wake-preflight.ts
- parseIssueExecutionState
- project-env-response-boundary.test.ts
- normalizeIssueExecutionPolicy
- external-objects.ts
- environment-routes.test.ts
- services/dashboard.ts
- identifier-allocator.ts
- issue-execution-policy.ts
- approval-queue-metrics.test.ts
- ui-branding.ts
- agent-cross-tenant-authz-routes.test.ts
- agent-permissions-routes.test.ts
- routes/approvals.ts
- services/resource-memberships.ts
- company-artifacts.ts
- productivityReviewService
- plugin-config-masking.ts
- ensurePersistedExecutionWorkspaceAvailable
- api-compression.ts
- github-review-gate-authority.ts
- live-events-ws.ts
- isolation-reclaim-job.ts
- source-trust.ts
- issue-continuation-summary.ts
- run-log-store.ts
- github-status-delivery-outbox.ts
- opencode-k8s-seed-transport.test.ts
- utils.ts
- server-info.ts
- low-trust-red-team-routes.test.ts
- environmentService
- issue-pull-requests.ts
- issues-service.test.ts
- getMetricsRegistry
- trust-preset-resolver.ts
- agent-skills-routes.test.ts
- issues-goal-context-routes.test.ts
- routes/activity.ts
- isolation-reclaim-driver.test.ts
- heartbeat-run-runtime-status.ts
- linear-auth.ts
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
- github-api-refusal-metric.test.ts
- recovery-observability.ts
- plugin-activation-boot-retry.test.ts
- db-retry.ts
- authorizationService
- human-gated-ageing-digest.ts
- company-member-roles.ts
- adapters/index.ts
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
- github-write-egress-scrub.test.ts
- workspace-runtime-routes-authz.test.ts
- zoned-cron-equivalence.test.ts
- index.ts
- heartbeat-stop-metadata.ts
- remote-http-endpoint-guard.ts
- run-scratch.ts
- pr-review-duplicate-issue-guard.ts
- adapter-model-refresh-routes.test.ts
- agent-instructions-routes.test.ts
- issue-feedback-routes.test.ts
- join-request-dedupe.ts
- issue-recovery-actions.test.ts
- dispatch-decline-instrumentation.test.ts
- execution-policy-bootstrap.ts
- heap-snapshot.ts
- gbrain-client-factory.ts
- issueReferenceService
- issues-open-assignment-census.test.ts
- agent-model-registry-validation.test.ts
- cgroup-memory-metrics.test.ts
- result
- issue-document-restore-routes.test.ts
- .call
- pr-review-request-ageing.ts
- issue-list-timeout-explain.ts
- dev-server-status.ts
- openapi-routes.test.ts
- heartbeat-dependency-scheduling.test.ts
- plugin-state-store.ts
- visibleIssueCondition
- dispatch-readiness.ts
- project-checkout-origin-reconciler.ts
- pluginLifecycleManager
- isolation-workspace-reaper.ts
- approvals-service.test.ts
- recovery-stranded-attendance-batch.test.ts
- environment-custom-image-terminal-sessions.ts
- company-skills-routes.test.ts
- plugin-managed-agents.ts
- plugin-managed-skills.ts
- execution-workspace-per-run-isolation.test.ts
- approval-routes-idempotency.test.ts
- approval-withdraw-routes.test.ts
- company-portability.test.ts
- docker-opencode-runtime-pin.test.ts
- done-gate-durable-artifact.test.ts
- environment-selection-route-guards.test.ts
- issue-execution-policy-routes.test.ts
- routines-routes.test.ts
- approval-gate-reconciler.ts
- stranded-blocked-issue-reconciler.ts
- buildOpenApiDocument
- routes/projects.ts
- runtime-api.ts
- linear-webhook-fixtures.ts
- routineService
- renderMetrics
- codex-auth-reconciliation.ts
- deriveSkillExportDirCandidates
- accepted-interaction-outcome-sweep.ts
- scheduler-lease.ts
- approval-budget-assertion-required.test.ts
- agent-secret-redaction.test.ts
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
- local-encrypted-provider.ts
- http-metrics-transient-db-sqlstate.test.ts
- dev-runner-snapshot.test.ts
- dev-runner-worktree.ts
- routes/companies.ts
- issue-comment-effects.ts
- invite-accept-existing-member.test.ts
- issue-closed-workspace-routes.test.ts
- project-routes-env.test.ts
- model-profile-hint.ts
- accessRoutes
- issue-repo-binding-guard.ts
- terminal-gate-reconciler.ts
- agent-auth-jwt.ts
- approval-enforcement-reconciler.ts
- workspace-dir-claim.ts
- agent-run-health.ts
- managed-checkout-push-guard.ts
- agent-inbox-lite.ts
- normalizeAgentDefaultsForJoin
- approval-payload-edit-routes.test.ts
- companyPortabilityService
- issue-park-expiry.ts
- environmentRoutes
- heartbeat-timer-suppression-park-bypass.test.ts
- summarySlotService
- agent-hires-instructions-materialize.test.ts
- cpu-profile.ts
- built-in-agent-routes.test.ts
- codex-local-execute.test.ts
- tool-oauth-legacy-backfill.ts
- log-redaction.ts
- agent-profile-change-gate-mixing.test.ts
- instrumentation.ts
- http-log-policy.ts
- issue-update-comment-wakeup-routes.test.ts
- issue-blocker-diagnostics-routes.test.ts
- managed-checkout-partial-clone.ts
- ccrotate-capacity-retry.ts
- zoned-cron.ts
- plugin-environment-driver.ts
- issue-wake-diagnostics-routes.test.ts
- builtInAgentService
- invite-rate-limit.ts
- transitionCaseInTransaction
- pr-review-request-ageing-producer.ts
- process-loss-classification.ts
- githubWebhookRoutes
- isolation-reclaim-self.ts
- config
- services/instance-settings.ts
- process-crash-guard-exit.test.ts
- security-audit-overrides.test.ts
- pod-log-sweeper.ts
- agent-pinned-config-keys-survive-heartbeat-mock.test.ts
- agent-shell-guard.ts
- attachment-types.ts
- instanceSettingsService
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
- environment-custom-image-terminal-ws.ts
- setup-supertest.ts
- issue-monitor-scheduler.test.ts
- strand-comment-provider-capacity.test.ts
- queued-run-age-metrics.ts
- agent-secret-bindings.ts
- readPortableCatalogProvenance
- gbrain-client-factory.test.ts
- workspace-runtime-response-withholding.test.ts
- pen3142-run-transcript-scope.test.ts
- workspace-dir-claims.ts
- successful-run-handoff-state.ts
- change-consent-gate.ts
- budgetService
- node:http
- cursor-local-execute.test.ts
- docker-entrypoint.test.ts
- heartbeat-issue-liveness-escalation.test.ts
- pipeline-case-outputs.ts
- deferred-wake-reopen.ts
- accessService
- pipelines-service.test.ts
- PluginWorkerManager
- approval-create-issue-link-authorization.test.ts
- pull-request-work-products.ts
- agent-pause-and-join-approval-routes.test.ts
- kkroo-bundled-plugins.ts
- dev-watch-ignore.ts
- first-admin-claim.ts
- approval-link-route-equivalence.test.ts
- applyDocumentFixups
- heartbeat-provider-capacity-horizon.test.ts
- recovery-horizon-pending-wake-deferral.test.ts
- approval-agent-config-authz-routes.test.ts
- done-gate.ts
- heartbeat-stale-queue-invalidation.test.ts
- logger.ts
- authorization-service.test.ts
- routine-fire-gap-metrics.test.ts
- routine-scheduler-heartbeat.ts
- workspace-reuse-refusal-metrics.test.ts
- agent-budget-mirror-write.test.ts
- graceful-shutdown-exit.test.ts
- invite-create-route.test.ts
- heartbeat-hard-stale-subprocess-liveness.test.ts
- issue-comment-unkeyed-outbox-routes.test.ts
- mcp-seed-scrub-coverage.test.ts
- stacked-pr-auto-retarget.test.ts
- issueRecoveryActionService
- agent-hire-source-issue-authorization.test.ts
- readNonEmptyString
- plugin-status-metrics.ts
- company-search-rate-limit.ts
- agent-live-run-routes.test.ts
- readPenstockCapacity
- chain-pass-timing.ts
- HEARTBEAT.md -- CEO Heartbeat Checklist
- issue-approval-link-authorization.ts
- heartbeat-workspace-finalize-branch.test.ts
- createToolGatewayService
- services/runtime-prompt.ts
- docker-onboard-smoke-contract.test.ts
- gemini-local-execute.test.ts
- approval-payload-title-guard.test.ts
- openclaw-invite-prompt-route.test.ts
- live-event-transcript-gate.ts
- documents.ts
- environment-runtime.ts
- Ally — Consolidated PR Review
- paperclip-skill-utils.test.ts
- approval-insert.ts
- issue-runtime-service-command-masking.test.ts
- summary-slot-routes.test.ts
- isolation-reclaim-job-port.ts
- file
- issue-monitor-convergence-guard.test.ts
- ccrotate-plugin-retirement.test.ts
- environment-test-harness.test.ts
- human-gated-gate-revalidation-wiring.test.ts
- executeProcess
- blocked-inbox-count-list-parity.test.ts
- handleRunLivenessContinuation
- issue-create-deduplication-routes.test.ts
- ac-policy-sweep.ts
- issue-comment-effect-outbox-routes.test.ts
- app.ts
- issue-tree-hold-metrics.ts
- github-fetch.ts
- README.md
- server-package-build-script.test.ts
- tar-security-override.test.ts
- issue-comment-mention-fallback-routes.test.ts
- heartbeat-reviewer-evidence-live-head.test.ts
- scrape-metrics-collector.test.ts
- unprocessable
- plugin-isolated-store-migration.test.ts
- issue-stale-execution-lock-routes.test.ts
- plugin-manifest-validator.ts
- private-hostname-guard.ts
- event-loop-stall-log.ts
- orphan-reap-adapter-invoke-probe-batching.test.ts
- SecretProviderModule
- issueApprovalService
- services/issue-tree-control.ts
- issue-monitor-queue-lock.ts
- routes/decision-training.ts
- Ally — Consolidated PR Review
- human-gated-gate-revalidation-backfill.test.ts
- startup-filesystem-io.test.ts
- chain
- ceo/AGENTS.md
- stranded-sweep-budget.ts
- penstock-availability-gate.test.ts
- Ally — Consolidated PR Review
- companySkillService
- company-branding-route.test.ts
- pod-failure-label-corpus.test.ts
- issue-telemetry-routes.test.ts
- pod-log-sweeper.test.ts
- evidence-truth.ts
- plugin-worker-invocation-scope.cjs
- billing-classification.ts
- pipeline-stage-workspace-runtime-authz.test.ts
- createAwsSecretsManagerProvider
- startup-dispatch-isolation.test.ts
- reflection-coach/AGENTS.md
- Recent agent reflection sweep
- summarizer/AGENTS.md
- Refresh stale summary slots
- metrics-route-no-db.test.ts
- reviewer-wake-outcome-log-fields.test.ts
- SOUL.md -- CEO Persona
- Wake Pre-flight (do this FIRST when woken)
- default-agent-instructions.ts
- authz-existence-oracle-guard.test.ts
- plugin-worker-delayed.cjs
- plugin-worker-terminated.cjs
- unclaimable-queued-run-reap-postgres.test.ts
- heartbeat-queued-backlog-convergence.test.ts
- recovery-candidate-phase-timer-coverage.test.ts
- default/AGENTS.md
- recovery-pause-hold-guard-call-shape.test.ts
- express.d.ts
- TOOLS.md
- deriveRoutineFireGapsMs
- approval-gate-already-terminal.test.ts
- heartbeat-accepted-plan-workspace-refresh.test.ts
- scrape-metrics-routine-fire-gap-work.test.ts
- assertAssignableAgent
- ws-upgrade-url-log-guard.test.ts
- stranded-run-recovery.ts
- agent-test-environment-routes.test.ts
- buildInviteOnboardingManifest
- heartbeat-run-summary.ts
- execution-workspace-operator-cleanup-attribution.test.ts
- execution-lock-orphan-cleanup.test.ts
- validateSkillTestTemplatePlaceholders
- routines-service.test.ts
- sse-registry.ts
- pause-hold-guard.ts
- approvalService
- environment-probe.ts
- heartbeat-worktree-suppression.test.ts
- recovery-chain-pass-timing-wiring.test.ts
- linear-team.ts
- plugin-config-write-race.test.ts
- feedback-service.test.ts
- issue-approvals-link-coverage-read-boundary.test.ts
- pen4902-heartbeat-runs-route-params.test.ts
- workspace-dir-claims-route.test.ts
- assignmentPolicyEffect
- healthz-probe-route.test.ts
- orphan-reap-per-run-sub-stage-audit.test.ts
- issue-release-lock-only-degrade.test.ts
- github-webhook-dedicated-pool.test.ts
- ensureServerWorkspaceLinksCurrent
- heartbeat-destroyed-park-recovery.test.ts
- approval-list-pagination.test.ts
- database-backup-health.ts
- company-skills-catalog-service.test.ts
- issue-liveness.test.ts
- cli-auth-routes.test.ts
- linear-webhook-signature-route.test.ts
- heartbeat-retry-scheduling.test.ts
- issue-assignment-wakeup.ts
- validateTerminalUpgrade
- handBackOneCandidate
- issue-goal-fallback.ts
- ensureHumanRoleDefaultGrants
- file-resources.ts
- issue-monitor-convergence-message.test.ts
- board-only-permission-keys.test.ts
- heartbeat-result-json-write-path-audit.test.ts
- plugin-agent-invoke-wake-fanout.test.ts
- readProjectWorkspaceRuntimeConfig
- instance-settings-routes.test.ts
- recovery-manual-resolution-guidance-sites.test.ts
- work-product-external-id-write-canonicalization.test.ts
- issue-adoption-execution-agent-name-key.test.ts
- issue-assigned-backlog-contract-routes.test.ts
- issue-checkout-routine-lock-conflict.test.ts
- listServerAdapters
- monitor-clear-activity-defer-publish.test.ts
- external-wait-doc-contract.test.ts
- plugin-worker-stdin-closed.cjs
- agent-host-execution.ts

## God Nodes (most connected - your core abstractions)
1. `heartbeatService()` - 653 edges
2. `issueRoutes()` - 391 edges
3. `unprocessable()` - 386 edges
4. `notFound()` - 344 edges
5. `issueService()` - 290 edges
6. `logActivity()` - 265 edges
7. `recoveryService()` - 262 edges
8. `executeRun()` - 254 edges
9. `forbidden()` - 206 edges
10. `agentRoutes()` - 202 edges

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

## Communities (584 total, 66 omitted from the detail section)

### Community 0 - "heartbeat.ts"
Cohesion: 0.01
Nodes (310): appendWithByteCap, agentScopeOnlyConfigKeyOverrides(), mayRunOnServer(), pickServerEnv(), jitterTransientRetryFloor(), createEffectiveRunConfigFingerprints(), createEffectiveRunConfigSubcategoryFingerprints(), describeGitFailure() (+302 more)

### Community 1 - "services/issues.ts"
Cohesion: 0.02
Nodes (163): ParsedExecutionWorkspaceMode, getDefaultCompanyGoal(), GoalReader, isIssueParkExpiryWakeStatus(), ACCEPTED_PLAN_DECOMPOSITION_FINGERPRINT_CHILD_METADATA_KEYS, AcceptedPlanDecompositionInput, AcceptedPlanDocumentInteraction, ALL_ISSUE_STATUSES (+155 more)

### Community 2 - "company-portability.ts"
Cohesion: 0.05
Nodes (62): ADAPTER_DEFAULT_RULES_BY_TYPE, AgentLike, appendCodexImportArg(), applyImportAdapterRunDefaults(), asInteger(), buildLegacyRoutineTriggerFromRecurrence(), buildSkillSourceEntry(), COMPANY_LOGO_CONTENT_TYPE_EXTENSIONS (+54 more)

### Community 3 - "embedded-postgres.ts"
Cohesion: 0.03
Nodes (51): attachErrorContext(), ErrorContext, errorHandler(), getPaperclipDb(), isRedactedSkillPolicyDenial(), recordResponsibleUserDenialFromHttpError(), shouldExposeTrustedCloudTenantImportError(), noteTransientDbResponse() (+43 more)

### Community 4 - "services/index.ts"
Cohesion: 0.05
Nodes (76): isAllowedContentType(), validate(), bumpAgentImageSchema, ALLOWED_COMPANY_LOGO_CONTENT_TYPES, assetRoutes(), sanitizeSvgBuffer(), AgentConfigReadDecider, assertBoardOrAgent() (+68 more)

### Community 5 - "forbidden"
Cohesion: 0.05
Nodes (78): forbidden(), unauthorized(), assertCanGenerateOpenClawInvitePrompt(), assertCompanyPermission(), assertBoardCanManageAgentsForCompany(), assertCanApplyProtectedAgentChange(), assertCanCreateAgentsForCompany(), assertCanReadAgent() (+70 more)

### Community 6 - "issueRoutes"
Cohesion: 0.02
Nodes (138): actorMatchesExecutionParticipant(), applyCreateIssueStatusDefault(), authenticatedActorResponsibleUserId(), buildCreateIssueActivityStatusDetails(), buildExecutionStageWakeContext(), buildExecutionStageWakeup(), buildRequestItemVerdictsWakeIdempotencyKey(), captureUnrecognizedInteractionPayloadKeys() (+130 more)

### Community 7 - "gc-flags-metrics.ts"
Cohesion: 0.05
Nodes (58): GC_CYCLES_METRIC, GC_FLAG_BITS, GC_FLAGS_NONE, GC_KIND_UNKNOWN, GC_KINDS, GcCycleClassCount, GcCycleWindow, GcEntryDetail (+50 more)

### Community 8 - "services/company-skills.ts"
Cohesion: 0.03
Nodes (114): skillImportPolicyResource(), ALLOWED_SKILL_TEST_TEMPLATE_PLACEHOLDERS, assertImportedSkillSourceAllowed(), assertNoSymlinksInLocalTree(), assertVersionMatchesSkill(), buildHarnessIssueDescription(), buildInventoryContentHash(), buildMissingLocalSourceMarker() (+106 more)

### Community 9 - "services/pipelines.ts"
Cohesion: 0.04
Nodes (83): PIPELINE_STAGE_EXIT_CANCELLATION_REASON, activityActorPatch(), actorOwnsLease(), addFormVariablesForStage(), adjustParentCounts(), assertActorProvenance(), assertJsonSize(), assertLeaseAvailable() (+75 more)

### Community 10 - "routes/issues.ts"
Cohesion: 0.02
Nodes (142): STATEMENT_TIMEOUT_SQLSTATE, ACTIVE_REVIEW_APPROVAL_STATUSES, ActivityExecutionParticipant, activityExecutionParticipantKey(), ActivityIssueRelationSummary, applyActorMonitorScheduledBy(), attachmentArtifactMetadataInputSchema, AutoApprovalIssueMissingError (+134 more)

### Community 11 - "services/built-in-agents.ts"
Cohesion: 0.05
Nodes (42): BUILT_IN_AGENT_DEFAULT_GRANTS, BUILT_INS_DIR, BuiltInAgentBundleDefinition, BuiltInAgentDefinition, builtInAgentNotConfiguredError(), BuiltInAgentProvisionActor, BuiltInAgentProvisionInput, BuiltInAgentProvisionResult (+34 more)

### Community 12 - "issue-dependency-wakeups-routes.test.ts"
Cohesion: 0.20
Nodes (10): createApp(), mockDb, mockFindExistingIssueBlockersResolvedWake, mockIssueService, mockListBlockedDependentIssueIds, mockRecomputeBlockedIssuesStatusIfReady, mockTx, mockTxInsertValues (+2 more)

### Community 13 - "workspace-runtime.ts"
Cohesion: 0.03
Nodes (118): renderTemplate, recordBaseRefRefreshFailure(), recordExecutionWorkspaceReclaimInspection(), recordExecutionWorkspaceTeardown(), applyIssueIdentifierToBranchName(), applyRunScopeToBranchName(), assertDirtyQuarantineRuntimeServicesStopped(), buildDirtyQuarantineRescueBranch() (+110 more)

### Community 14 - "services/plugin-loader.ts"
Cohesion: 0.04
Nodes (86): ActivationLatchClassification, ADAPTER_ENV_PASSTHROUGH, BOOT_ACTIVATION_RETRY_PATTERN, BOOT_REATTEMPT_ELIGIBLE_MARKERS, BOOT_REATTEMPT_ELIGIBLE_SUFFIX_PATTERN, buildLocalPluginBuildCommand(), buildLocalPluginBuildCommands(), buildLocalPluginRecoveryCommand() (+78 more)

### Community 15 - "github-webhook.ts"
Cohesion: 0.02
Nodes (199): acquirePrReviewerWakeSlot(), ACTIVE_PR_REVIEWER_RUN_STATUSES, attemptPrReviewerWake(), AUTHOR_DELIVERY_SCOPED_WAKE_REASONS, backLinkAbsoluteUrl(), bodyReRaisesPriorFinding(), buildDependabotAlertIssueBody(), buildDependabotRefireComment() (+191 more)

### Community 16 - "routes/pipelines.ts"
Cohesion: 0.04
Nodes (96): acknowledgeDriftSchema, activityActorForPipelineRoute(), actorForMutation(), assertCaseAccess(), assertCurrentStageAutomationTargetWriteAccess(), assertNoAgentStageConfigCommandMutation(), assertNoAgentStageConfigWorkspaceRuntimeMutation(), assertPipelineAccess() (+88 more)

### Community 17 - "cleanup-heartbeat-test-state.ts"
Cohesion: 0.03
Nodes (29): runningProcesses, ISSUE_PARK_EXPIRED_WAKE_REASON, mockAdapterExecute, CLEARED_AT, GATE_SIGNALS, InertLine, LONG_PAST_CLEARED_AT, MonitorResidue (+21 more)

### Community 18 - "k8s-job-liveness.ts"
Cohesion: 0.06
Nodes (37): ADAPTER_TYPE_LABEL, AGENT_POD_BUSY_CPU_MILLICORES, AGENT_POD_HARD_STALE_MS, AGENT_POD_METRICS_CACHE_TTL_MS, AgentJobContainerDiagnostic, AgentJobFailureDiagnostics, AgentJobRunStatus, AgentJobRunStatusByName (+29 more)

### Community 19 - "issue-rewake-throttle.ts"
Cohesion: 0.08
Nodes (27): computeIssueRewakeCooldownMs(), evaluateIssueRewakeThrottle(), isIssueRewakeNewInputActivity(), isIssueRewakeProgressActivity(), ISSUE_COMMENT_ADDED_ACTION, ISSUE_NEW_INPUT_ACTIVITY_ACTION_SET, ISSUE_NEW_INPUT_ACTIVITY_ACTIONS, ISSUE_PROGRESS_ACTIVITY_ACTION_SET (+19 more)

### Community 20 - "services/tool-gateway.ts"
Cohesion: 0.05
Nodes (49): looksLikeJsonRpcMessage(), MCP_HTTP_ACCEPT, mcpHttpRequestHeaders(), parseMcpHttpResponseBody(), AgentToolDescriptor, ACTIVE_GATEWAY_RUN_STATUSES, approvalSnapshotsMatch(), auditSafeEndpoint() (+41 more)

### Community 21 - "services/tool-access.ts"
Cohesion: 0.05
Nodes (53): ACTIVE_BROKER_RUN_STATUSES, activityLogActionToLifecycleType(), actorBinding(), ActorInfo, APPROVED_STDIO_TEMPLATES, assertSameOAuthActor(), buildProfileDetails(), classifyRisk() (+45 more)

### Community 22 - "routes/access.ts"
Cohesion: 0.04
Nodes (51): createCompanyInviteForCompany(), agentJoinGrantsFromDefaults(), AvailableSkill, companyInviteExpiresAt(), CompanyMemberRecord, createInviteToken(), defaultInviteResolutionNetwork, grantsFromDefaults() (+43 more)

### Community 23 - "executeRun"
Cohesion: 0.02
Nodes (146): getServerAdapter(), isWorkspaceLessFallbackWorkspaceDir(), resolveAgentEmptyWorkspaceSourceDir(), resolveDefaultAgentWorkspaceDir(), releaseBranchRunClaimForKey(), evaluateExecutionAllowlist(), ExecutionAllowlistDecision, ExecutionEnvironmentCandidate (+138 more)

### Community 24 - "plugin-tool-dispatcher.ts"
Cohesion: 0.06
Nodes (16): PluginRouteToolDeps, createPluginToolDispatcher(), handlePluginEnabled(), registerFromDb(), PluginToolDispatcher, PluginToolDispatcherOptions, createPluginToolRegistry(), addTool() (+8 more)

### Community 25 - "parseObject"
Cohesion: 0.02
Nodes (193): parseObject, incrementBlockerResolvedWakeMetric(), classifyRetryInstantAlignment(), extractWakeCommentIds(), incrementDepBlockedMetric(), githubHasReviewerEvidenceForPr(), buildDepBlockedCarriedDecisionNotice(), buildExecutionWorkspaceConfigSnapshot() (+185 more)

### Community 26 - "productivity-review.ts"
Cohesion: 0.03
Nodes (87): ACTIVE_RUN_STATUSES, AgentRow, APPROVAL_GATE_SUPPRESSION_STATUSES, ApprovalGatedSuppression, DbOrTx, DEFAULT_HEARTBEAT_SCHEDULER_INTERVAL_MS, DEFAULT_PRODUCTIVITY_REVIEW_APPROVAL_GATE_MAX_AGE_MS, DEFAULT_PRODUCTIVITY_REVIEW_CREATION_WINDOW_MS (+79 more)

### Community 27 - "services/teams-catalog.ts"
Cohesion: 0.05
Nodes (63): buildPortabilityInput(), CatalogManifestFile, catalogManifestPath, catalogPackageRootCandidates, catalogProvenance(), CatalogTargetManagerReference, CatalogTeamActorContext, CatalogTeamFileDetail (+55 more)

### Community 28 - "plugins.ts"
Cohesion: 0.03
Nodes (74): AvailableBundledPlugin, bundledPluginMetadata(), __dirname, discoverBundledPlugins(), DiscoveredBundledPlugin, EXPERIMENTAL_BUNDLED_PLUGIN_PACKAGE_NAMES, fileExists(), findPackageJsonFiles() (+66 more)

### Community 29 - "environment-config.ts"
Cohesion: 0.15
Nodes (30): collectEnvironmentSecretRefs(), createEnvironmentSecret(), fakeSandboxEnvironmentConfigSchema, getSandboxProvider(), getSandboxProviderConfigSchema(), normalizeEnvironmentConfig(), normalizeEnvironmentConfigForPersistence(), normalizeEnvironmentConfigForProbe() (+22 more)

### Community 30 - "evidence-gate.ts"
Cohesion: 0.06
Nodes (55): ALL_SHAPES, BLOCKABLE_TRUTH_SHAPES, buildAgentEvidenceText(), countDoneWhenBullets(), CriteriaSection, detectAll(), detectChecklistDoneWhen(), detectCiGreen() (+47 more)

### Community 31 - "middleware/auth.ts"
Cohesion: 0.11
Nodes (27): BetterAuthSessionResult, actorMiddleware(), ActorMiddlewareOptions, auditAgentJwtMissingResponsibleUser(), auditAgentJwtRunHeaderMismatch(), auditAgentKeyMissingResponsibleUser(), cloudTenantCompanyId(), constantTimeStringEqual() (+19 more)

### Community 32 - "body"
Cohesion: 0.04
Nodes (24): __test_resolvePostedReviewObservation, CCROTATE_CAPACITY_DEFERRED_METRIC, GBRAIN_RECALL_METRIC, GITHUB_REVIEW_COMPLETION_METRIC, GITHUB_REVIEW_POSTED_METRIC, MODEL_PROFILE_UNAPPLIED_METRIC, PROJECT_PRIMARY_WORKSPACE_FALLBACK_METRIC, STATE_PRECONDITION_FAILED_CODE (+16 more)

### Community 33 - "toolAccessService"
Cohesion: 0.04
Nodes (128): asRecord(), assertClass3ToolCredentialRefAllowed(), builtInStdioTemplate(), googleSheetsAllowedSpreadsheetIds(), isGoogleSheetsConnectionConfig(), normalizeGoogleSheetsConnectionConfig(), normalizeToolDescriptor(), readStdioTemplateId() (+120 more)

### Community 34 - "registry.ts"
Cohesion: 0.05
Nodes (46): BUILTIN_ADAPTER_TYPES, ClaudeExecute, stampClaudeAgentIdHeader(), ExecuteCtx, httpAdapter, normalizeMethod(), summarizeStatus(), testEnvironment() (+38 more)

### Community 35 - "tool-access-policy.ts"
Cohesion: 0.06
Nodes (76): argumentConditionMatches(), argumentFiltersMatch(), assertGenericPolicyType(), assertSupportedGenericPolicyShape(), assertSupportedPolicyConditions(), asToolRiskLevel(), auditOutcome(), boolCondition() (+68 more)

### Community 36 - "recovery/index.ts"
Cohesion: 0.04
Nodes (105): listIssueBlockedInboxAttentionMap(), ColdInReviewGaugeEntry, ColdInReviewIssueRow, addAgentChainCandidates(), addOwnerCandidate(), classifyIssueGraphLiveness(), blockedFindingForLeaf(), blockedWithoutBlockersFinding() (+97 more)

### Community 37 - "services/attention.ts"
Cohesion: 0.07
Nodes (50): activeDismissalState(), approvalDetail(), approvalTitle(), ATTENTION_SOURCE_KINDS, AttentionListOptions, attentionService(), betterDuplicate(), blockingIssueMap() (+42 more)

### Community 38 - "cases.ts"
Cohesion: 0.04
Nodes (67): normalizeContentType(), requireApprovalAccess(), hasCompanyAccess(), annotationActorInput(), assertCaseAccess(), assertCasesEnabled(), assertLabelsBelongToCompany(), assertParentCaseBelongsToCompany() (+59 more)

### Community 39 - "board-claim.ts"
Cohesion: 0.36
Nodes (8): ChallengeStatus, claimBoardOwnership(), ClaimChallenge, createChallenge(), getBoardClaimWarningUrl(), getChallengeStatus(), initializeBoardClaimChallenge(), inspectBoardClaimChallenge()

### Community 40 - "recoveryService"
Cohesion: 0.03
Nodes (170): enqueueParkRecoveryWake(), issueLockOwnerStateMatches(), lockIssueOwnership(), buildIssueBlockersResolvedWakeIdempotencyKey(), findExistingIssueBlockersResolvedWakeForAnyKey(), applyIssueMonitorPolicyTransition(), isMonitorNextCheckAtLive(), lockIssueParentMutationCompany() (+162 more)

### Community 41 - "environment-custom-images.ts"
Cohesion: 0.07
Nodes (61): applyCustomImageTemplateToSandboxConfig(), classifyEnvironmentCustomImageConfigChange(), defaultEnvironmentCustomImageRuntimeConfigBinding(), ENVIRONMENT_CUSTOM_IMAGE_CONFIG_FINGERPRINT_EXCLUDED_PATHS, ENVIRONMENT_CUSTOM_IMAGE_RUNTIME_CONFIG_BINDING_METADATA_KEY, ENVIRONMENT_CUSTOM_IMAGE_TEMPLATE_SOURCE_FIELDS, EnvironmentCustomImageConfigChangeKind, EnvironmentCustomImageRuntimeConfigBinding (+53 more)

### Community 42 - "feedback.ts"
Cohesion: 0.08
Nodes (59): appendNote(), asBoolean(), asNumber(), asRecord(), asString(), buildAgentContext(), buildClaudeTraceFiles(), buildCodexTraceFiles() (+51 more)

### Community 43 - "metrics.ts"
Cohesion: 0.01
Nodes (268): createBetterAuthHandler(), normalizeAuthLocationHeader(), MetricsIngestOptions, body(), RETRY_INSTANT_ALIGNMENTS, TRANSIENT_RETRY_FLOOR_JITTER_MAX_MS, ACCEPTED_INTERACTION_OUTCOME_METRIC, ACCEPTED_INTERACTION_OUTCOME_METRICS_REFRESH_SUCCESS_METRIC (+260 more)

### Community 44 - "workspace-file-resources.ts"
Cohesion: 0.07
Nodes (62): AutoDiscovered, availableFileList(), candidateFromExecutionWorkspace(), candidateFromProjectWorkspace(), contentTypeForPath(), DENIED_SEGMENTS, denyReasonForPathSegments(), directoryResource() (+54 more)

### Community 45 - "openapi.ts"
Cohesion: 0.04
Nodes (47): ACCEPTED_OPERATIONS, AUTHENTICATED_OPERATIONS, AUTHENTICATED_SECURITY, BOARD_ONLY_OPERATIONS, BOARD_ONLY_PREFIXES, BOARD_SECURITY, cloudCompanyBodySchema, cloudCompanyQuerySchema (+39 more)

### Community 46 - "skills-catalog.ts"
Cohesion: 0.11
Nodes (33): resolveRawGitHubUrl(), CatalogManifestFile, CatalogManifestUnavailableError, copyCatalogSkillFile(), devCatalogManifestPath, devCatalogPackageRoot, fetchCatalogSourceFile(), getCatalogManifest() (+25 more)

### Community 47 - "github-app-auth.ts"
Cohesion: 0.03
Nodes (145): GithubWebhookConfig, __test_stackedChildDirective, asCommitStatusFailure(), base64Url(), BranchState, ClassifiedGithubHttpFailure, classifyGithubHttpFailure(), classifyPullRequestNotFound() (+137 more)

### Community 48 - "services/routines.ts"
Cohesion: 0.07
Nodes (41): ACTIVITY_GATE_IGNORED_ACTIONS, ActivityGateEvaluation, Actor, assertRoutineCanEnable(), assertRoutineVariableDefinitions(), assertScheduleCompatibleVariables(), buildRoutineRevisionSnapshot(), canonicalSnapshot() (+33 more)

### Community 49 - "agent-adapter-validation-routes.test.ts"
Cohesion: 0.11
Nodes (18): createApp(), externalAdapter, mockAccessService, mockAgentInstructionsService, mockAgentService, mockApprovalService, mockBudgetService, mockCompanySkillService (+10 more)

### Community 50 - "effective-run-config-fingerprints.ts"
Cohesion: 0.08
Nodes (42): buildSecretManifestIndex(), CanonicalizeContext, canonicalizeEffectiveRunConfigCategory(), canonicalizeEnvRecord(), canonicalizePlainEnvValueForHash(), canonicalizeValue(), canonicalRecord(), canonicalSecretMetadata() (+34 more)

### Community 51 - "pluginLoader"
Cohesion: 0.05
Nodes (28): BUNDLED_PLUGIN_PACKAGES, isIsolatedSdkPluginPackage(), ISOLATED_SDK_PLUGIN_PACKAGES, isolatedPluginsRoot(), resolveDefaultInstallDir(), sanitizePackageNameForPath(), getDeclaredPageRoutePaths(), getMinimumHostVersion() (+20 more)

### Community 52 - "penstock-availability-gate.ts"
Cohesion: 0.11
Nodes (18): PenstockProbeOutcomeLabel, PenstockProbePathLabel, CacheEntry, capacityRetryFromBody(), parseOptionalDate(), parseRetryAfterSeconds(), PenstockAvailabilityGateAllowResult, PenstockAvailabilityGateDenyResult (+10 more)

### Community 53 - "authorization.ts"
Cohesion: 0.08
Nodes (33): membershipColumns, principalGrantColumns, AGENT_UNASSIGNED_CLAIM_DENIED_ORIGIN_KINDS, AgentAuthorizationRow, AgentHierarchyRow, agentIsInSubtree(), AssignmentPolicyEffect, AuthorizationAction (+25 more)

### Community 54 - "activity-log.ts"
Cohesion: 0.06
Nodes (32): GrantInput, MemberArchiveInput, MembershipRow, ACTIVITY_ACTION_TO_PLUGIN_EVENT, ActivityPublish, eventTypeForActivityAction(), LogActivityInput, PLUGIN_EVENT_SET (+24 more)

### Community 55 - "execution-workspace-cleanup.test.ts"
Cohesion: 0.04
Nodes (65): acquireBranchRunClaim(), BranchClaimConflictError, BranchClaimReadDb, BranchRunClaim, canonicalizeGitRemoteIdentity(), computeBranchClaimKey(), getHeartbeatRunState(), isConstraintConflict() (+57 more)

### Community 56 - "tool-gateway.test.ts"
Cohesion: 0.09
Nodes (6): awaitRateLimitWindow(), createApprovedToolAction(), createTestToolGatewayService(), Db, FakeMcpRequest, ToolGatewayServiceOptions

### Community 57 - "external-runtime-reservations.ts"
Cohesion: 0.08
Nodes (33): bindExternalRuntimeReservationIsolation(), claimRunWithExternalRuntimeSlot(), claimRunWithExternalRuntimeSlotOutcome(), claimRunWithExternalRuntimeSlotPool(), ExternalRuntimeClaim, ExternalRuntimeClaimOutcome, ExternalRuntimeClaimRefusal, ExternalRuntimeIsolationConflictCause (+25 more)

### Community 58 - "issue-agent-mutation-ownership-routes.test.ts"
Cohesion: 0.05
Nodes (35): cheapRecoveryDedupeHarness(), collectSqlParams(), createApp(), createAuthorizationDecisionDb(), createRunContextDb(), createWatchdogDb(), DeniedWriteLookupKind, deniedWriteLookupLimitStub() (+27 more)

### Community 59 - "redaction.ts"
Cohesion: 0.05
Nodes (90): AgentWorkspaceCommandViewer, asRecord(), containAgentConfig(), containAgentMetadata(), maskAgentWorkspaceStrategyCommands(), maskAgentWorkspaceStrategyCommandsInner(), OMIT_REDACTED_ADAPTER_VALUE, projectApprovalPayloadForRead() (+82 more)

### Community 60 - "adapters.ts"
Cohesion: 0.12
Nodes (41): buildExternalAdapters(), extractUiParserSource(), getOrExtractUiParserSource(), getUiParserSource(), loadExternalAdapterPackage(), loadFromRecord(), reloadExternalAdapter(), resolvePackageDir() (+33 more)

### Community 61 - "conflict"
Cohesion: 0.11
Nodes (45): conflict(), updateMember(), updateMemberAndPermissions(), buildFolderViews(), resolve(), FolderRow, folderService(), assertMutableFolder() (+37 more)

### Community 62 - "services/execution-workspaces.ts"
Cohesion: 0.06
Nodes (61): assertBranchReconcileRuntimeServicesStopped(), assertBranchReconcileWorkspaceIsSafe(), assertLockedBranchReconcileWorkspaceStillMatchesInspection(), assigneeMatchesExecutionPrincipal(), cloneRecord(), deriveAgentCwd(), execFileAsync, ExecutionWorkspaceBranchReconcileActor (+53 more)

### Community 63 - "scrape-metrics-collector.ts"
Cohesion: 0.04
Nodes (71): describeHeldAgentStartLocks(), EXTERNAL_RUNTIME_RESERVATION_STRAND_SILENCE_MS, refreshExternalRuntimeReservationStrandMetrics(), TERMINAL_RUN_STATUSES, AGENT_START_LOCK_HELD_SECONDS_METRIC, AGENT_START_LOCK_PHASE_SECONDS_METRIC, DB_POOL_CONNECTIONS_METRIC, DB_POOL_WAITING_QUERIES_METRIC (+63 more)

### Community 64 - "better-auth.ts"
Cohesion: 0.10
Nodes (34): BetterAuthGetSessionApi, BetterAuthHandlerTarget, BetterAuthInstance, BetterAuthSessionResolver, BetterAuthSessionUser, buildBetterAuthAdvancedOptions(), buildBetterAuthRateLimitOptions(), buildDexOAuthProviderConfigFromEnv() (+26 more)

### Community 66 - "storage/types.ts"
Cohesion: 0.09
Nodes (26): DurableRunLogStoreOptions, resolveRunLogS3(), createStorageServiceFromConfig(), getStorageService(), signatureForConfig(), createLocalDiskStorageProvider(), normalizeObjectKey(), resolveWithin() (+18 more)

### Community 67 - "body-parsers.ts"
Cohesion: 0.07
Nodes (30): normalizeIssueAttachmentMaxBytes(), DEFAULT_JSON_BODY_LIMIT, PORTABLE_JSON_BODY_LIMIT, PORTABLE_JSON_BODY_LIMIT_BYTES, captureRawBody(), registerBodyParsers(), safeParserErrors(), shouldCaptureRawBody() (+22 more)

### Community 68 - "createPluginJobScheduler"
Cohesion: 0.14
Nodes (23): advanceToNextMonth(), FIELD_SPECS, FieldSpec, findNext(), nextCronTick(), nextCronTickFromExpression(), parseCron(), ParsedCron (+15 more)

### Community 69 - "plugin-database.ts"
Cohesion: 0.06
Nodes (48): ApplyPluginMigrationsOptions, assertAllowedPublicRead(), assertIdentifier(), assertNoBannedSql(), assertNoEscapeStringLiterals(), assertNoGucWrite(), assertNoUnextractedSchemaRefs(), assertNoUnextractedSchemaRefsInAll() (+40 more)

### Community 70 - "local-service-supervisor.ts"
Cohesion: 0.16
Nodes (33): adoptLocalServiceFromPortOwner(), createLocalServiceKey(), doesLocalServiceRecordMatchCwd(), execFileAsync, findAdoptableLocalService(), findLocalServiceRegistryRecordByRuntimeServiceId(), getRuntimeServiceRegistryPath(), getRuntimeServicesDir() (+25 more)

### Community 71 - "services/projects.ts"
Cohesion: 0.10
Nodes (32): recordProjectPrimaryWorkspaceFallback(), attachGoals(), attachListMetrics(), attachWorkspaces(), buildManagedProjectDefaults(), buildProjectListMetricMaps(), CreateWorkspaceInput, deriveNameFromCwd() (+24 more)

### Community 72 - "org-chart-svg.ts"
Cohesion: 0.10
Nodes (34): avatarGridHeight(), avatarGridRows(), avatarGridWidth(), cardHeight(), cardWidth(), collapseToAvatars(), countNodes(), defaultRenderCard() (+26 more)

### Community 73 - "environment-run-orchestrator.ts"
Cohesion: 0.08
Nodes (37): DEFAULT_K8S_REMOTE_CWD, DEFAULT_SANDBOX_REMOTE_CWD, isPlainObject(), isStringRecord(), resolveEnvironmentExecutionTarget(), resolveEnvironmentExecutionTransport(), EnvironmentAcquisitionResult, EnvironmentErrorCode (+29 more)

### Community 74 - "issue-thread-interactions.ts"
Cohesion: 0.04
Nodes (72): ACKNOWLEDGEABLE_OUTCOME_INTERACTION_KINDS, assertExpectedOutcomeRefResolves(), assertRequestConfirmationTargetIsCurrent(), buildInteractionResolvedCounts(), buildIssueDocumentTargetFromDocument(), buildIssueDocumentTargetFromSnapshot(), buildStaleTargetResult(), buildSupersededByCommentResult() (+64 more)

### Community 75 - "tool-access-service.test.ts"
Cohesion: 0.08
Nodes (27): canonicalToolArguments(), hashToolValue(), isPlainObject(), PROMPT_INJECTION_PATTERNS, readSignedToolArguments(), readSignedToolArgumentsPayload(), resolveToolActionSigningSecret(), scanPromptInjection() (+19 more)

### Community 76 - "run-liveness.ts"
Cohesion: 0.12
Nodes (34): findCommentNextAction(), actionabilityText(), classifyRunActionability(), classifyRunLiveness(), combinedOutput(), compactReason(), declaredBlocker(), DEFAULT_EVIDENCE (+26 more)

### Community 77 - "services/cloud-upstreams.ts"
Cohesion: 0.05
Nodes (77): activationChecklistFromReport(), activationEntityLabel(), asRecord(), assertActivationEntityType(), buildEntitiesFromPortableExport(), buildLocalChunks(), buildLocalUpstreamExportBundle(), buildWarnings() (+69 more)

### Community 78 - "agentService"
Cohesion: 0.07
Nodes (57): defaultPermissionsForRole(), normalizeAgentPermissions(), NormalizedAgentPermissions, describeAgentStartLockDispatchHealth(), AgentConfigSnapshot, agentService(), assertBuiltInAgentMetadataMutationAllowed(), assertCompanyShortnameAvailable() (+49 more)

### Community 79 - "company-search.ts"
Cohesion: 0.07
Nodes (56): activeIssueFilters(), artifactResult(), COMPANY_SEARCH_BRANCH_FETCH_LIMIT, companySearchBranchFetchLimit(), companySearchService(), countAgents(), countArtifacts(), countProjects() (+48 more)

### Community 80 - "task-watchdogs.ts"
Cohesion: 0.04
Nodes (70): wakeRequestTargetsAnyIssueCondition(), wakeRequestTargetsIssueCondition(), wakeRequestTargetsIssue(), ActorFields, assertWatchdogAgentInvokable(), assertWatchedIssue(), buildStoppedFingerprintComment(), classifyTaskWatchdogSubtree() (+62 more)

### Community 81 - "git-worktree-ownership.ts"
Cohesion: 0.13
Nodes (31): authorizeOwnedGitWorktreeCleanup(), classifyWorktreeOwnership(), describeDeclinedCleanup(), describeOwner(), describeUnreadableRegistry(), directoryExists(), findGitWorktreeRegistration(), formatWorktreeOwnerLockReason() (+23 more)

### Community 82 - "services/smoke-lab.ts"
Cohesion: 0.06
Nodes (39): allocateFetchAllowedLoopbackPort(), appendRedirectParam(), asRecord(), assertSmokeOAuthRedirectUri(), escapeHtml(), FETCH_BLOCKED_PORTS, FIXTURE_TOOLS, FixtureTool (+31 more)

### Community 83 - "workspace-runtime.test.ts"
Cohesion: 0.05
Nodes (58): WORKSPACE_BASE_REF_REFRESH_FAILURES_METRIC, WorkspaceOperationRecorder, createGitLinkExclusivelyForTests, executeProcessForTests, GIT_INDEX_LOCK_STALE_MS, GitCommandFailedError, isInconclusiveGitFailureForTests, isProcessGroupAliveForTests (+50 more)

### Community 84 - "heartbeat-process-recovery.test.ts"
Cohesion: 0.04
Nodes (45): PROCESS_LOST_LIVENESS_NULL_METRIC, PROCESS_LOST_TOTAL_METRIC, ISSUE_ASSIGNMENT_RECOVERY_PER_AGENT_SWEEP_LIMIT, allowPenstockGate, drainInFlightExecutions(), expectSourceScopedStrandedRecoveryAction(), expectStrandedRecoveryArtifacts(), isPidAlive() (+37 more)

### Community 85 - "worktree-config.ts"
Cohesion: 0.08
Nodes (45): readConfigFile(), resolveDefaultConfigPath(), findConfigFileFromAncestors(), resolvePaperclipConfigPath(), resolvePaperclipEnvPath(), ansi, color(), EmbeddedPostgresInfo (+37 more)

### Community 86 - "worker-singleton-supervisor.ts"
Cohesion: 0.16
Nodes (16): APPROVAL_GATE_RECONCILER_TICK_PHASE, MEASURED_HEADROOM_BAND_MINUTES, MEASURED_RICH_BAND_MINUTES, MERGED_PR_RECONCILER_TICK_PHASE, PR_REVIEW_STATE_RECONCILER_TICK_PHASE, TERMINAL_GATE_RECONCILER_TICK_PHASE, SCHEDULER_LEASE_RENEW_INTERVAL_MS, defaultScheduler (+8 more)

### Community 87 - "pluginManagedRoutineService"
Cohesion: 0.23
Nodes (22): buildRoutineDefaults(), managedByPlugin(), normalizeRef(), pluginManagedRoutineService(), createManagedRoutine(), declarationFor(), ensureDefaultTriggers(), get() (+14 more)

### Community 88 - "secrets/types.ts"
Cohesion: 0.10
Nodes (22): awsSecretsManagerProvider, gcpSecretManagerProvider, unavailableProvider(), externalFingerprint(), prepareExternalReference(), vaultProvider, checkSecretProviders(), listSecretProviders() (+14 more)

### Community 89 - "plugin-job-scheduler.ts"
Cohesion: 0.08
Nodes (19): PluginRouteJobDeps, PluginJobCoordinator, PluginJobCoordinatorOptions, PluginJobScheduler, PluginJobSchedulerOptions, SchedulerDiagnostics, TriggerJobResult, CompleteJobRunInput (+11 more)

### Community 90 - "heartbeatService"
Cohesion: 0.02
Nodes (264): publishPluginDomainEvent(), processPendingImageBumpForAgent(), evaluateAgentInvokability(), shouldCancelRunsForNonInvokableAgent(), getActiveAgentIds(), markAgentStartLockPhase(), rethrowIfAgentStartLockAborted(), runDetachedFromAgentStartLock() (+256 more)

### Community 91 - "config.ts"
Cohesion: 0.04
Nodes (71): CWD_ENV_PATH, DatabaseMode, describeNumericCandidate(), detectTailnetBindHost(), loadConfig(), MAX_TIMER_DELAY_MS, NUMERIC_SETTING_BOUNDS, numericEnv() (+63 more)

### Community 92 - "listBlockedInboxIssues"
Cohesion: 0.07
Nodes (39): activeRunMapForIssues(), activeRunMapKey(), blockedByMapForIssues(), blockedInboxAttentionResponseFields(), blockedInboxResponseDescription(), blockedInboxSearchText(), chunkList(), collectTerminalBlockers() (+31 more)

### Community 93 - "recovery/service.ts"
Cohesion: 0.02
Nodes (103): FRESHNESS, ISSUE_REF, findExistingIssueBlockersResolvedWake(), IDEMPOTENT_DEPENDENCY_WAKE_STATUSES, ISSUE_BLOCKERS_RESOLVED_WAKE_REASON, POD_GIT_TRANSPORT_FAILURE, ACTION_SCOPED_SWEEP_NAMES, ActionScopedSweepName (+95 more)

### Community 94 - "agent-instructions.ts"
Cohesion: 0.14
Nodes (41): resolvePlannedRealPath(), AgentInstructionsBundle, AgentInstructionsFileDetail, AgentInstructionsFileSummary, agentInstructionsService(), deleteFile(), ensureWritableBundle(), exportFiles() (+33 more)

### Community 95 - "issue-checkout-status.ts"
Cohesion: 0.06
Nodes (27): externalWaitDescriptionCandidate, externalWaitFromDescription(), WakeupOptions, checkoutRestoreStatusExpression, checkoutRestoreTargetStatus(), DbOrTransaction, hasCancelledBlocker, hasPendingBlocker (+19 more)

### Community 96 - "hot-restart.ts"
Cohesion: 0.12
Nodes (29): prepareHotRestartShutdown(), reconcileHotRestartAdoption(), toHotRestartIntentRun(), isProcessAlive(), isTrackedLocalChildProcessAdapter(), mergeHotRestartAdoptionResultJson(), asBoolean(), asNumber() (+21 more)

### Community 97 - "process-crash-guard.ts"
Cohesion: 0.08
Nodes (30): CrashTimeRunMarker, installWorkerCrashGuard(), markInFlightRunsForWorkerCrash(), registerCrashTimeRunMarker(), resetCrashTimeRunMarkerForTest(), CRASH_GUARD_EXIT_CODE, CrashGuardContext, CrashGuardLogger (+22 more)

### Community 98 - "productivity-review-service.test.ts"
Cohesion: 0.05
Nodes (27): DEFAULT_PRODUCTIVITY_REVIEW_HIGH_CHURN_HOURLY, DEFAULT_PRODUCTIVITY_REVIEW_HIGH_CHURN_SIX_HOURS, DEFAULT_PRODUCTIVITY_REVIEW_MAX_REFRESH_COMMENTS, DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS, DEFAULT_PRODUCTIVITY_REVIEW_REFRESH_INTERVAL_MS, ISSUE_MONITOR_WAKE_CLAIM_TTL_MS, PRODUCTIVITY_REVIEW_MIN_REFRESH_INTERVAL_MS, PRODUCTIVITY_REVIEW_REFRESH_COMMENT_PREFIX (+19 more)

### Community 99 - "aws-secrets-manager-provider.ts"
Cohesion: 0.09
Nodes (35): asAwsSecretsManagerMaterial(), asOptionalNonEmptyString(), assertNotManagedNamespaceExternalRef(), AwsCredentialIdentity, awsCredentialProviders, awsDateParts(), AwsSecretsManagerConfig, AwsSecretsManagerListSecretEntry (+27 more)

### Community 100 - "issue-comment-reopen-routes.test.ts"
Cohesion: 0.06
Nodes (37): commentEffectLedger, drizzleTableName, insertedTableNames(), installActor(), lastSelectedTable, LedgerRow, ledgerRows, mockAccessService (+29 more)

### Community 101 - "pipelines-aggregation.ts"
Cohesion: 0.09
Nodes (28): ActiveWork, AttentionCaller, boundedLimit(), CASE_CHILDREN_TREE_MAX_DEPTH, CASE_CHILDREN_TREE_MAX_NODES, CaseChildNode, CaseChildrenRollup, caseDisplay() (+20 more)

### Community 102 - "sandbox-provider-runtime.ts"
Cohesion: 0.07
Nodes (27): findReusableSandboxLeaseId(), AcquireSandboxLeaseInput, acquireSandboxProviderLease(), assertProviderConfig(), buildFakeSandboxProbe(), DestroySandboxLeaseInput, FakeSandboxProvider, findReusableSandboxProviderLeaseId() (+19 more)

### Community 103 - "execution-workspace-policy.ts"
Cohesion: 0.04
Nodes (65): buildExecutionWorkspaceAdapterConfig(), cloneRecord(), defaultIssueExecutionWorkspaceSettingsForProject(), ExecutionWorkspaceEnvironmentResolution, ExecutionWorkspaceEnvironmentSource, executionWorkspaceUsesGitWorktree(), executionWorkspaceUsesPerRunScope(), gateProjectExecutionWorkspacePolicy() (+57 more)

### Community 104 - "plugin-host-services.ts"
Cohesion: 0.03
Nodes (83): RFC-1918, badRequest(), parseKind(), computeETag(), MIME_TYPES, PluginUiStaticRouteOptions, pluginUiStaticRoutes(), resolvePluginUiDir() (+75 more)

### Community 105 - "plugin-worker-manager.ts"
Cohesion: 0.05
Nodes (62): ActiveInvocation, ANTHROPIC_ROUTING_ENV_KEYS, anthropicRoutingEnv(), appendStderrExcerpt(), createPluginWorkerHandle(), attachStdioHandlers(), callInternal(), cancelPendingRestart() (+54 more)

### Community 106 - "sweep-wake-preflight.ts"
Cohesion: 0.11
Nodes (32): compareSweepWakeFrame(), currentMinuteBucket(), detectSweepWakeRace(), equalStringArrays(), getIssueSnapshot(), isCompanyFlagEnabled(), isValidIsoDate(), isValidSweepWakeFrame() (+24 more)

### Community 107 - "parseIssueExecutionState"
Cohesion: 0.11
Nodes (32): dispatchWatchdogRearmDelayMs(), clearIssueMonitorAndRecover(), dispatchClaimedIssueMonitor(), findOpenIssueMonitorRecoveryIssue(), formatIssueIdentifierLink(), monitorRecoveryComment(), monitorRecoveryDetails(), monitorRecoveryPolicy() (+24 more)

### Community 108 - "project-env-response-boundary.test.ts"
Cohesion: 0.13
Nodes (17): ENV_VALUE_MASK, maskBinding(), maskEnvBindings(), plainValueOf(), restoreMaskedEnvBindings(), PROJECT_ENV_VALUE_MASK, derivedStageAutomationPayload(), createApp() (+9 more)

### Community 109 - "normalizeIssueExecutionPolicy"
Cohesion: 0.11
Nodes (26): isLapsedMonitorRearmPatch(), reconcileUndeliverableIssueMonitors(), applyIssueExecutionPolicyTransition(), buildIssueMonitorClear(), buildIssueMonitorEligibilityClear(), issueHoldsClearableMonitor(), monitorClearReasonForIssue(), normalizeIssueExecutionPolicy() (+18 more)

### Community 110 - "external-objects.ts"
Cohesion: 0.05
Nodes (69): runSingleFileUpload(), addSeconds(), createExternalObjectDetectorRegistry(), detect(), createExternalObjectResolverRegistry(), find(), createPluginProviderDetector(), ExternalObjectDetection (+61 more)

### Community 111 - "environment-routes.test.ts"
Cohesion: 0.08
Nodes (22): currentActor, mockAccessService, mockAgentService, mockCancelPluginEnvironmentInteractiveSetup, mockCapturePluginEnvironmentTemplate, mockDeletePluginEnvironmentTemplate, mockEnvironmentCustomImageService, mockEnvironmentService (+14 more)

### Community 112 - "services/dashboard.ts"
Cohesion: 0.07
Nodes (36): dashboardRoutes(), parsePositiveNumber(), readSingleStringParam(), readUuidParam(), RECOVERY_ACTION_QUERY_KEYS, buildDismissedAtByKey(), sidebarBadgeRoutes(), AgentReviewCounts (+28 more)

### Community 113 - "identifier-allocator.ts"
Cohesion: 0.12
Nodes (17): allocateFromLinear(), allocateFromPaperclip(), allocateIdentifier(), AllocateIdentifierInput, AllocateIdentifierResult, allocationFromLinearIssue(), CreatedLinearIssue, createLinearIssue() (+9 more)

### Community 114 - "issue-execution-policy.ts"
Cohesion: 0.08
Nodes (44): ActorLike, actorPrincipal(), applyIssueExecutionStageTransition(), applyMonitorTransition(), AssigneeLike, assigneePrincipal(), blankExecutionState(), buildChangesRequestedState() (+36 more)

### Community 115 - "approval-queue-metrics.test.ts"
Cohesion: 0.15
Nodes (10): BOARD_DECISION_STATUSES, MERGE_GATE_DECISION, PENDING_SINCE, refreshApprovalQueueMetrics(), APPROVAL_LAST_DECISION_TIMESTAMP_METRIC, APPROVAL_OLDEST_PENDING_AGE_METRIC, APPROVAL_QUEUE_METRICS_REFRESH_SUCCESS_METRIC, APPROVALS_PENDING_METRIC (+2 more)

### Community 116 - "ui-branding.ts"
Cohesion: 0.09
Nodes (31): readBrandedStaticIndexHtml(), tempDir(), applyUiBranding(), createFaviconDataUrl(), DEFAULT_FAVICON_LINKS, deriveColorFromSeed(), escapeHtmlAttribute(), getWorktreeUiBranding() (+23 more)

### Community 117 - "agent-cross-tenant-authz-routes.test.ts"
Cohesion: 0.09
Nodes (24): assertAuthenticated(), assertBoard(), assertCompanyAccess(), assertInstanceAdmin(), baseAgent, baseKey, createApp(), getAccessibleResource() (+16 more)

### Community 118 - "agent-permissions-routes.test.ts"
Cohesion: 0.07
Nodes (25): agentActorApp(), baseAgent, createApp(), createDbStub(), mockAccessService, mockAgentInstructionsService, mockAgentService, mockApprovalService (+17 more)

### Community 119 - "routes/approvals.ts"
Cohesion: 0.15
Nodes (24): ALLOWED, approvalResolutionResponse(), approvalRoutes(), approvalReadOptions(), assertApprovalMutationAllowedByRunContext(), resolveBoardEscalationCoalesceKey(), stampPriors(), ApprovalRunContextDecision (+16 more)

### Community 120 - "services/resource-memberships.ts"
Cohesion: 0.15
Nodes (9): assertBoardSelfMembershipAccess(), BoardActor, evaluatePolicy(), MembershipChangeKind, MembershipUpdateResult, PolicyDecision, ResourceMembershipPolicyHook, assertMutationAllowed() (+1 more)

### Community 121 - "company-artifacts.ts"
Cohesion: 0.10
Nodes (26): ArtifactCursor, ArtifactGroupBy, attachmentContentPath(), buildArtifactGroups(), buildArtifactsGroupHref(), buildIssueHref(), classifyMediaKind(), companyArtifactsService() (+18 more)

### Community 122 - "productivityReviewService"
Cohesion: 0.07
Nodes (64): buildThresholds(), extractReviewTriggerFromDescription(), isActiveProductivityReviewUniqueConflict(), isApprovalGatedSuppression(), isMonitorScheduledSuppression(), isSoftStopTrigger(), isTerminalGateClosableTriggerSet(), isTerminalIssueStatus() (+56 more)

### Community 123 - "plugin-config-masking.ts"
Cohesion: 0.06
Nodes (66): containsRedactedAdapterValue(), maskUnwalkableAgentConfigForRead(), walk(), restoreRedactedAdapterValue(), restoreRedactedAdapterValueInner(), restoreRedactedAgentMetadata(), stripRedactedEnvBindingsFromAdapterConfig(), RFC-6901 (+58 more)

### Community 124 - "ensurePersistedExecutionWorkspaceAvailable"
Cohesion: 0.06
Nodes (81): assertWorktreePathUnchanged(), branchIncoherenceValidationFailure(), checkOutEmptySubmodules(), classifyGitCheckoutProbeFailure(), countBaseRefRefreshFailure(), createGitLinkExclusively(), describeHusk(), detectDefaultBranch() (+73 more)

### Community 125 - "api-compression.ts"
Cohesion: 0.15
Nodes (21): API_COMPRESSION_THRESHOLD_BYTES, apiCompression(), ApiCompressionOptions, deflateAsync, EncodingPreference, gzipAsync, isJsonContentType(), normalizeEndArgs() (+13 more)

### Community 126 - "github-review-gate-authority.ts"
Cohesion: 0.06
Nodes (54): ghGraphQlPullRequestFields(), activateGithubReviewGateDelivery(), affectsProtectedBase(), approvalAddsOnlyClearingEvidence(), Candidate, claimDueGithubReviewGateDeliveries(), COMMENT_ACTIONS, commentSignals() (+46 more)

### Community 127 - "live-events-ws.ts"
Cohesion: 0.10
Nodes (20): authorizeUpgrade(), closeUpgradeSocket(), get(), hashToken(), headersFromIncomingMessage(), IncomingMessageWithContext, isUpgradeOriginAllowed(), isWritableUpgradeSocket() (+12 more)

### Community 128 - "isolation-reclaim-job.ts"
Cohesion: 0.05
Nodes (71): main(), ParsedArgs, parseReclaimArgs(), parseReclaimPlan(), runReclaimExecutor(), stderrLogger, buildIsolationReclaimJobManifest(), DEFAULT_RECLAIM_ACTIVE_DEADLINE_SECONDS (+63 more)

### Community 129 - "source-trust.ts"
Cohesion: 0.15
Nodes (19): sourceTrustForActorWrite(), buildCaseContextMarkdown(), fenceMarkdown(), formatPipelineConversationBodyDocumentContextMarkdown(), loadPipelineConversationBodyDocumentContext(), PIPELINE_CASE_BODY_CASE_DOCUMENT_KEY, PipelineConversationBodyDocumentContext, QueryableDb (+11 more)

### Community 130 - "issue-continuation-summary.ts"
Cohesion: 0.14
Nodes (25): AgentSummaryInput, asNonEmptyString(), buildContinuationSummaryMarkdown(), bulletList(), continuationSummaryParksExecutor(), extractContinuationSummaryNextAction(), extractMarkdownSection(), extractPathCandidates() (+17 more)

### Community 131 - "run-log-store.ts"
Cohesion: 0.09
Nodes (24): resolveRunLogBasePath(), resolveRunLogBasePathOverride(), key(), readFullRunLog(), createDurableRunLogStore(), ensureDir(), readLocalRange(), readS3Range() (+16 more)

### Community 132 - "github-status-delivery-outbox.ts"
Cohesion: 0.06
Nodes (53): githubAppCredentialsConfigured(), GitHubCommitStatusState, githubGetLatestCommitStatusForContext(), acquireGithubStatusKeyLease(), appendDeliveryRunEvent(), claimDueGitHubCommitStatusDeliveries(), classifyReviewerEvidenceError(), COALESCED_REEVALUATION_DELAY_MS (+45 more)

### Community 133 - "opencode-k8s-seed-transport.test.ts"
Cohesion: 0.12
Nodes (24): CapturedCall, classifyCall(), completionChunk(), initializeResult(), JsonRpcMessage, listen(), opencodeBin, opencodeEnv() (+16 more)

### Community 134 - "utils.ts"
Cohesion: 0.07
Nodes (50): execute(), execute(), processAdapter, summarizeStatus(), testEnvironment(), asBoolean, asNumber, asString (+42 more)

### Community 135 - "server-info.ts"
Cohesion: 0.15
Nodes (16): DEFAULT_BUILD_COMMIT_PATH, parseBuildCommit(), readBuildCommit(), ReadTextFile, BuildCommitCommand, buildCommitGitInfo(), createServerInfoSnapshot(), getGitLocalChanges() (+8 more)

### Community 136 - "low-trust-red-team-routes.test.ts"
Cohesion: 0.10
Nodes (9): SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY, parseWakePayloadFromMessage(), createApp(), Db, deleteCompaniesAfterSideEffectsDrain(), deleteDocuments(), deleteHeartbeatRunsAndWakeupsAfterActivityLogDrains(), Fixture (+1 more)

### Community 137 - "environmentService"
Cohesion: 0.16
Nodes (18): ACTIVE_CUSTOM_IMAGE_SETUP_STATUSES, cloneRecord(), countFromRows(), EnvironmentLeaseRow, EnvironmentListFilters, EnvironmentRow, environmentService(), hasConstraintName() (+10 more)

### Community 138 - "issue-pull-requests.ts"
Cohesion: 0.06
Nodes (58): collectCiBranchIdentifiers(), AUTHORED_LOC_EXCLUSION_RULES, AuthoredLocResult, computeAuthoredLoc(), ExclusionRule, GithubPullFile, isExcludedFromAuthoredLoc(), LOCKFILE_BASENAMES (+50 more)

### Community 139 - "issues-service.test.ts"
Cohesion: 0.06
Nodes (28): ISSUE_EXECUTION_LOCK_HOLDING_RUN_STATUSES, ISSUE_EXECUTION_LOCK_REAPABLE_NEVER_STARTED_RUN_STATUSES, runStatusHoldsIssueExecutionLock(), TERMINAL_HEARTBEAT_RUN_STATUS_VALUES, TERMINAL_HEARTBEAT_RUN_STATUSES, extractExecutiveHoldMarker(), findActiveExecutiveHold(), issueSearchArmsJoinOn() (+20 more)

### Community 140 - "getMetricsRegistry"
Cohesion: 0.04
Nodes (51): GITHUB_REVIEW_DELIVERY_COUNT_KEY, JOB_FAILED_HEARTBEAT_RETRY_REASON, AGENT_ERROR_DURATION_SECONDS_METRIC, AGENT_ERROR_REASON_AGENTS_METRIC, AGENT_ERROR_REASON_OLDEST_AGE_METRIC, AGENT_HEARTBEAT_AGE_SECONDS_METRIC, AGENT_HEARTBEAT_INTERVAL_SECONDS_METRIC, AGENT_WAKEUP_TERMINAL_FAILED_OLDEST_AGE_METRIC (+43 more)

### Community 141 - "trust-preset-resolver.ts"
Cohesion: 0.13
Nodes (24): assertLowTrustWorkspaceIsolation(), issueIdIsDescendantOf(), LOW_TRUST_RUNTIME_MANAGEMENT_TOOL_CLASS, workspaceIssueWithinLowTrustBoundary(), asRecord(), deny(), hasBoundaryScope(), intersectSets() (+16 more)

### Community 142 - "agent-skills-routes.test.ts"
Cohesion: 0.08
Nodes (17): createApp(), mockAccessService, mockAdapter, mockAgentInstructionsService, mockAgentService, mockApprovalService, mockBudgetService, mockCompanySkillService (+9 more)

### Community 143 - "issues-goal-context-routes.test.ts"
Cohesion: 0.08
Nodes (21): createApp(), legacyProjectLinkedIssue, mockAccessService, mockAgentService, mockDb, mockDocumentsService, mockEnvironmentService, mockExecutionWorkspaceService (+13 more)

### Community 144 - "routes/activity.ts"
Cohesion: 0.08
Nodes (33): activityRoutes(), COMPANY_ACTIVITY_QUERY_PARAMS, companyActivityQuerySchema, createActivitySchema, FEED_EXCLUDED_ACTIONS, ISSUE_RUNS_QUERY_PARAMS, issueRunsQuerySchema, rejectUnsupportedQueryParams() (+25 more)

### Community 145 - "isolation-reclaim-driver.test.ts"
Cohesion: 0.06
Nodes (50): driveIsolationReclaim(), DriveIsolationReclaimOptions, messageOf(), ReclaimClaimFailureKind, ReclaimClaimOutcome, ReclaimClaimPhase, ReclaimClaimTemplate, IsolationReclaimJobManifest (+42 more)

### Community 146 - "heartbeat-run-runtime-status.ts"
Cohesion: 0.14
Nodes (25): decorateHeartbeatRunRuntimeStatus(), recordCurrentHeartbeatRunRuntimeProgress(), isHeartbeatRunRuntimeStatusActive(), publishHeartbeatRunRuntimeProgress(), readRuntimeStatusIssueIdCandidate(), recordHeartbeatRunRuntimeProgress(), clearAllHeartbeatRunRuntimeStatuses(), clearHeartbeatRunRuntimeStatus() (+17 more)

### Community 147 - "linear-auth.ts"
Cohesion: 0.16
Nodes (21): claimLinearIssueEvent(), closeTimes(), companiesSigningLinearWebhook(), escapeHtml(), findLinearTunnelTarget(), isGoneInLinear(), isPendingLinearOAuthState(), linearApiToken() (+13 more)

### Community 148 - "synthetic-ssh-probe.ts"
Cohesion: 0.14
Nodes (12): classifyError(), computeMedian(), execFileAsync, extractSshHandshakeMs(), readSshdAuthAttempts(), runProbeOnce(), SyntheticProbeAlert, SyntheticProbeOptions (+4 more)

### Community 149 - "environment-custom-image-terminal-ws.test.ts"
Cohesion: 0.07
Nodes (11): EnvironmentCustomImageSshShell, closeServer(), createSession(), FakeSshShell, flushPromises(), futureDate(), listen(), require (+3 more)

### Community 150 - "issue-efficiency.ts"
Cohesion: 0.17
Nodes (16): AdapterUsage, adapterUsageForIssues(), ApportionedAdapter, apportionIssueAcrossAdapters(), CostSource, coverageForWindow(), CoverageReport, IssueEfficiency (+8 more)

### Community 151 - "issueService"
Cohesion: 0.03
Nodes (74): activeInboxArchiveFields(), alertmanagerAggregateCreationFingerprint(), appendAcceptanceCriteriaToDescription(), applyStatusSideEffects(), assertTransition(), buildPreRealizationExecutionWorkspaceSettings(), buildReusedExecutionWorkspaceConfigPatchFromIssueSettings(), deriveIssueCommentRunLogAttribution() (+66 more)

### Community 152 - "successful-run-handoff.ts"
Cohesion: 0.07
Nodes (54): ALERTMANAGER_ORIGIN_KIND, isAlertEscalationLadderOriginKind(), agentLinkRow(), AgentRow, boundedLinkText(), buildSuccessfulRunHandoffExhaustedNotice(), buildSuccessfulRunHandoffInstruction(), buildSuccessfulRunHandoffRequiredNotice() (+46 more)

### Community 153 - "companies-route-cross-company-authz.test.ts"
Cohesion: 0.12
Nodes (16): createApp(), createCompany(), exportPreviewResult(), exportRequest, exportResult(), importResult(), mockAccessService, mockAgentService (+8 more)

### Community 154 - "version.ts"
Cohesion: 0.14
Nodes (17): compactRecord(), DebugLog, GitDescribeCommand, hasGitMetadataBeforeNodeModulesBoundary(), hasPathSegment(), isPackagedInstall(), normalizeErrorField(), PackageJson (+9 more)

### Community 155 - "human-gated-ageing.ts"
Cohesion: 0.08
Nodes (43): AgedHumanGatedIssue, BlockerEdge, classifyHumanGatedWait(), comparePriority(), computeTransitivePayoff(), DEFAULT_ESCALATE_AFTER_DAYS_BY_PRIORITY, escalateAfterDaysFor(), formatAge() (+35 more)

### Community 157 - "worker-tier-proxy.ts"
Cohesion: 0.09
Nodes (28): RFC-7230, boardOrgAccessProxyGuard(), CONNECT_PHASE_ERROR_CODES, createWorkerProxyHandler(), fetchWithStartupRetry(), forwardRequestHeaders(), hasRequestBody(), HOP_BY_HOP_HEADERS (+20 more)

### Community 158 - "agent-start-lock.ts"
Cohesion: 0.03
Nodes (66): cache, CacheEntry, AgentStartLockAbortedError, AgentStartLockDispatchHealth, AgentStartLockOptions, agentStartLockSweepContext, currentAgentStartLockSignal(), abortedAgentId() (+58 more)

### Community 159 - "routes/agents.ts"
Cohesion: 0.03
Nodes (92): isRedactedEnvBinding(), keepSanitizedAgentMetadata(), REDACTED_ENV_SENTINEL, restoreRedactedAgentRuntimeConfig, readObject(), withholdRunEventTranscriptContent(), agentRoutes(), actorCanReadAgentConfigForResource() (+84 more)

### Community 160 - "pr-comment-review-gate.ts"
Cohesion: 0.03
Nodes (134): ActionableFeedbackOptions, ALLY_CONSOLIDATED_REVIEW_HEADING_PATTERN, ALLY_VERDICT_BLOCK_PATTERN, ALLY_VERDICT_OPENER_PATTERN, allyClaimedReviewHead(), AllyDispositionedPriorFinding, AllyFindingRef, AllyPriorFindingDisposition (+126 more)

### Community 161 - "github-api-refusal-metric.test.ts"
Cohesion: 0.10
Nodes (15): GITHUB_API_HELD_METRIC, GITHUB_API_REFUSALS_METRIC, GITHUB_API_REQUESTS_BY_ROUTE_METRIC, GITHUB_API_REQUESTS_METRIC, KNOWN_GITHUB_API_REFUSAL_REASONS, KNOWN_GITHUB_API_REFUSAL_RESOURCES, OTHER_GITHUB_API_REFUSAL_RESOURCE, UNKNOWN_GITHUB_API_REFUSAL_RESOURCE (+7 more)

### Community 162 - "recovery-observability.ts"
Cohesion: 0.08
Nodes (26): RESOLVED_ASSIGNEE_AGENT_ID_EVIDENCE_KEY, RESOLVED_ISSUE_STATUS_EVIDENCE_KEY, ACTIVE_STATUSES, classifyRecoveryHandoff(), DEFAULT_RECOVERY_RATE_THRESHOLD_PERCENT, evaluateRecoveryRateAlert(), HandoffClass, MAX_WINDOW_WEEKS (+18 more)

### Community 163 - "plugin-activation-boot-retry.test.ts"
Cohesion: 0.10
Nodes (14): FAILED_CLOSED_ERROR, FORGED_MARKER_ERROR, INITIALIZE_TIMEOUT_ERROR, SDK_INSTALL_RACE_ERROR, ghFetchMock, GithubHandlers, graphQlPullRequestsEnvelope(), graphQlReviewsEnvelope() (+6 more)

### Community 164 - "db-retry.ts"
Cohesion: 0.18
Nodes (15): compactErrorText(), describeDbError(), findPgError(), isDbError(), isPostgresSqlState(), isTransientDbError(), PgErrorFields, POSTGRES_SQLSTATE_CLASSES (+7 more)

### Community 165 - "authorizationService"
Cohesion: 0.10
Nodes (52): activeActorMembership(), activeResponsibleUserCanAuthorizeAgentGrantedSkillChange(), activeResponsibleUserCanAuthorizeIssueAction(), allow(), authorizationService(), agentHasMentionGrantOnIssue(), agentHasProductivityReviewGrantOnIssue(), agentHasRecoveryHandoffGrantOnIssue() (+44 more)

### Community 166 - "human-gated-ageing-digest.ts"
Cohesion: 0.06
Nodes (46): db, MAX_PRS, token, BlockerGraphInput, DEFAULT_MAX_ESCALATED, AGGREGATE_CHUNK_SIZE, buildDigestBody(), chunk() (+38 more)

### Community 167 - "company-member-roles.ts"
Cohesion: 0.21
Nodes (13): approveHumanJoinRequestFromInvite(), addCompanyMemberRemovalAccess(), assertCanManageCompanyMember(), getProtectedMemberReason(), resolveActorHumanRole(), normalizedTranscriptRole(), grantsForHumanRole(), HUMAN_COMPANY_MEMBERSHIP_ROLES (+5 more)

### Community 168 - "adapters/index.ts"
Cohesion: 0.07
Nodes (28): detectAdapterModel(), findActiveServerAdapter(), listAdapterModelProfiles(), registerServerAdapter(), requireServerAdapter(), setOverridePaused(), unregisterServerAdapter(), resolveInstructionsPathKey() (+20 more)

### Community 169 - "ac-policy-assignee-routing.ts"
Cohesion: 0.13
Nodes (16): AcPolicyAgentTargetReason, AcPolicyFilingTarget, AcPolicyFilingTargetInput, AcPolicyResolvedOwner, AcPolicySkippedAgent, AcPolicySweepAgent, AcPolicyUnroutableReason, AcPolicyUserTargetReason (+8 more)

### Community 170 - "company-portability-routes.test.ts"
Cohesion: 0.11
Nodes (13): cloudHeaders, createApp(), exportRequest, importRequest, mockAccessService, mockAgentService, mockBudgetService, mockCompanyArtifactsService (+5 more)

### Community 171 - "company-issue-identity-guard.test.ts"
Cohesion: 0.13
Nodes (19): raiseIssueCounterAfterImport(), ISSUE_IDENTITY_ACTIVITY_ACTION, IssueIdentityPlan, IssueIdentityRefusal, IssueIdentityRequest, IssueIdentityState, normalizeIssuePrefix(), planIssueIdentityChange() (+11 more)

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
Cohesion: 0.13
Nodes (16): AgentInvokability, AgentInvokabilityBlockReason, AgentOrgRow, AgentStatus, CompanyAgentRosterReader, DIRECT_NON_INVOKABLE_STATUSES, evaluateAgentInvokabilityFromDb(), invalidChainReason() (+8 more)

### Community 188 - "pipelineService"
Cohesion: 0.09
Nodes (39): redactRunError(), assertReviewTargetsInSet(), getAncestorCases(), getCaseWithStageForUpdateOrThrow(), getCaseWithStageOrThrow(), getPipelineOrThrow(), PipelinePermissionPreflightError, pipelineService() (+31 more)

### Community 189 - "issue-recovery-actions.ts"
Cohesion: 0.09
Nodes (33): ACTIVE_RECOVERY_ACTION_STATUSES, BLOCKED_AUTO_RESUME_SUPPRESSING_RECOVERY_ACTION_STATUSES, DbOrTransaction, isRecord(), IssueRecoveryActionRow, findSupersededRestoredClaim(), upsertSourceScopedUnlocked(), withSupersededRestoredClaimEvidence() (+25 more)

### Community 190 - "github-write-egress-scrub.test.ts"
Cohesion: 0.07
Nodes (31): Coverage, dockerfilePath, helpersPath, repoRoot, scannedServerFilesWritingToGitHub(), scannedServerSourceFiles(), SERVER_WRITE_COVERAGE, serverSourceDirectory (+23 more)

### Community 191 - "workspace-runtime-routes-authz.test.ts"
Cohesion: 0.06
Nodes (35): AGENT_PERMITTED_ISSUE_ADAPTER_CONFIG_KEYS, createApp(), mockAccessService, mockAgentService, mockDb, mockDbSelect, mockDbSelectFrom, mockDbSelectWhere (+27 more)

### Community 192 - "zoned-cron-equivalence.test.ts"
Cohesion: 0.13
Nodes (20): assertTimeZone(), floorToMinute(), getZonedMinuteFormatter(), getZonedMinuteParts(), matchesCronMinute(), nextCronTickInTimeZone(), WEEKDAY_INDEX, zonedMinuteFormatterCache (+12 more)

### Community 193 - "index.ts"
Cohesion: 0.05
Nodes (45): shouldEnablePrivateHostnameGuard(), Config, dbInheritedTimeoutSeries(), BetterAuthSessionResult, BetterAuthSessionUser, EmbeddedPostgresCtor, EmbeddedPostgresInstance, StartedServer (+37 more)

### Community 194 - "heartbeat-stop-metadata.ts"
Cohesion: 0.22
Nodes (16): isMaxTurnExhaustionRun(), buildHeartbeatRunStopMetadata(), defaultTimeoutSecForAdapter(), hasOwn(), HeartbeatRunOutcome, HeartbeatRunStopMetadata, HeartbeatRunStopReason, HeartbeatRunTimeoutPolicy (+8 more)

### Community 195 - "remote-http-endpoint-guard.ts"
Cohesion: 0.16
Nodes (14): assertPublicRemoteHttpEndpoint(), isPrivateOrReservedIp(), isPrivateOrReservedIpv4(), isPrivateOrReservedIpv6(), LookupResult, lookupWithTimeout(), parseIpv4Address(), parseMappedIpv4Hex() (+6 more)

### Community 196 - "run-scratch.ts"
Cohesion: 0.19
Nodes (13): buildHeartbeatRunScratchEnv(), cleanupHeartbeatRunScratch(), HEARTBEAT_RUN_SCRATCH_MARKER, HeartbeatRunScratch, HeartbeatRunScratchCleanupResult, HeartbeatRunScratchEnvResult, HeartbeatRunScratchMetadata, isPathInside() (+5 more)

### Community 197 - "pr-review-duplicate-issue-guard.ts"
Cohesion: 0.07
Nodes (44): readGithubPrReviewerAgentIds(), __test_buildPrReviewerTaskLockKeys, assertNotDuplicatePrReviewIssue(), buildPrReviewTaskKey(), candidatePullRequestRefs(), canonicalReviewTitleHeadSha(), configuredPrReviewerAgentIds(), declaresNotAReviewRequest() (+36 more)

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
Nodes (32): backstopSweepCompletionPath, RECOVERY_SWEEP_COVERED_ISSUE_STATUSES, STRANDED_ASSIGNED_ISSUE_STATUSES, STRANDED_RECOVERY_WAKE_BACKSTOP_FOLD_ONLY_STATUSES, STRANDED_RECOVERY_WAKE_BACKSTOP_ISSUE_STATUSES, AnyFn, blockSourceOnFreshIssue(), createApp() (+24 more)

### Community 203 - "dispatch-decline-instrumentation.test.ts"
Cohesion: 0.21
Nodes (11): AGENT_DISPATCH_DECLINED_METRIC, HEARTBEAT_RUN_FAILED_METRIC, KNOWN_DISPATCH_DECLINE_REASONS, normalizeDispatchDeclineReason(), UNKNOWN_DISPATCH_DECLINE_REASON, countInCode(), findUninstrumentedReturns(), findUnprovenAccumulatorReturns() (+3 more)

### Community 204 - "execution-policy-bootstrap.ts"
Cohesion: 0.17
Nodes (14): AdapterRegistryEnv, parseAdapterRegistryEnv(), setAdapterDisabled, reconcileAdapterAvailability(), ENTRY, KubernetesEnvironmentConfigInput, applyExecutionPolicyBootstrap(), bootstrapExecutionPolicyFromEnv() (+6 more)

### Community 205 - "heap-snapshot.ts"
Cohesion: 0.10
Nodes (36): collectPrunable(), ConcurrentSnapshotWriters, decideHeapSnapshot(), defaultHeapSnapshotRuntime, describeSentinelOutcome(), ensureHeapSnapshotDir(), findConcurrentSnapshotWriters(), HEAP_SNAPSHOT_EXTENSION (+28 more)

### Community 206 - "gbrain-client-factory.ts"
Cohesion: 0.15
Nodes (12): AuthbotCredentialEnvelope, AuthbotCredentialResponse, ClientsFile, HttpServerGbrainClient, JsonRpcResponse, OAuthMintBearerOpts, parseGbrainErrorPayload(), parseMcpResponseBody() (+4 more)

### Community 207 - "issueReferenceService"
Cohesion: 0.15
Nodes (20): diffIssueSummaries(), emptySummary(), issuePath(), issueReferenceService(), issueById(), listIssueReferenceSummary(), replaceSourceMentions(), syncAllForCompany() (+12 more)

### Community 208 - "issues-open-assignment-census.test.ts"
Cohesion: 0.18
Nodes (7): clampIssueListLimit(), OPEN_ASSIGNMENT_CENSUS_MAX_AGENT_GROUPS, OPEN_ISSUE_STATUSES, appAs(), oracle(), PRIORITY_RANK, rankOf()

### Community 209 - "agent-model-registry-validation.test.ts"
Cohesion: 0.05
Nodes (45): CLAUDE_CODE_EXACT_VERSION_RE, CLAUDE_CODE_RUNTIME_FROM_IMAGE, CLAUDE_CODE_VERSION_CONFIG_KEY, ClaudeCodeVersionPreviousScope, describeInadmissibleClaudeCodeVersion(), findInadmissibleClaudeCodeVersion(), InadmissibleClaudeCodeVersion, introducesClaudeCodeVersion() (+37 more)

### Community 210 - "cgroup-memory-metrics.test.ts"
Cohesion: 0.09
Nodes (34): CGROUP_ACTIVE_FILE_COMPONENT, CGROUP_ANON_COMPONENT, CGROUP_FILE_COMPONENT, CGROUP_FILE_DIRTY_COMPONENT, CGROUP_FILE_MAPPED_COMPONENT, CGROUP_FILE_WRITEBACK_COMPONENT, CGROUP_INACTIVE_FILE_COMPONENT, CGROUP_KERNEL_COMPONENT (+26 more)

### Community 211 - "result"
Cohesion: 0.06
Nodes (20): applyImageBumpToAgent(), ApplyResult, bumpAgentImagesForCompany(), BumpBatchSummary, ELIGIBLE_ADAPTER_TYPES, EligibleAgent, EXECUTING_RUN_STATUSES, isAgentExecuting() (+12 more)

### Community 212 - "issue-document-restore-routes.test.ts"
Cohesion: 0.13
Nodes (12): createApp(), mockAccessService, mockAgentService, mockDocumentsService, mockHeartbeatService, mockInstanceSettingsService, mockIssueService, mockIssueThreadInteractionService (+4 more)

### Community 213 - ".call"
Cohesion: 0.13
Nodes (7): awsProviderSafeMessage(), AwsSecretsManagerGateway, AwsSecretsManagerJsonGateway, classifyAwsProviderError(), loadAwsCredentials(), normalizeAwsError(), SecretProviderClientError

### Community 214 - "pr-review-request-ageing.ts"
Cohesion: 0.11
Nodes (33): AgedReviewRequest, AgedReviewRequestReport, AGENT_AUTHOR_LOGINS, AGENT_AUTHOR_SET, ALLY_REVIEW_IDENTITY_LOGINS, ALLY_REVIEW_IDENTITY_SET, ANSWERING_REVIEW_STATES, answeringHumanReviews() (+25 more)

### Community 215 - "issue-list-timeout-explain.ts"
Cohesion: 0.07
Nodes (63): buildIssueListAnalyzeProbeQuery(), captureIssueListAnalyzeProbe(), ISSUE_LIST_ANALYZE_PROBE_FLAG, ISSUE_LIST_ANALYZE_PROBE_MAX_CAPTURES, ISSUE_LIST_ANALYZE_PROBE_OPTIONS, ISSUE_LIST_ANALYZE_PROBE_TIMEOUT_MS, issueListAnalyzeProbeCapturesTaken(), issueListAnalyzeProbeTerm() (+55 more)

### Community 216 - "dev-server-status.ts"
Cohesion: 0.24
Nodes (10): DevServerHealthStatus, DevServerRestartRequest, getDevServerRestartRequestFilePath(), normalizeStringArray(), normalizeTimestamp(), PersistedDevServerStatus, readPersistedDevServerStatus(), toDevServerHealthStatus() (+2 more)

### Community 217 - "openapi-routes.test.ts"
Cohesion: 0.14
Nodes (21): buildOpenApiSpec, openApiRoutes(), apiPrefixes, CONDITIONAL_INSTANCE_ADMIN_OPERATIONS, createApp(), __dirname, explicitOpenApiCoverageExclusions, HTTP_METHODS (+13 more)

### Community 218 - "heartbeat-dependency-scheduling.test.ts"
Cohesion: 0.18
Nodes (6): DEP_BLOCKED_RETRY_REASON, composeSweepWakeFramePage(), quoteYamlScalar(), renderYamlArray(), mockAdapterExecute, mockGbrainCall

### Community 219 - "plugin-state-store.ts"
Cohesion: 0.15
Nodes (16): normalizeGbrainRecallStatus(), recordGbrainRecallOutcome(), assertIdentifier(), assertPluginFencingGeneration(), FENCING_GENERATION_LOST_CODE, PluginFencingPreconditionInput, quoteIdentifier(), ResolvedPluginFencingPrecondition (+8 more)

### Community 220 - "visibleIssueCondition"
Cohesion: 0.05
Nodes (60): CompanyUserRow, dayKeyExpr(), isoDay(), loadDailyStats(), loadWindowStats(), PROFILE_WINDOWS, resolveCompanyUser(), slugifyUserPart() (+52 more)

### Community 221 - "dispatch-readiness.ts"
Cohesion: 0.09
Nodes (35): allowsIssueInteractionWake(), BRANCH_CLAIM_RETRY_AT_CONTEXT_KEY, CARRIES_GITHUB_WAKE_CONTEXT_KEY, classifyHeartbeatWakeClass(), classifyQueuedRunForDependencyReap(), contextCarriesGithubWake(), deriveCommentId(), isBranchClaimRetryDeferred() (+27 more)

### Community 222 - "project-checkout-origin-reconciler.ts"
Cohesion: 0.10
Nodes (22): PROJECT_CHECKOUT_ORIGIN_MISMATCH_METRIC, PROJECT_CHECKOUT_ORIGIN_RECONCILE_COMPARED_METRIC, PROJECT_CHECKOUT_ORIGIN_RECONCILE_METRICS_REFRESH_SUCCESS_METRIC, ProjectCheckoutOriginMismatchEntry, setProjectCheckoutOriginMismatchMetrics(), setProjectCheckoutOriginReconcileMetricsRefreshSuccess(), directoryExists(), mapWithConcurrency() (+14 more)

### Community 223 - "pluginLifecycleManager"
Cohesion: 0.08
Nodes (16): isValidTransition(), LifecycleEventName, LifecycleEventPayload, PluginLifecycleEvents, pluginLifecycleManager, assertTransition(), deactivatePluginRuntime(), emitDomain() (+8 more)

### Community 224 - "isolation-workspace-reaper.ts"
Cohesion: 0.06
Nodes (47): AGENT_WORKSPACE_CLAIM_PREFIX, buildIsolationReclaimPlan(), classifyIsolationWorkspaceAge(), createDbUnreachableAgentCount(), defaultScheduler, deriveAgentWorkspaceClaimName(), hasNestedCheckout(), IsolationWorkspaceAgeVerdict (+39 more)

### Community 225 - "approvals-service.test.ts"
Cohesion: 0.09
Nodes (12): ApprovalRecord, expectRejectedWithoutMutation(), mockAgentService, mockLogActivity, mockNotifyHireApproved, readStatus(), withdrawalActor, candidate() (+4 more)

### Community 226 - "recovery-stranded-attendance-batch.test.ts"
Cohesion: 0.12
Nodes (19): PENDING_INTERACTION_MAX_AGE_MS, readStrandedAttendanceWindow(), createStrandedAttendancePrefetch(), windowFor(), windowIdsFor(), DEFAULT_STRANDED_ATTENDANCE_PREFETCH_TTL_MS, DEFAULT_STRANDED_ATTENDANCE_PREFETCH_WINDOW, IssueAttendanceEvidence (+11 more)

### Community 227 - "environment-custom-image-terminal-sessions.ts"
Cohesion: 0.12
Nodes (18): readFutureDate(), readNullableDate(), requireFutureCustomImageSetupExpiry(), EnvironmentCustomImageTerminalConnectionClose, EnvironmentCustomImageTerminalPayloadValidationFailureCode, EnvironmentCustomImageTerminalPayloadValidationResult, environmentCustomImageTerminalSessionStore, hashTerminalSessionToken() (+10 more)

### Community 228 - "company-skills-routes.test.ts"
Cohesion: 0.12
Nodes (12): createApp(), mockAccessService, mockAgentService, mockCatalogService, mockCompanySkillPolicyService, mockCompanySkillService, mockGetTelemetryClient, mockHeartbeatService (+4 more)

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
Cohesion: 0.08
Nodes (17): accessSvc, agentInstructionsSvc, agentSvc, assetSvc, companySkillSvc, companySvc, issueSvc, projectSvc (+9 more)

### Community 235 - "docker-opencode-runtime-pin.test.ts"
Cohesion: 0.13
Nodes (13): agentRuntimeBake, agentRuntimeImagesWorkflow, designerDockerfile, designerPackageLock, dockerAgentWorkflow, dockerDesignerWorkflow, dockerWorkflow, prWorkflow (+5 more)

### Community 236 - "done-gate-durable-artifact.test.ts"
Cohesion: 0.17
Nodes (3): createApp(), LOW_TRUST_REVIEW_PRESET, patchToDone()

### Community 237 - "environment-selection-route-guards.test.ts"
Cohesion: 0.20
Nodes (10): buildApp(), createIssueApp(), createProjectApp(), mockCompanyService, mockEnvironmentService, mockIssueReferenceService, mockIssueService, mockLogActivity (+2 more)

### Community 238 - "issue-execution-policy-routes.test.ts"
Cohesion: 0.10
Nodes (19): createApp(), issueWithClearedStalledMonitor(), issueWithTriggeredMonitor(), mockAccessService, mockDb, mockDbInsert, mockDbInsertValues, mockDbLeftJoinWhere (+11 more)

### Community 239 - "routines-routes.test.ts"
Cohesion: 0.15
Nodes (11): createApp(), mockAccessService, mockAnnotationService, mockGetTelemetryClient, mockLogActivity, mockRoutineService, mockTrackRoutineCreated, pausedRoutine (+3 more)

### Community 240 - "approval-gate-reconciler.ts"
Cohesion: 0.09
Nodes (33): gateAlreadyTerminalRefusal(), announcementBody(), announcementIdempotencyKey(), announcementMetadata(), ApprovalGateReconcileResult, ApprovalGateReconcilerOptions, ApprovalGateReconcilerScheduler, approvalGatesEquivalent() (+25 more)

### Community 241 - "stranded-blocked-issue-reconciler.ts"
Cohesion: 0.08
Nodes (33): createIssueDependencyReadiness(), listBlockedIssueAutoResumeSuppressions(), listCurrentBlockerIssueIdsFor(), listIssueDependencyReadinessMap(), listPendingFinalizeBlockerIssueIds(), lockIssuesForUpdate(), recomputeBlockedIssuesStatusIfReady(), recordBlockedPromotionAwaitingUserSkip() (+25 more)

### Community 242 - "buildOpenApiDocument"
Cohesion: 0.20
Nodes (8): buildOpenApiDocument(), isZodSchema(), jsonBody(), normalizeContent(), normalizeResponses(), OpenAPIRegistry, paramsSchemaFromPath(), registerCurrentRoute()

### Community 243 - "routes/projects.ts"
Cohesion: 0.05
Nodes (92): appendWithCap, maskWorkspaceRuntimeTextForRead(), maskWorkspaceStrategyShellTextForRead(), withholdWorkspaceOperationCapturedOutput(), assertNoAgentAdapterConfigMutation(), assertNoAgentRuntimeConfigAdapterConfigMutation(), boardActorIsTranscriptOperator(), decideRunTranscriptRead() (+84 more)

### Community 244 - "runtime-api.ts"
Cohesion: 0.56
Nodes (9): buildRuntimeApiCandidateUrls(), choosePrimaryRuntimeApiUrl(), collectReachableInterfaceHosts(), formatOrigin(), isLinkLocalHost(), isLoopbackHost(), isWildcardHost(), normalizeHost() (+1 more)

### Community 245 - "linear-webhook-fixtures.ts"
Cohesion: 0.29
Nodes (7): main(), readStdin(), LinearWebhookFixture, loadLinearWebhookFixtures(), sanitizeLinearWebhookFixture(), sanitizeLinearWebhookValue(), SECRET_HEADER_NAMES

### Community 246 - "routineService"
Cohesion: 0.07
Nodes (36): incrementRoutineDispatchMetric(), fillLegacyPipelineTriggers(), mapRoutineDescriptionDocument(), mapRoutineRevision(), nextResultText(), normalizeWebhookTimestampMs(), routineService(), appendRoutineRevision() (+28 more)

### Community 247 - "renderMetrics"
Cohesion: 0.02
Nodes (96): BlockerResolvedWakeMetricKey, counters, getBlockerResolvedWakeMetric(), resetBlockerResolvedWakeMetrics(), snapshotBlockerResolvedWakeMetrics(), TIMER_PRE_DISPATCH_EXCLUSION_INTERVAL_MS, TIMER_PRE_DISPATCH_EXCLUSION_SOURCE, AGENT_START_LOCK_REAP_DISPOSITION_METRIC (+88 more)

### Community 248 - "codex-auth-reconciliation.ts"
Cohesion: 0.31
Nodes (8): ApiKeyBinding, asRecord(), classifyApiKeyBinding(), CodexAuthReconciliationSummary, readPlainEnvValue(), reconcileCodexLocalManagedHomesOnStartup(), AgentRow, managedAgentHome()

### Community 249 - "deriveSkillExportDirCandidates"
Cohesion: 0.29
Nodes (11): appendSkillExportDirSuffix(), buildSkillExportDirMap(), deriveLocalExportNamespace(), derivePrimarySkillExportDir(), deriveSkillExportDirCandidates(), hashSkillValue(), normalizeExportPathSegment(), normalizeSkillKey() (+3 more)

### Community 250 - "accepted-interaction-outcome-sweep.ts"
Cohesion: 0.11
Nodes (23): ACCEPTED_OUTCOME_SWEEP_KINDS, AcceptedInteractionOutcomeBucketReport, AcceptedInteractionOutcomeReport, AcceptedInteractionOutcomeSample, AcceptedInteractionOutcomeSource, bucketFor(), buildAcceptedInteractionOutcomeReport(), ClassifiedRow (+15 more)

### Community 251 - "scheduler-lease.ts"
Cohesion: 0.17
Nodes (21): PLUGIN_HOLDER_FORWARDED_HEADER, recordSchedulerLeaseState(), acquireSchedulerLease(), firstRow(), HEARTBEAT_TIMER_LEASE, LeaseDb, leaseHolderUrlResolver(), readSchedulerLeaseHolderId() (+13 more)

### Community 252 - "approval-budget-assertion-required.test.ts"
Cohesion: 0.11
Nodes (15): createAgentApp(), createRouteDb(), createUserApp(), fileCard(), mockAccessService, mockApprovalService, mockDeferredActivityPublish, mockHeartbeatService (+7 more)

### Community 253 - "agent-secret-redaction.test.ts"
Cohesion: 0.08
Nodes (22): agentActor, baseAgent, boardActor, createApp(), createDbStub(), hire(), maskedByReadPath(), mockAccessService (+14 more)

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
Cohesion: 0.11
Nodes (40): asBoolean(), asString(), buildManifestFromPackageFiles(), buildPortableProjectWorkspaces(), buildYamlFile(), clonePortableRecord(), collectSelectedExportSlugs(), containsAbsolutePathFragment() (+32 more)

### Community 258 - "middleware/index.ts"
Cohesion: 0.04
Nodes (41): createApp(), mockBumpAgentImagesForCompany, createApp(), mockFolderService, mockLogActivity, ACTIVE_INVITE_EXPIRES_AT, createApp(), mockStorage (+33 more)

### Community 259 - "project-goal-telemetry-routes.test.ts"
Cohesion: 0.17
Nodes (10): createApp(), mockAccessService, mockEnvironmentService, mockGetTelemetryClient, mockGoalService, mockLogActivity, mockProjectService, mockSecretService (+2 more)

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
Cohesion: 0.11
Nodes (22): buildEnvInputMap(), buildMarkdown(), buildOrgTreeFromManifest(), buildPortableCatalogProvenance(), buildReferencedSkillMarkdown(), classifyPortableFileKind(), collectRedactedPaths(), exportBundle() (+14 more)

### Community 264 - "plugin-secrets-handler.ts"
Cohesion: 0.11
Nodes (27): versionMaterialHasValueDigest(), assertSecretRefBinding(), coerceLegacySecretRef(), countUuidValues(), createPluginSecretsHandler(), authorizeBoundSecret(), lookupBinding(), resolveBoundSecret() (+19 more)

### Community 265 - "workspace-response-withholding-guard.test.ts"
Cohesion: 0.08
Nodes (33): classifyProjectValue(), collectProjectRowLocals(), collectWorkspaceBearingLocals(), collectWorkspaceServiceReceivers(), COVERED_ROUTE_MODULES, elideMaskedCalls(), ENV_BOUNDARY_PINS, ENV_LOCAL_WITHHOLDING_HELPERS (+25 more)

### Community 266 - "workspace-reuse-refusal-class.ts"
Cohesion: 0.15
Nodes (16): compareProjectCheckoutOrigin(), normalizeRepoIdentity(), ProjectCheckoutOriginVerdict, formatGitProbeRefusal(), formatOriginMismatchRefusal(), NOT_A_CHECKOUT_MARKER, ORIGIN_MISMATCH_MARKER, PROBE_INDETERMINATE_MARKER (+8 more)

### Community 267 - "local-encrypted-provider.ts"
Cohesion: 0.17
Nodes (17): resolveDefaultSecretsKeyFilePath(), AwsSecretsManagerMaterial, asLocalEncryptedMaterial(), decodeMasterKey(), encryptValue(), enforceKeyFilePermissionsBestEffort(), inspectLocalEncryptedHealth(), loadOrCreateMasterKey() (+9 more)

### Community 268 - "http-metrics-transient-db-sqlstate.test.ts"
Cohesion: 0.05
Nodes (48): composeRouteLabel(), httpMetricsMiddleware(), InstrumentableResponse, INSTRUMENTED, isApiPath(), isEmptyListBody(), TRANSIENT_DB, TransientDbResponseTag (+40 more)

### Community 269 - "dev-runner-snapshot.test.ts"
Cohesion: 0.33
Nodes (3): readdirSync(), statSync(), tempRoots

### Community 270 - "dev-runner-worktree.ts"
Cohesion: 0.29
Nodes (10): bootstrapDevRunnerWorktreeEnv(), expandHomePrefix(), isLinkedGitWorktreeCheckout(), parseEnvFile(), repairStaleMigratedWorktreeEnvEntries(), resolveDefaultWorktreeHome(), resolveHomeAwarePath(), resolveWorktreeEnvFilePath() (+2 more)

### Community 271 - "routes/companies.ts"
Cohesion: 0.08
Nodes (29): assertInstanceAdmin(), assertCloudTenantCaller(), cleanupTerminalImportJobs(), cloudTenantRequestKey(), CompanyImportResult, companyRoutes(), assertImportTargetAccess(), parseDateQuery() (+21 more)

### Community 272 - "issue-comment-effects.ts"
Cohesion: 0.11
Nodes (33): claimEffect(), COMMENT_EFFECT_KINDS, CommentEffectIntent, CommentEffectKind, CommentEffectRow, completeEffect(), DEFAULT_CLAIM_LEASE_MS, EFFECT_EXHAUSTED_RETRY_DELAY_MS (+25 more)

### Community 273 - "invite-accept-existing-member.test.ts"
Cohesion: 0.18
Nodes (7): accessServiceMock, ACTIVE_INVITE_EXPIRES_AT, createApp(), createAppWithActor(), inviteeActor, logActivityMock, QueryHooks

### Community 274 - "issue-closed-workspace-routes.test.ts"
Cohesion: 0.15
Nodes (9): assigneeAgentActor, boardActor, createApp(), mockAccessService, mockExecutionWorkspaceService, mockHeartbeatService, mockIssueService, mockLogActivity (+1 more)

### Community 275 - "project-routes-env.test.ts"
Cohesion: 0.18
Nodes (8): createApp(), mockAccessService, mockEnvironmentService, mockGetTelemetryClient, mockLogActivity, mockProjectService, mockSecretService, mockWorkspaceOperationService

### Community 276 - "model-profile-hint.ts"
Cohesion: 0.11
Nodes (27): toIssueActiveRunRow(), isPlanningOnlyRecoveryContextSnapshot(), isStatusOnlyRecoveryContextSnapshot(), PLANNING_ONLY_RECOVERY_GUARD_CONTEXT, readRecoveryRunWriteClass(), RECOVERY_GUARD_CONTEXT_KEYS, RECOVERY_MODEL_PROFILE_HINT_KEYS, RECOVERY_MODEL_PROFILE_KEY (+19 more)

### Community 277 - "accessRoutes"
Cohesion: 0.06
Nodes (37): tooManyRequests(), accessRoutes(), assertInstanceAdmin(), getInviteCompanyBranding(), getInviteLogoAsset(), actorHasActiveUserMembership(), buildCliAuthApprovalPath(), claudeHomeDisplayLabel() (+29 more)

### Community 278 - "issue-repo-binding-guard.ts"
Cohesion: 0.14
Nodes (14): BOUND_SOURCE_LABEL, BoundRepo, codeSpan(), CompanyWorkspaceRow, evaluateIssueRepoBinding(), EvaluateIssueRepoBindingInput, formatIssueRepoBindingComment(), issueRepoBindingCommentIdempotencyKey() (+6 more)

### Community 279 - "terminal-gate-reconciler.ts"
Cohesion: 0.07
Nodes (43): ISSUE_MONITOR_DISPATCH_WATCHDOG_GATE_PREFIX, recordTerminalGateResolvedSuppression(), adjudicableGateSignals(), armedMonitorNextCheckAt(), buildTerminalGateHumanOnlyComment(), buildTerminalGateResolvedComment(), CandidateRow, defaultScheduler (+35 more)

### Community 280 - "agent-auth-jwt.ts"
Cohesion: 0.16
Nodes (17): base64UrlDecode(), base64UrlEncode(), createLocalAgentJwt(), defaultRunJwtTtlSeconds(), deriveCompanySigningKey(), jwtConfig(), JwtHeader, LocalAgentJwtClaims (+9 more)

### Community 281 - "approval-enforcement-reconciler.ts"
Cohesion: 0.06
Nodes (47): AppliedAssertion, applyApprovalEnforcement(), ApplyApprovalEnforcementResult, ApplyApprovalRefusalCode, withRefusalLogged(), APPROVAL_ENFORCEMENT_DRIFT_ORIGIN_KIND, ApprovalCandidate, ApprovalCursor (+39 more)

### Community 282 - "workspace-dir-claim.ts"
Cohesion: 0.19
Nodes (21): acquireWorkspaceDirClaim(), classifySettledClaimAfterLostRace(), classifyWorkspaceDirClaim(), describeWorkspaceDirClaimRefusal(), electClaimSuccessor(), errnoOf(), formatWorkspaceDirClaim(), linkClaimExclusively() (+13 more)

### Community 283 - "agent-run-health.ts"
Cohesion: 0.24
Nodes (7): AgentRunHealthInput, AgentRunHealthOptions, AgentRunHealthResult, AgentRunHealthSignal, evaluateAgentRunHealth(), WHY: heartbeat.list() orders by desc(createdAt) and truncates to a limit., NOW

### Community 284 - "managed-checkout-push-guard.ts"
Cohesion: 0.11
Nodes (29): defaultRunGit(), ensureExcluded(), ensureManagedCheckoutRejectsPushes(), execFile, isInside(), isTracked(), ManagedCheckoutPushGuardResult, ManagedCheckoutPushGuardState (+21 more)

### Community 285 - "agent-inbox-lite.ts"
Cohesion: 0.04
Nodes (51): ISSUE_LIST_APPLIED_LIMIT_HEADER, ISSUE_LIST_TRUNCATED_HEADER, issueListProbeLimit(), parseOffsetParam(), parseUnsupportedPaginationParams(), parseUnsupportedTimeFilterParams(), resolveIssueListTruncation(), TIME_FILTER_PARAM_PATTERN (+43 more)

### Community 286 - "normalizeAgentDefaultsForJoin"
Cohesion: 0.17
Nodes (20): buildJoinDefaultsPayloadForAccept(), canReplayOpenClawGatewayInviteAccept(), extractHeaderEntries(), generateEd25519PrivateKeyPem(), hashToken(), headerMapGetIgnoreCase(), headerMapHasKeyIgnoreCase(), isDefaultHermesDashboardRoot() (+12 more)

### Community 287 - "approval-payload-edit-routes.test.ts"
Cohesion: 0.09
Nodes (18): boardActor, createAppWithActor(), createRouteDb(), mockAccessService, mockAgentService, mockApprovalService, mockGetPullRequestGate, mockGetWorkflowRun (+10 more)

### Community 288 - "companyPortabilityService"
Cohesion: 0.09
Nodes (37): findServerAdapter(), assertKnownAdapterType(), refuseHostExecutionChange(), applySelectedFilesToSource(), bufferToPortableBinaryFile(), collectAgentSafeImportPolicyErrors(), companyPortabilityService(), applyImportedAgentPermissionGrants() (+29 more)

### Community 289 - "issue-park-expiry.ts"
Cohesion: 0.17
Nodes (11): isDeliberateParkActive(), ISSUE_PARK_EXPIRY_WAKE_STATUSES, IssueParkExpiryWakeStatus, IssueParkHandoffInput, issueParkOwesDestroyedHandoff(), IssueParkReleaseInput, readMs(), hasActiveParkedDisposition() (+3 more)

### Community 290 - "environmentRoutes"
Cohesion: 0.07
Nodes (28): environmentRoutes(), assertCanAccessInstanceEnvironments(), assertCanReadInstanceEnvironments(), assertCanReadSecretsForDraftProbe(), assertCustomImageCompanyAccess(), canReadFullInstanceEnvironment(), environmentDeleteBlockMessage(), logEnvironmentCustomImageActivity() (+20 more)

### Community 291 - "heartbeat-timer-suppression-park-bypass.test.ts"
Cohesion: 0.08
Nodes (5): PenstockAvailabilityGate, PenstockAvailabilityGateCheckInput, PenstockAvailabilityGateResult, __resetQuotaExhaustedHookStateForTesting(), mockAdapterExecute

### Community 292 - "summarySlotService"
Cohesion: 0.08
Nodes (42): BUILT_IN_AGENT_METADATA_KEY, BuiltInAgentMarker, isPlainRecord(), normalizeFeatureKeys(), readBuiltInAgentMarker(), withBuiltInAgentMarker(), rowIsBuiltInAgent(), mapDocument() (+34 more)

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

### Community 297 - "tool-oauth-legacy-backfill.ts"
Cohesion: 0.15
Nodes (21): awsSecretsManagerProvider, asRecord(), backfillLegacyToolOAuthTokens(), configPath(), hasRawOauthTokenKeys(), LegacyOAuthToken, OAuthTokenKind, RAW_OAUTH_TOKEN_KEYS (+13 more)

### Community 298 - "log-redaction.ts"
Cohesion: 0.04
Nodes (55): CURRENT_USER_REDACTION_TOKEN, CurrentUserCandidates, CurrentUserRedactionOptions, defaultHomeDirs(), defaultUserNames(), escapeRegExp(), getDefaultCurrentUserCandidates(), isPlainObject() (+47 more)

### Community 299 - "agent-profile-change-gate-mixing.test.ts"
Cohesion: 0.12
Nodes (11): createApp(), mockAccessService, mockAgentService, mockBuiltInAgentService, mockEnvironmentService, mockFindServerAdapter, mockLogActivity, mockSecretService (+3 more)

### Community 300 - "instrumentation.ts"
Cohesion: 0.16
Nodes (7): bootstrapOtel(), ExporterProtocol, importExporter(), instrumentationReady, resolveProtocol(), shutdownInstrumentation(), importFreshInstrumentation()

### Community 301 - "http-log-policy.ts"
Cohesion: 0.14
Nodes (22): buildHttpLogProps(), createHttpLogger(), hasEntries(), LoggedRequest, LoggedResponse, normalizePath(), shouldOmitRequestBodyFromLog(), shouldSilenceHttpSuccessLog() (+14 more)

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
Cohesion: 0.04
Nodes (46): applyCcrotateCapacityDecision(), CAPACITY_ESCALATION_AFTER_MS, CAPACITY_ESCALATION_HEADROOM_RATIO, CapacityEscalationPlan, CCROTATE_CAPACITY_ADVERTISED_RESUME_AT_KEY, CCROTATE_CAPACITY_DECISION_KEYS, CCROTATE_CAPACITY_FIRST_DEFERRED_AT_KEY, CCROTATE_CAPACITY_MAX_PARK_MS (+38 more)

### Community 306 - "zoned-cron.ts"
Cohesion: 0.12
Nodes (25): assertTimeZone(), isSubHourlyCronExpression(), nextCronTickInTimeZone(), buildCronMask(), CronMask, daysInMonth(), getZonedMinuteFormatter(), getZonedMinuteParts() (+17 more)

### Community 307 - "plugin-environment-driver.ts"
Cohesion: 0.23
Nodes (19): createPluginEnvironmentDriver(), resolvePluginDriver(), resolvePluginDriverForRelease(), pluginDriverProviderKey(), tryParseCurrentPluginConfig(), cancelPluginEnvironmentInteractiveSetup(), capturePluginEnvironmentTemplate(), deletePluginEnvironmentTemplate() (+11 more)

### Community 308 - "issue-wake-diagnostics-routes.test.ts"
Cohesion: 0.11
Nodes (12): ISSUE_WAKE_DIAGNOSTIC_KNOWN_REASONS, AgentRow, collectWriterFiles(), columnReasonLiteralsFromDirectInserts(), CompanyRow, createApp(), Db, isProductionSource() (+4 more)

### Community 309 - "builtInAgentService"
Cohesion: 0.09
Nodes (62): assertAdapterAllowed(), assertKnownBuiltInAgentModel(), builtInAgentService(), assertAgentMayStore(), autoProvisionBundledAgents(), bundleResourceStates(), createOrResetRoutine(), currentInstructionFiles() (+54 more)

### Community 310 - "invite-rate-limit.ts"
Cohesion: 0.21
Nodes (6): createInviteRateLimiter(), INVITE_RATE_LIMIT_MAX_REQUESTS, INVITE_RATE_LIMIT_WINDOW_MS, InviteRateLimiter, InviteRateLimitResult, createApp()

### Community 311 - "transitionCaseInTransaction"
Cohesion: 0.14
Nodes (26): assertActorCanApproveStageExit(), assertLatestReviewApprovalStillCurrent(), assertNoOpenBlockers(), assertStageEnabled(), assertStageTransitionGates(), childrenGateConfig(), computeCaseRollup(), conflictDetailsForCase() (+18 more)

### Community 312 - "pr-review-request-ageing-producer.ts"
Cohesion: 0.16
Nodes (14): DigestProducer, DigestSection, AgeingPullRequest, formatPullRequestRef(), buildPrReviewRequestAgeingSection(), LoadedReviewState, PR_REVIEW_REQUEST_AGEING_SECTION_KEY, prReviewRequestAgeingProducer (+6 more)

### Community 313 - "process-loss-classification.ts"
Cohesion: 0.39
Nodes (6): buildProcessLossCapture(), classifyProcessLoss(), ProcessLossCapture, ProcessLossClassification, ProcessLossJobLiveness, ProcessLossSignals

### Community 314 - "githubWebhookRoutes"
Cohesion: 0.06
Nodes (39): deriveGithubWebhookMaxConcurrentDeliveries(), derivePrReviewerWakeMaxConcurrency(), githubWebhookRoutes(), AGENT_AUTHOR_EMAIL_DOMAINS, agentUrlKeyFromAuthorEmail(), buildForeignCommitNoticeBody(), CommitAuthorRef, CommitSkipReason (+31 more)

### Community 315 - "isolation-reclaim-self.ts"
Cohesion: 0.21
Nodes (15): imageRepositoryOf(), mountCoversPath(), readInClusterReclaimSelfPodIdentity(), readReclaimSelfPodIdentity(), ReadReclaimSelfPodIdentityOptions, ReclaimSelfPodIdentity, ReclaimSelfPodIdentityResult, resolveSelfDataClaimName() (+7 more)

### Community 316 - "config"
Cohesion: 0.11
Nodes (17): withPublicIssueWorkspaceSettings(), publicIssueExecutionWorkspaceSettings(), WITHHELD_WORKSPACE_RUNTIME_VIEWER, describeLiveSsh, readOptionalSecret(), resolveEnvLabStatePath(), resolveSshConfig(), startEnvLabForTest() (+9 more)

### Community 317 - "services/instance-settings.ts"
Cohesion: 0.19
Nodes (18): applyExperimentalSettingsPatch(), getRuntimeInstanceId(), instanceExperimentalSettingsStorageSchema, instanceGeneralSettingsStorageSchema, InstanceSettingsServiceOptions, isTruthyRuntimeEnvValue(), normalizeExperimentalSettings(), normalizeGeneralSettings() (+10 more)

### Community 318 - "process-crash-guard-exit.test.ts"
Cohesion: 0.14
Nodes (12): MAX_WRITE_WAIT_MS, CrashResult, fixture, here, LATE_BACKPRESSURE_RUN, PREFILL_RUN, readRemainingStderr(), runFixtureWithStalledStderr() (+4 more)

### Community 319 - "security-audit-overrides.test.ts"
Cohesion: 0.29
Nodes (6): copyLockfileFixture(), execFileAsync, repoRoot, repoRootPath, rootPackageJson, serverPackageJson

### Community 320 - "pod-log-sweeper.ts"
Cohesion: 0.26
Nodes (11): createDbRunStatusLookup(), isReapablePodLogPath(), listDir(), Logger, POD_LOG_MAX_DELETES_PER_TICK, POD_LOG_RETENTION_MS, POD_LOG_SWEEP_NOT_BEFORE, podLogDirs() (+3 more)

### Community 321 - "agent-pinned-config-keys-survive-heartbeat-mock.test.ts"
Cohesion: 0.12
Nodes (15): createApp(), mockAccessService, mockAgentService, mockBuiltInAgentService, mockEnvironmentService, mockFindServerAdapter, mockHeartbeatTotally(), mockLogActivity (+7 more)

### Community 322 - "agent-shell-guard.ts"
Cohesion: 0.06
Nodes (53): AgentShellCommandDecision, classifyAgentShellCommand(), CMD_END_RE, CMD_START_RE, COMMAND_BUILTIN_LAUNCHER_RE, COMMAND_POSITION_RE, ENV_BULK_ACCESS_RE, ENV_LAUNCHER_ARGUMENT_RE (+45 more)

### Community 323 - "attachment-types.ts"
Cohesion: 0.15
Nodes (12): allowedPatterns, DEFAULT_ALLOWED_TYPES, DEFAULT_ATTACHMENT_CONTENT_TYPE, INLINE_ATTACHMENT_TYPES, isInlineAttachmentContentType(), matchesContentType(), MAX_ATTACHMENT_BYTES, parseAllowedTypes() (+4 more)

### Community 324 - "instanceSettingsService"
Cohesion: 0.06
Nodes (38): assertBoardOrgAccess(), hasBoardOrgAccess(), boardChatRoutes(), isConciergeReply(), serializeTurn(), stripActionSignals(), activationEntityTypeBody(), cloudUpstreamRoutes() (+30 more)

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
Nodes (39): assertCanManageInstanceSettings(), auditPatchedHookCommands(), instanceSettingsRoutes(), auditConfiguredHookCommandsOnBoot(), auditHookCommands(), basenameOf(), COMMAND_PREFIXES, describeHookCommandFinding() (+31 more)

### Community 331 - "fd-class-metrics.ts"
Cohesion: 0.12
Nodes (22): boundedDirLabel(), boundedSegment(), classifyFdTarget(), CollectFdClassOptions, collectFdClassSnapshot(), FD_CLASS_MAX_ENTRIES, FD_CLASS_MAX_SEGMENT_CHARS, FD_CLASS_MAX_SERIES (+14 more)

### Community 332 - "boardAuthService"
Cohesion: 0.11
Nodes (26): BOARD_API_KEY_TTL_MS, boardApiKeyExpiresAt(), boardAuthService(), approveCliAuthChallenge(), assertCurrentBoardKey(), cancelCliAuthChallenge(), createCliAuthChallenge(), createNamedBoardApiKey() (+18 more)

### Community 333 - "pluginCapabilityValidator"
Cohesion: 0.06
Nodes (19): CapabilityCheckResult, FEATURE_CAPABILITIES, LAUNCHER_PLACEMENT_CAPABILITIES, OPERATION_CAPABILITIES, pluginCapabilityValidator, UI_SLOT_CAPABILITIES, CapabilityScopedInvoker, DEFAULT_GLOBALS (+11 more)

### Community 334 - "pen3142-live-event-transcript-scope.test.ts"
Cohesion: 0.09
Nodes (9): connectSubscriber(), connectWithKey(), FakeClientSocket, FakeUpgradeSocket, keyDb(), mockDecide, mockLogActivity, mockPublishAudit (+1 more)

### Community 335 - "orphaned-run-terminal-result.ts"
Cohesion: 0.18
Nodes (12): locatePodLogArtifact(), OrphanedRunTerminalResult, readOptionalString(), readTerminalResult(), resultEventReportsSuccess(), runLogBasePath(), TERMINAL_RESULT_READ_DEADLINE_MS, adapterServerViewBase() (+4 more)

### Community 336 - "environment-custom-image-terminal-ws.ts"
Cohesion: 0.07
Nodes (35): AuthenticatedTerminalContext, clientSafeErrorMessage(), closeClient(), closeUpgradeSocket(), createSsh2EnvironmentCustomImageSshConnector(), CUSTOM_IMAGE_TERMINAL_UTF8_ENV, decodeClientMessage(), EnvironmentCustomImageSshConnector (+27 more)

### Community 337 - "setup-supertest.ts"
Cohesion: 0.20
Nodes (8): INSTANCE_ROOT_ARTIFACT_STORE_ENV_VARS, require, SupertestServer, SupertestTest, SupertestTestConstructor, SupertestTestInstance, viWithPatchFlag, WaitForOptions

### Community 338 - "issue-monitor-scheduler.test.ts"
Cohesion: 0.12
Nodes (11): ISSUE_MONITOR_DISPATCH_LAPSE_MS, ISSUE_MONITOR_DISPATCH_WATCHDOG_MAX_WAIT_MS, ISSUE_MONITOR_LIVE_CONSUMER_MAX_AGE_MS, ISSUE_MONITOR_TRIGGERED_STALL_GRACE_MS, cleanupRows(), createHeartbeatWithClaimRace(), heartbeatSideEffectFingerprint(), notPreDispatchExclusion (+3 more)

### Community 339 - "strand-comment-provider-capacity.test.ts"
Cohesion: 0.10
Nodes (19): createPassTimer(), record(), summary(), time(), PassTimer, PassTimingSummary, percentile(), PhaseStat (+11 more)

### Community 340 - "queued-run-age-metrics.ts"
Cohesion: 0.04
Nodes (55): deferWroteQueuedAtSql(), HeartbeatWakeClass, QUEUE_ENTERED_AT_CONTEXT_KEY, queueEnteredAtSql(), MAX_TURN_CONTINUATION_MAX_DELAY_MS, DEFERRED_ISSUE_EXECUTION_WAKE_AGE_METRICS_REFRESH_SUCCESS_METRIC, DEFERRED_ISSUE_EXECUTION_WAKE_OLDEST_AGE_METRIC, normalizeQueuedRunClaimRefusalArm() (+47 more)

### Community 341 - "agent-secret-bindings.ts"
Cohesion: 0.44
Nodes (8): assertNoAgentSecretBindingMutation(), AgentSecretBindingSyncService, asRecord(), collectSecretRefs(), collectUserSecretRefs(), diffAgentAdapterSecretBindings(), secretBindingSignaturesByPath(), syncAgentAdapterEnvBindings()

### Community 342 - "readPortableCatalogProvenance"
Cohesion: 0.60
Nodes (5): asCatalogString(), isCatalogRecord(), PORTABLE_CATALOG_PROVENANCE_STRING_KEYS, readCatalogStringList(), readPortableCatalogProvenance()

### Community 343 - "gbrain-client-factory.test.ts"
Cohesion: 0.15
Nodes (8): authbotCredentialValue(), BearerSource, NullBearer, OAuthMintBearer, resolveBearerSource(), StaticBearer, clientWithFetch(), FAKE_CLIENTS_JSON

### Community 344 - "workspace-runtime-response-withholding.test.ts"
Cohesion: 0.14
Nodes (15): arrangeProjectRuntimeCommand(), createApp(), executionWorkspaceFixture(), mockAccessService, mockAssertCanManageProjectWorkspaceRuntimeServices, mockExecutionWorkspaceService, mockHeartbeatService, mockInstanceGeneralSettings (+7 more)

### Community 345 - "pen3142-run-transcript-scope.test.ts"
Cohesion: 0.09
Nodes (17): boardActor, createApp(), createAppWithDb(), createWorkspaceApp(), mockAgentService, mockDecide, mockExecutionWorkspaceService, mockHeartbeatService (+9 more)

### Community 346 - "workspace-dir-claims.ts"
Cohesion: 0.21
Nodes (17): claimBodySchema, DEFAULT_CLAIM_ROOTS, isInsideRootInclusive(), isStrictlyInsideRoot(), realRoots(), refuseUnresolvablePath(), releaseBodySchema, resolveWorkspaceClaimRoots() (+9 more)

### Community 347 - "successful-run-handoff-state.ts"
Cohesion: 0.18
Nodes (12): listSuccessfulRunHandoffStates(), successfulRunHandoffStateFromActivity(), hydrateSuccessfulRunHandoffLiveness(), resolveSuccessfulRunHandoffForLaterContinuation(), resolveSuccessfulRunHandoffForTerminalIssues(), SUCCESSFUL_RUN_HANDOFF_LIVE_RUN_STATUSES, SUCCESSFUL_RUN_HANDOFF_LIVE_WAKE_STATUSES, SUCCESSFUL_RUN_HANDOFF_TERMINAL_ISSUE_STATUSES (+4 more)

### Community 348 - "change-consent-gate.ts"
Cohesion: 0.18
Nodes (13): AGENT_PROFILE_CHANGE_CONSENT_FIELDS, changeConsentGateService(), ConsumedRequestConfirmationResult, expandTargetKeysForLegacyCompatibility(), legacyTargetKeysFor(), markRequestConfirmationResultConsumed(), payloadHasDisplayedDiff(), readNonEmptyString() (+5 more)

### Community 349 - "budgetService"
Cohesion: 0.04
Nodes (72): assertByProjectWindowWithinCap(), BY_PROJECT_MAX_WINDOW_DAYS, costRoutes(), parseCostAgentId(), parseCostDateRange(), parseCostLimit(), budgetApprovalIdempotencyKey(), BudgetBurnEstimate (+64 more)

### Community 350 - "node:http"
Cohesion: 0.12
Nodes (11): createApp(), mockAccessService, mockActivityService, mockHeartbeatService, mockIssueService, baseGoal, createApp(), loadRouteModules() (+3 more)

### Community 352 - "docker-entrypoint.test.ts"
Cohesion: 0.47
Nodes (5): ENTRYPOINT, execFileAsync, installStubs(), runEntrypoint(), writeStub()

### Community 353 - "heartbeat-issue-liveness-escalation.test.ts"
Cohesion: 0.11
Nodes (14): BACKSTOP_CANDIDATES_SKIPPED_METRIC, BACKSTOP_SWEEP_COMPLETED_METRIC, ABANDONED_LIVENESS_RECOVERY_MARKER, DEFAULT_LIVENESS_ABANDONED_RECOVERY_MS, DEFAULT_LIVENESS_REESCALATION_COOLDOWN_MS, DEFAULT_LIVENESS_UNCHANGED_TARGET_SUPPRESSION_MS, STALE_LIVENESS_ESCALATION_AUTO_RESOLVE_MARKER, enableAutoRecovery() (+6 more)

### Community 354 - "pipeline-case-outputs.ts"
Cohesion: 0.20
Nodes (18): contentPath(), contextFetchHint(), DELIVERABLE_TITLE_PATTERNS, deliverableDocumentRank(), downloadPath(), formatPipelineCaseOutputContextMarkdown(), normalizePreviewText(), outputSortGroup() (+10 more)

### Community 355 - "deferred-wake-reopen.ts"
Cohesion: 0.15
Nodes (15): classifyDeferredWakeReopen(), DeferredWakeReopenEligibility, DeferredWakeReopenVerdict, isTerminalIssueStatus(), LOCKLESS_DEFERRED_WAKE_DEPENDENCY_BLOCKED_ERROR, LOCKLESS_DEFERRED_WAKE_PROMOTED_ERROR, locklessDeferredWakeTerminalError(), readNonEmptyString() (+7 more)

### Community 356 - "accessService"
Cohesion: 0.07
Nodes (36): bearerToken(), callerHeaders(), decodeAuditCursor(), detailString(), encodeAuditCursor(), gatewayToken(), handleMcpGatewayProtocol(), mcpGatewayProtocolRoutes() (+28 more)

### Community 357 - "pipelines-service.test.ts"
Cohesion: 0.13
Nodes (14): loadPipelineDescendantActiveWorkCounts(), PIPELINE_CASE_EVENTS_MAX_LIMIT, PIPELINE_CONTEXT_PACK_EVENT_LIMIT, PipelineActor, app(), plantedStageConfig(), seedCarrier(), seedCompany() (+6 more)

### Community 358 - "PluginWorkerManager"
Cohesion: 0.17
Nodes (9): PluginRouteWebhookDeps, EnvironmentRuntimeService, getDriver(), requireDriver(), requireDriverKey(), PluginWorkerManager, runContract(), RuntimeContractCase (+1 more)

### Community 359 - "approval-create-issue-link-authorization.test.ts"
Cohesion: 0.11
Nodes (10): createApp(), createRouteDb(), mockAccessService, mockApprovalService, mockHeartbeatService, mockIssueApprovalService, mockIssueService, mockLogActivity (+2 more)

### Community 360 - "pull-request-work-products.ts"
Cohesion: 0.07
Nodes (28): buildPullRequestWorkProductFields(), OPEN_PULL_REQUEST_WORK_PRODUCT_STATUSES, PULL_REQUEST_WORK_PRODUCT_METADATA_REPAIRED_BY_RECONCILER, PULL_REQUEST_WORK_PRODUCT_METADATA_SOURCE, PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST, PULL_REQUEST_WORK_PRODUCT_SOURCE_TRUST_ACTOR_ID, pullRequestExternalId(), pullRequestHasMerged() (+20 more)

### Community 361 - "agent-pause-and-join-approval-routes.test.ts"
Cohesion: 0.14
Nodes (11): agents, app(), board, logActivity, noDb, patch(), self, createWebhookApp() (+3 more)

### Community 362 - "kkroo-bundled-plugins.ts"
Cohesion: 0.19
Nodes (17): autoConfigureAlertmanagerFromEnv(), autoConfigureLinearFromEnv(), BootstrapContext, compareVersions(), enableBundledPlugin(), FetchInternal, forceReinstallLocalPlugin(), installKkrooLocalPlugins() (+9 more)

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

### Community 367 - "heartbeat-provider-capacity-horizon.test.ts"
Cohesion: 0.04
Nodes (43): allocationFaultStatusGate(), didRunSnapshotHitGatewayAllocationFault(), isImmediatePredecessorRepeatGatewayAllocationFault(), readExternalLifecycleProviderCapacityRefusal(), isGatewayAllocationFault(), isHintlessTransientUpstreamFault(), isOpenCodeK8sProviderCapacityFailure(), isRateLimitExhausted() (+35 more)

### Community 368 - "recovery-horizon-pending-wake-deferral.test.ts"
Cohesion: 0.14
Nodes (5): PENDING_RECOVERY_WAKE_CEILING_TIMEOUT_MULTIPLIER, Db, truncateCompanyScopedTestState(), TruncateCompanyScopedTestStateOptions, escalate()

### Community 369 - "approval-agent-config-authz-routes.test.ts"
Cohesion: 0.12
Nodes (17): boardActor, createAppWithActor(), createRouteDb(), decideAsConfiguringPeer(), decideBy(), decideWithAgentConfigRead(), expectCommandsWithheld(), mockAccessService (+9 more)

### Community 370 - "done-gate.ts"
Cohesion: 0.60
Nodes (3): DoneGateInput, hasPrLinkEvidence(), shouldBlockNarratedDone()

### Community 371 - "heartbeat-stale-queue-invalidation.test.ts"
Cohesion: 0.21
Nodes (9): mockAdapterExecute, resumeContinuationRetry(), seedCompanyAndAgent(), seedContinuationSummary(), SeedOptions, seedParkedContinuationRetry(), seedQueuedRun(), SeedResult (+1 more)

### Community 372 - "logger.ts"
Cohesion: 0.11
Nodes (21): resolveDefaultLogsDir(), fetchLinearWithRetry(), LINEAR_RETRY_DELAYS_MS, registerLinearWebhook(), registerWebhookWithToken(), startLinearTunnel(), stopLinearTunnel(), warnLinearRefusal() (+13 more)

### Community 373 - "authorization-service.test.ts"
Cohesion: 0.27
Nodes (8): buildFixture(), createAgent(), createCompany(), createIssue(), createProject(), grantAgentPermission(), IssueAction, Relation

### Community 374 - "routine-fire-gap-metrics.test.ts"
Cohesion: 0.10
Nodes (20): PROCESS_MAPPING_COUNT_METRIC, ROUTINE_DISPATCH_METRIC, ROUTINE_FIRE_GAP_METRICS_REFRESH_SUCCESS_METRIC, ROUTINE_FIRE_INTERVAL_METRIC, ROUTINE_LAST_DONE_FIRE_AGE_METRIC, ROUTINE_LAST_FIRE_START_AGE_METRIC, setRoutineFireGapMetrics(), setRoutineFireGapMetricsRefreshSuccess() (+12 more)

### Community 375 - "routine-scheduler-heartbeat.ts"
Cohesion: 0.19
Nodes (15): AGENT_HEALTH_RECEIPT_KEY_LIKE_PATTERN, buildSchedulerFailureHeartbeatKey(), parseAgentHealthReceiptWindowKey(), describeSearchedWindow(), dispositionClause(), issueUiLink(), isWithinWindow(), postRoutineDispatchFailureHeartbeat() (+7 more)

### Community 376 - "workspace-reuse-refusal-metrics.test.ts"
Cohesion: 0.18
Nodes (10): setWorkspaceReuseRefusalMetricsRefreshSuccess(), setWorkspaceReuseRefusalWindowMetrics(), WORKSPACE_REUSE_REFUSAL_METRICS_REFRESH_SUCCESS_METRIC, WORKSPACE_REUSE_REFUSAL_WINDOW_METRIC, classifyWorkspaceReuseRefusal(), errorBodyCarriesRefusalMarker(), refreshWorkspaceReuseRefusalMetrics(), resolveProjectWorkspaces() (+2 more)

### Community 377 - "agent-budget-mirror-write.test.ts"
Cohesion: 0.14
Nodes (13): agentActor, agentRow, baseAgent, boardActor, createApp(), createDbStub(), mockAccessService, mockAgentService (+5 more)

### Community 378 - "graceful-shutdown-exit.test.ts"
Cohesion: 0.40
Nodes (4): fixture, here, serverRoot, tsx

### Community 379 - "invite-create-route.test.ts"
Cohesion: 0.60
Nodes (4): createApp(), createDbStub(), logActivityMock, registerModuleMocks()

### Community 380 - "heartbeat-hard-stale-subprocess-liveness.test.ts"
Cohesion: 0.14
Nodes (10): numberFromEnv(), parseCpuQuantityToMillicores(), mockDeleteAgentJobExact, mockDeleteAgentJobsForRun, mockHasActiveJobForAgent, mockListAgentJobRunStatuses, mockListLiveAgentJobRunIds, mockListManagedAgentJobs (+2 more)

### Community 381 - "issue-comment-unkeyed-outbox-routes.test.ts"
Cohesion: 0.11
Nodes (14): BOARD_ACTOR, CommentEffectProcessor, createApp(), ledger, LedgerRow, mockCommentEffects, mockGetActiveCompanyMembership, mockHeartbeatService (+6 more)

### Community 382 - "mcp-seed-scrub-coverage.test.ts"
Cohesion: 0.14
Nodes (10): Coverage, EntryShape, jobManifestPath, repoRoot, resolveEntryShapes(), SCRUBBING_GATEWAY_HOSTS, SEED_COVERAGE, SeedEntry (+2 more)

### Community 383 - "stacked-pr-auto-retarget.test.ts"
Cohesion: 0.17
Nodes (10): buildApp(), linkPullRequest(), mockListOpenPrsByBase, mockResolveBranchState, mockResolveMergedBase, mockResolveMergeShape, post(), seedCompany() (+2 more)

### Community 384 - "issueRecoveryActionService"
Cohesion: 0.20
Nodes (12): issueRecoveryActionService(), dischargeActionsWithRestoredExecution(), escalateExpiredWakeHorizons(), getActiveForIssue(), getById(), listActiveForIssues(), resolveActiveForIssue(), retireWakeAction() (+4 more)

### Community 385 - "agent-hire-source-issue-authorization.test.ts"
Cohesion: 0.15
Nodes (10): createApp(), createDb(), mockAccessService, mockAgentService, mockApprovalService, mockIssueApprovalService, mockIssueService, mockLogActivity (+2 more)

### Community 386 - "readNonEmptyString"
Cohesion: 0.26
Nodes (13): asRecord(), buildCapacityUrl(), buildMessagesUrl(), isPenstockCapacityBody(), parseCapacityResetIso(), parseCapacityRetry(), readCapacityReason(), readCapacityState() (+5 more)

### Community 387 - "plugin-status-metrics.ts"
Cohesion: 0.27
Nodes (10): PLUGIN_ERROR_METRIC, PLUGIN_STATUS_COLLECTOR_LAST_SUCCESS_METRIC, PluginErrorStatusEntry, setPluginErrorStatus(), setPluginStatusCollectorLastSuccessSeconds(), pluginErrorEntriesFromRows(), PluginStatusCollectorOptions, PluginStatusRow (+2 more)

### Community 388 - "company-search-rate-limit.ts"
Cohesion: 0.21
Nodes (8): COMPANY_SEARCH_RATE_LIMIT_MAX_REQUESTS, COMPANY_SEARCH_RATE_LIMIT_WINDOW_MS, CompanySearchRateLimitActor, CompanySearchRateLimiter, CompanySearchRateLimitResult, createCompanySearchRateLimiter(), createApp(), unusedSearch()

### Community 389 - "agent-live-run-routes.test.ts"
Cohesion: 0.12
Nodes (9): createApp(), mockAccessDecide, mockAgentService, mockHeartbeatService, mockInstanceSettingsService, mockIssueService, mockLogActivity, mockWorkspaceOperationService (+1 more)

### Community 390 - "readPenstockCapacity"
Cohesion: 0.26
Nodes (11): capacityEndpointUnavailable(), defaultCapacityRetry(), denyObservation(), inconclusiveCapacityReadback(), isAuthoritativeCapacityReason(), isProbeAuthFault(), logProbeAuthFault(), PenstockAvailabilityGateLogger (+3 more)

### Community 391 - "chain-pass-timing.ts"
Cohesion: 0.17
Nodes (9): createRecoveryChainTimer(), RECOVERY_CHAIN_PASS_TIMING_MESSAGE, RECOVERY_CHAIN_TIMING_MESSAGE, RecoveryChainPassOutcome, RecoveryChainPassRecord, RecoveryChainTimer, RecoveryChainTimerOptions, harness() (+1 more)

### Community 392 - "HEARTBEAT.md -- CEO Heartbeat Checklist"
Cohesion: 0.17
Nodes (11): 1. Identity and Context, 2. Local Planning Check, 3. Approval Follow-Up, 4. Get Assignments, 5. Checkout and Work, 6. Delegation, 7. Fact Extraction, 8. Exit (+3 more)

### Community 393 - "issue-approval-link-authorization.ts"
Cohesion: 0.05
Nodes (45): assertHireSourceIssueLinksAllowed(), assertIssueLinksAllowed(), AccessDecider, evaluateAgentIssueApprovalLinkAuthorization(), evaluateTaskWatchdogSubtreeScope(), isCreatorOrManagerChainDecision(), isCurrentIssueExecutionRun(), IssueApprovalLinkAuthorizationIssue (+37 more)

### Community 394 - "heartbeat-workspace-finalize-branch.test.ts"
Cohesion: 0.14
Nodes (8): adapterExecute, createGitRepo(), Db, drainInFlightExecutions(), execFileAsync, Heartbeat, runGit(), seedRunTarget()

### Community 395 - "createToolGatewayService"
Cohesion: 0.05
Nodes (105): asRecord(), createToolGatewayService(), allowPrivateRemoteEndpoints(), allTools(), approvalRequiredInstructions(), assertAgentInCompany(), assertGatewayContext(), assertGatewayTokenAction() (+97 more)

### Community 396 - "services/runtime-prompt.ts"
Cohesion: 0.21
Nodes (9): MAX_RUNTIME_PROMPT_BYTES, RUNTIME_PROMPT_TTL_MS, RuntimePromptIdentity, runtimePromptPath(), RuntimePromptStagingError, stageRuntimePrompt(), sweepExpiredRuntimePrompts(), Database (+1 more)

### Community 399 - "docker-onboard-smoke-contract.test.ts"
Cohesion: 0.50
Nodes (3): repoRoot, smokeScript, smokeWorkflow

### Community 401 - "approval-payload-title-guard.test.ts"
Cohesion: 0.29
Nodes (10): findPayloadProperty(), isApprovalsInsertValuesCall(), listSourceFiles(), objectHasTitleKey(), payloadObjectLiteralsOf(), propertyNameIs(), scanFile(), visit() (+2 more)

### Community 402 - "openclaw-invite-prompt-route.test.ts"
Cohesion: 0.25
Nodes (8): createApp(), createDbStub(), createSelectChain(), mockAccessService, mockAgentService, mockBoardAuthService, mockLogActivity, mockStorage

### Community 403 - "live-event-transcript-gate.ts"
Cohesion: 0.20
Nodes (13): createLiveEventTranscriptGate(), decisionReason(), defaultTranscriptStreamAuditor(), GateOutcome, LIVE_EVENT_TRANSCRIPT_AUDIT_ACTION, LiveEventSubscriberContext, LiveEventTranscriptAuditEntry, MembershipReader (+5 more)

### Community 404 - "documents.ts"
Cohesion: 0.14
Nodes (16): cancelTestRun(), completeTestRunForIssue(), deleteTestRun(), getTestRunDetail(), hydrateTestRuns(), markTestRunRunning(), testRunCostByIssueIds(), emptyTestRunCost() (+8 more)

### Community 405 - "environment-runtime.ts"
Cohesion: 0.07
Nodes (44): stripSandboxProviderEnvelope(), buildEnvironmentSecretMetadataForLeaseFingerprint(), buildReusableSandboxLeaseFingerprint(), buildReusableSandboxLeaseScope(), createK8sEnvironmentDriver(), createLocalEnvironmentDriver(), createSandboxEnvironmentDriver(), cleanupObsoleteReusableSandboxLeases() (+36 more)

### Community 406 - "Ally — Consolidated PR Review"
Cohesion: 0.18
Nodes (10): Ally — Consolidated PR Review, Critical Issues (0), Important Issues (0), On the one open gate, Prior Findings Dispositioned (2), Re-verified at this head (fresh, not carried forward), Recommended Action, Strengths (+2 more)

### Community 408 - "approval-insert.ts"
Cohesion: 0.09
Nodes (14): APPROVAL_SUBJECT_KEYS, ApprovalInsertValues, hasApprovalSubject(), insertApprovalRecord(), insertNew(), createDb(), createSelectChain(), then() (+6 more)

### Community 409 - "issue-runtime-service-command-masking.test.ts"
Cohesion: 0.22
Nodes (8): createApp(), makeQueryChain(), makeRuntimeService(), makeWorkspace(), mockAccessService, mockAgentService, mockExecutionWorkspaceService, mockIssueService

### Community 410 - "summary-slot-routes.test.ts"
Cohesion: 0.17
Nodes (9): agentActor, boardActor, createApp(), mockAccessService, mockHeartbeatWakeup, mockInstanceSettingsService, mockLogActivity, mockSummarySlotService (+1 more)

### Community 411 - "isolation-reclaim-job-port.ts"
Cohesion: 0.22
Nodes (8): createInClusterIsolationReclaimJobPort(), createIsolationReclaimJobPort(), IsolationReclaimJobPortClients, RECLAIM_JOB_NAME_LABEL, RECLAIM_PORT_LOG_TIMEOUT_MS, RECLAIM_PORT_REQUEST_TIMEOUT_MS, Recorded, STATUS_SHAPES

### Community 412 - "file"
Cohesion: 0.21
Nodes (12): Agent, api(), backfillAgentBundles(), backfillOne(), BackfillResult, main(), readWakePreflight(), sleep() (+4 more)

### Community 413 - "issue-monitor-convergence-guard.test.ts"
Cohesion: 0.22
Nodes (13): computeIssueMonitorGateFingerprint(), evaluateIssueMonitorConvergence(), normalizeGateToken(), normalizeIssueMonitorConvergenceThreshold(), normalizeIssueMonitorGateSignals(), arm(), checkAt(), fire() (+5 more)

### Community 421 - "human-gated-gate-revalidation-wiring.test.ts"
Cohesion: 0.11
Nodes (8): blocked(), humanGatedAgeingProducer, collect(), NOW, CARRIERS, NO_CURRENT_USER_REDACTION, Shape, VENDOR_SHAPES

### Community 425 - "executeProcess"
Cohesion: 0.16
Nodes (13): assertServerGitDoesNotPublish(), createProcessOutputCapture(), executeProcess(), getGitWorktreeBranchAncestryVerdict(), isProcessGroupAlive(), recordWorkspaceCommandOperation(), resolveServerGitInvocation(), resolveShell() (+5 more)

### Community 426 - "blocked-inbox-count-list-parity.test.ts"
Cohesion: 0.31
Nodes (6): createCompany(), EXTERNAL_WAIT_DECLARATION, insertIssue(), parkDeclaredEarly(), seedExternallyParkedRowWithCoveredBlocker(), seedParkedRows()

### Community 427 - "handleRunLivenessContinuation"
Cohesion: 0.27
Nodes (8): addContinuationExhaustedCommentOnce(), handleRunLivenessContinuation(), buildRunLivenessContinuationIdempotencyKey(), decideRunLivenessContinuation(), DEFAULT_MAX_LIVENESS_CONTINUATION_ATTEMPTS, findExistingRunLivenessContinuationWake(), readContinuationAttempt(), RUN_LIVENESS_CONTINUATION_REASON

### Community 428 - "issue-create-deduplication-routes.test.ts"
Cohesion: 0.10
Nodes (20): classifyIssueDuplicateCandidateLookupOutcome(), findCreateIssueDuplicateCandidates(), getReservablePostgresClient(), ISSUE_CREATE_DUPLICATE_CANDIDATE_LATENCY_BUDGET_MS, ISSUE_CREATE_DUPLICATE_CANDIDATE_ROW_CAP, ISSUE_CREATE_DUPLICATE_CANDIDATE_SCAN_CAP, raceCreateIssueDuplicateCandidateLookup(), scheduleDuplicateCandidateShownActivity() (+12 more)

### Community 431 - "ac-policy-sweep.ts"
Cohesion: 0.24
Nodes (11): AcPolicyCandidateClassification, AcPolicyIssueRef, AcPolicyStaleCandidate, classifyAcPolicyStaleCandidate(), formatAcPolicyStaleDashboardSections(), formatHumanClock(), formatIssueRef(), partitionAcPolicyStaleCandidates() (+3 more)

### Community 433 - "issue-comment-effect-outbox-routes.test.ts"
Cohesion: 0.11
Nodes (14): BOARD_ACTOR, CommentEffectProcessor, createApp(), ledger, LedgerRow, mockCommentEffects, mockGetActiveCompanyMembership, mockHeartbeatService (+6 more)

### Community 437 - "app.ts"
Cohesion: 0.03
Nodes (79): hermesGatewayAgentConfigurationDoc, acceptsGzip(), createApp(), createPrecompressedStaticMiddleware(), isDatabaseConnectionUnavailableError(), pluginStateFingerprint(), pluginStateSnapshot(), PRECOMPRESSED_STATIC_EXTENSIONS (+71 more)

### Community 438 - "issue-tree-hold-metrics.ts"
Cohesion: 0.21
Nodes (12): ActivePauseHoldRow, activePauseHoldsGauge(), AGE_BUCKETS, AgeBucket, countActivePauseHolds(), ISSUE_TREE_ACTIVE_PAUSE_HOLDS_METRIC, IssueTreeHoldCollectorOptions, setActivePauseHolds() (+4 more)

### Community 442 - "github-fetch.ts"
Cohesion: 0.07
Nodes (46): fetchBinary(), fetchJson(), fetchOptionalText(), fetchText(), fetchJson(), ghGraphQlQuery(), abortFailure(), classifyGithubApiRoute() (+38 more)

### Community 446 - "issue-comment-mention-fallback-routes.test.ts"
Cohesion: 0.11
Nodes (14): BOARD_ACTOR, CommentEffectProcessor, createApp(), ledger, LedgerRow, mockCommentEffects, mockGetActiveCompanyMembership, mockHeartbeatService (+6 more)

### Community 447 - "heartbeat-reviewer-evidence-live-head.test.ts"
Cohesion: 0.21
Nodes (9): _resetInstallationTokenCache(), FakeReview, graphQlReviewsEnvelope(), h, isReviewsQuery(), jsonResponse(), PRIVATE_KEY_PEM, { privateKey } (+1 more)

### Community 450 - "scrape-metrics-collector.test.ts"
Cohesion: 0.15
Nodes (9): DB, refreshAcceptedInteractionOutcomeMetrics, refreshApprovalQueueMetrics, refreshDeferredIssueExecutionWakeAgeMetrics, refreshExternalRuntimeReservationMetrics, refreshExternalRuntimeReservationStrandMetrics, refreshOverdueScheduledRetryAgeMetrics, refreshQueuedRunAgeMetrics (+1 more)

### Community 460 - "unprocessable"
Cohesion: 0.04
Nodes (101): HttpError, notFound(), unprocessable(), assertBuiltInAgentsEnabled(), validatePolicyBody(), assertActiveUserMembership(), enforceScopedApiCheckout(), validatePluginSecretRefsForCompany() (+93 more)

### Community 461 - "plugin-isolated-store-migration.test.ts"
Cohesion: 0.11
Nodes (11): WorkerStartupError, createTestWorkerHandle(), FakeChild, { forkMock }, installForkMock(), spawned, wrappedInitializeFailure(), npmMock (+3 more)

### Community 462 - "issue-stale-execution-lock-routes.test.ts"
Cohesion: 0.20
Nodes (5): createApp(), pendingReviewExecutionState(), seedCompanyAgentAndRuns(), seedPendingReviewIssueOwnedByRun(), seedPendingReviewStageIssue()

### Community 463 - "plugin-manifest-validator.ts"
Cohesion: 0.22
Nodes (5): ManifestParseFailure, ManifestParseResult, ManifestParseSuccess, pluginManifestValidator, SUPPORTED_VERSIONS

### Community 464 - "private-hostname-guard.ts"
Cohesion: 0.30
Nodes (10): blockedHostnameMessage(), extractHostname(), isAllowedPrivateHost(), isLoopbackHostname(), normalizeAllowedHostnames(), privateHostnameGuard(), requestHost(), resolvePrivateHostnameAllowSet() (+2 more)

### Community 465 - "event-loop-stall-log.ts"
Cohesion: 0.22
Nodes (8): EventLoopDelayHistogram, EventLoopStallLogOptions, resolveStallThresholdMs(), setEventLoopStallListener(), startEventLoopStallLogging(), blockEventLoop(), sleep(), stallTheLoop()

### Community 466 - "orphan-reap-adapter-invoke-probe-batching.test.ts"
Cohesion: 0.05
Nodes (18): findWakeIdempotencyReceipt(), attemptWakeEffect(), insertWake(), WAKE_IDEMPOTENCY_RECEIPT_STATUSES, ATTRIBUTED_SUB_STAGES, listManagedAgentJobsMock, probeAgentPodActivityMock, readAgentJobRunStatusByNameMock (+10 more)

### Community 468 - "issueApprovalService"
Cohesion: 0.08
Nodes (21): ACTIVITY_SOURCES, ApprovalResolutionActor, ApprovalResolutionDecision, REQUESTER_WAKE_REASONS, resolveApprovalWithSideEffects(), queueRequesterWake(), ResolveApprovalWithSideEffectsInput, issueApprovalService() (+13 more)

### Community 469 - "services/issue-tree-control.ts"
Cohesion: 0.07
Nodes (47): ACTIVE_RUN_STATUSES, ActiveCancelSnapshot, ActiveIssueTreePauseHoldGate, activePauseHoldPredicate(), ActiveRunRow, ActorInput, actorMatchesComment(), buildAffectedAgents() (+39 more)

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

### Community 475 - "chain"
Cohesion: 0.18
Nodes (3): createFakeDb(), chain, VALID_HEADERS

### Community 476 - "ceo/AGENTS.md"
Cohesion: 0.29
Nodes (6): Delegation (critical), Keeping work moving, Memory and Planning, References, Safety Considerations, What you DO personally

### Community 477 - "stranded-sweep-budget.ts"
Cohesion: 0.33
Nodes (6): compareStrandedSweepKey(), rotateStrandedCandidates(), runBudgetedStrandedLoop(), STRANDED_SWEEP_BUDGET_MS, StrandedSweepKey, ordered

### Community 478 - "penstock-availability-gate.test.ts"
Cohesion: 0.33
Nodes (4): createPenstockAvailabilityGate(), gateWith(), gateWith(), log

### Community 479 - "Ally — Consolidated PR Review"
Cohesion: 0.29
Nodes (6): Ally — Consolidated PR Review, Critical Issues (0), Important Issues (0), Recommended Action, Strengths, Suggestions (2)

### Community 480 - "companySkillService"
Cohesion: 0.05
Nodes (121): assertImportedSkillKeyAllowed(), asString(), auditInstalledSkillBytes(), buildSkillRuntimeName(), bundledFolderLabel(), categoryLookupKey(), companySkillService(), actorStarClause() (+113 more)

### Community 481 - "company-branding-route.test.ts"
Cohesion: 0.18
Nodes (9): createApp(), mockAccessService, mockAgentService, mockBudgetService, mockCompanyArtifactsService, mockCompanyPortabilityService, mockCompanyService, mockFeedbackService (+1 more)

### Community 482 - "pod-failure-label-corpus.test.ts"
Cohesion: 0.29
Nodes (4): executePath, FIXTURE_PATTERNS, repoRoot, testsDir

### Community 483 - "issue-telemetry-routes.test.ts"
Cohesion: 0.17
Nodes (9): createApp(), mockAgentService, mockDb, mockDbSelect, mockDbSelectFrom, mockDbSelectWhere, mockGetTelemetryClient, mockIssueService (+1 more)

### Community 484 - "pod-log-sweeper.test.ts"
Cohesion: 0.18
Nodes (4): link(), notBefore, now, silent

### Community 485 - "evidence-truth.ts"
Cohesion: 0.11
Nodes (20): allyVerdictReviewerLane(), buildGithubTruthProbe(), GithubTruthDeps, LinkedPrRefs, MAX_LINKED_PRS, MAX_SERIAL_CALLS, PER_CALL_TIMEOUT_MS, PerPr (+12 more)

### Community 486 - "plugin-worker-invocation-scope.cjs"
Cohesion: 0.40
Nodes (5): pendingNested, readline, rl, send(), sendNestedHostRequest()

### Community 487 - "billing-classification.ts"
Cohesion: 0.35
Nodes (9): CASH_ZEROING_BILLING_TYPE, DIRECT_METERED_BILLING_TYPES, isBrokeredLane(), isPenstockBaseUrl(), LaneBillingInput, normalizeLedgerBillingType(), PROVIDER_BASE_URL_ENV, readEnvString() (+1 more)

### Community 488 - "pipeline-stage-workspace-runtime-authz.test.ts"
Cohesion: 0.14
Nodes (11): AGENT_ACTOR, BOARD_ACTOR, createPipelineApp(), MASKED_ECHO, mockAccessService, mockDb, mockLogActivity, mockPipelineService (+3 more)

### Community 489 - "createAwsSecretsManagerProvider"
Cohesion: 0.29
Nodes (10): canLoadAwsSecretsManagerConfig(), configuredAwsSecretsManagerDescriptor(), createAwsSecretsManagerProvider(), healthCheck(), resolveConfig(), resolveGateway(), validateConfig(), describeDetectedAwsCredentialSources() (+2 more)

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

### Community 499 - "default-agent-instructions.ts"
Cohesion: 0.33
Nodes (7): composeAgentsMdWithPreflight(), DEFAULT_AGENT_BUNDLE_FILES, DefaultAgentBundleRole, loadDefaultAgentInstructionsBundle(), loadWakePreflightContent(), resolveDefaultAgentBundleUrl(), WAKE_PREFLIGHT_URL

### Community 503 - "unclaimable-queued-run-reap-postgres.test.ts"
Cohesion: 0.24
Nodes (6): counters, DepBlockedMetricKey, getDepBlockedMetric(), resetDepBlockedMetrics(), snapshotDepBlockedMetrics(), UNCLAIMABLE_QUEUED_RUN_REAP_MIN_AGE_MS

### Community 504 - "heartbeat-queued-backlog-convergence.test.ts"
Cohesion: 0.20
Nodes (3): STARVATION_ABSOLUTE_ESCALATION_MS, STARVATION_FULL_ESCALATION_MS, mockAdapterExecute

### Community 511 - "deriveRoutineFireGapsMs"
Cohesion: 0.21
Nodes (12): deriveRoutineFireAgeHorizonMs(), deriveRoutineFireGapsMs(), EVERY_DAY, gapsFor(), SAMPLED_AT, resetRoutineFireGapsMemoForTests(), findLiveExecutionIssue(), hasLiveRecoveryAction() (+4 more)

### Community 513 - "approval-gate-already-terminal.test.ts"
Cohesion: 0.11
Nodes (14): createAgentApp(), createRouteDb(), MISMATCHED_GATE, mockAccessService, mockApprovalService, mockDeferredActivityPublish, mockGetPullRequestGate, mockGetWorkflowRun (+6 more)

### Community 515 - "heartbeat-accepted-plan-workspace-refresh.test.ts"
Cohesion: 0.29
Nodes (7): adapterExecute, allowPenstockGate, createGitRepo(), createGitRepoWithOrigin(), drainInFlightExecutions(), execFileAsync, runGit()

### Community 516 - "scrape-metrics-routine-fire-gap-work.test.ts"
Cohesion: 0.22
Nodes (5): db, rows, settle(), tickAt(), TRIGGERS

### Community 517 - "assertAssignableAgent"
Cohesion: 0.27
Nodes (10): AgentAssignmentConflictReason, AgentAssignmentKind, assertAssignableAgent(), AssignabilityAgent, assignmentMessage(), assignmentReasonFromHealth(), conflictDetails(), getAgent() (+2 more)

### Community 518 - "ws-upgrade-url-log-guard.test.ts"
Cohesion: 0.31
Nodes (8): argumentText(), COVERED, here, identifierPattern(), rawUrlLogCalls(), serverSrc, taintedLocals(), tsFilesUnder()

### Community 519 - "stranded-run-recovery.ts"
Cohesion: 0.29
Nodes (7): dispatchableSince(), evaluateStrandedRunRecovery(), STRANDED_RUN_RECOVERY_MIN_AGE_MS, StrandedRunRecoveryCandidate, StrandedRunRecoveryEligibility, toDate(), UNDISPATCHED_HEARTBEAT_RUN_STATUSES

### Community 520 - "agent-test-environment-routes.test.ts"
Cohesion: 0.15
Nodes (12): createApp(), externalAdapter, mockAccessService, mockAgentService, mockEnvironmentRuntime, mockEnvironmentService, mockInstanceSettingsService, mockReleaseRunLease (+4 more)

### Community 521 - "buildInviteOnboardingManifest"
Cohesion: 0.25
Nodes (9): buildInviteOnboardingManifest(), buildInviteOnboardingTextDocument(), buildOnboardingConnectionCandidates(), buildOnboardingDiscoveryDiagnostics(), extractInviteMessage(), isLoopbackHost(), normalizeHostname(), requestBaseUrl() (+1 more)

### Community 522 - "heartbeat-run-summary.ts"
Cohesion: 0.33
Nodes (9): buildHeartbeatRunIssueComment(), HEARTBEAT_RUN_RESULT_OUTPUT_MAX_CHARS, HEARTBEAT_RUN_RESULT_SUMMARY_MAX_CHARS, HEARTBEAT_RUN_SAFE_RESULT_JSON_MAX_BYTES, mergeHeartbeatRunResultJson(), readCommentText(), readNumericField(), summarizeHeartbeatRunResultJson() (+1 more)

### Community 523 - "execution-workspace-operator-cleanup-attribution.test.ts"
Cohesion: 0.20
Nodes (8): createApp(), mockAccessService, mockCleanupExecutionWorkspaceArtifacts, mockExecutionWorkspaceService, mockHeartbeatService, mockLogActivity, mockWorkspaceOperationService, STAMPED_BY_RUN_TEARDOWN

### Community 525 - "validateSkillTestTemplatePlaceholders"
Cohesion: 0.28
Nodes (9): builtInSkillTestRunTemplate(), createTestRunTemplate(), deleteTestRunTemplate(), listTestRunTemplates(), resolveTestRunTemplateSnapshot(), updateTestRunTemplate(), renderSkillTestTemplate(), toCompanySkillTestRunTemplate() (+1 more)

### Community 526 - "routines-service.test.ts"
Cohesion: 0.31
Nodes (5): abortDispatchWithTrigger(), recoverViaDoneIssue(), schedulerReceipts(), seedFixture(), seedWithAlertSurface()

### Community 527 - "sse-registry.ts"
Cohesion: 0.39
Nodes (5): active, MAX_SSE_BACKLOG_BYTES, sseBacklogExceeded(), sseRegistry, writeSseFrame()

### Community 528 - "pause-hold-guard.ts"
Cohesion: 0.19
Nodes (11): ActivePauseHoldRow, ActivePauseHoldPrefilter, ActivePauseHoldPrefilterStats, createActivePauseHoldPrefilter(), DEFAULT_ACTIVE_PAUSE_HOLD_PREFILTER_TTL_MS, IssueTreeControlService, db, FakeHold (+3 more)

### Community 529 - "approvalService"
Cohesion: 0.09
Nodes (16): approvalListOrderBy(), approvalService(), assertNoOpenBudgetIncident(), deriveSummaryLabel(), findBoundPendingAgent(), getBoundPendingAgent(), getExistingApproval(), payloadAgentId() (+8 more)

### Community 530 - "environment-probe.ts"
Cohesion: 0.10
Nodes (20): ParsedEnvironmentConfig, probeEnvironment(), probeK8sEnvironment(), raceWithTimeout(), probePluginSandboxProviderDriver(), isBuiltinSandboxProvider(), probeSandboxProvider(), FakeKubeConfig (+12 more)

### Community 531 - "heartbeat-worktree-suppression.test.ts"
Cohesion: 0.33
Nodes (4): armWorktreeRunExecution(), deleteHeartbeatRunsWithDependents(), drainInFlightExecutions(), isHeartbeatRunDependentFkError()

### Community 532 - "recovery-chain-pass-timing-wiring.test.ts"
Cohesion: 0.29
Nodes (4): heartbeatSrc, here, indexSrc, recoverySrc

### Community 533 - "linear-team.ts"
Cohesion: 0.24
Nodes (8): LinearTeam, LinearTeamExpectation, LinearTeamFailure, LinearTeamMatch, LinearTeamResolution, resolveLinearTeam(), BLO, EGY

### Community 534 - "plugin-config-write-race.test.ts"
Cohesion: 0.20
Nodes (8): createApp(), createRaceDb(), acquireAdvisoryLock(), deferred(), mockSecretService, registryFor, store, TxHandle

### Community 536 - "issue-approvals-link-coverage-read-boundary.test.ts"
Cohesion: 0.18
Nodes (9): agentActor, createApp(), createRouteDb(), mockAccessService, mockAgentService, mockHeartbeatService, mockIssueApprovalService, mockIssueService (+1 more)

### Community 537 - "pen4902-heartbeat-runs-route-params.test.ts"
Cohesion: 0.17
Nodes (10): boardActor, createApp(), mockAgentService, mockDecide, mockExecutionWorkspaceService, mockHeartbeatService, mockInstanceSettingsService, mockIssueService (+2 more)

### Community 538 - "workspace-dir-claims-route.test.ts"
Cohesion: 0.32
Nodes (7): createApp(), dbReturning(), load(), loadModule(), makeDir(), makeLinkedWorktree(), mockIssueService

### Community 539 - "assignmentPolicyEffect"
Cohesion: 0.38
Nodes (7): assignmentPolicyEffect(), loadIssueAuthorizationPolicy(), loadProjectAuthorizationPolicy(), loadRunPolicy(), resolveActorTrust(), isPlainRecord(), readPolicyObject()

### Community 540 - "healthz-probe-route.test.ts"
Cohesion: 0.40
Nodes (3): HEALTH_PROBE_DEADLINE_MS, appSource, repoRoot

### Community 541 - "orphan-reap-per-run-sub-stage-audit.test.ts"
Cohesion: 0.50
Nodes (4): KNOWN_ORPHAN_REAP_STAGES, HEARTBEAT_SOURCE, readPerRunLoop(), stripComments()

### Community 542 - "issue-release-lock-only-degrade.test.ts"
Cohesion: 0.53
Nodes (4): seedAgent(), seedCompany(), seedHolderRun(), seedStalePair()

### Community 548 - "ensureServerWorkspaceLinksCurrent"
Cohesion: 0.33
Nodes (7): discoverWorkspacePackagePaths(), visit(), ensureServerWorkspaceLinksCurrent(), findServerWorkspaceLinkMismatches(), findWorkspaceRoot(), isLinkedGitWorktreeCheckout(), readJsonFile()

### Community 549 - "heartbeat-destroyed-park-recovery.test.ts"
Cohesion: 0.24
Nodes (3): LAPSED_UNTIL(), PARKED_AT(), seedCancelledPark()

### Community 551 - "approval-list-pagination.test.ts"
Cohesion: 0.22
Nodes (7): createApp(), mockAccessService, mockApprovalService, mockHeartbeatService, mockIssueApprovalService, mockIssueService, mockSecretService

### Community 552 - "database-backup-health.ts"
Cohesion: 0.29
Nodes (9): alertFileCandidates(), DatabaseBackupHealthStatus, DatabaseBackupHealthWarning, DatabaseBackupHealthWarningCode, findLatestBackup(), inspectDatabaseBackupHealth(), InspectDatabaseBackupHealthOptions, readLastFailure() (+1 more)

### Community 553 - "company-skills-catalog-service.test.ts"
Cohesion: 0.25
Nodes (7): contentHash(), createService(), mockCatalogService, sampleAssetBytes, sampleCatalogSkill, sampleFiles, sha256()

### Community 554 - "issue-liveness.test.ts"
Cohesion: 0.31
Nodes (7): waiting(), blockedBlocker(), blocks, deadEnd(), issue(), manager, monitorOnlyIssue()

### Community 555 - "cli-auth-routes.test.ts"
Cohesion: 0.29
Nodes (5): createApp(), mockAccessService, mockAgentService, mockBoardAuthService, mockLogActivity

### Community 556 - "linear-webhook-signature-route.test.ts"
Cohesion: 0.43
Nodes (5): seedLateRemoval(), seedLinkedIssue(), send(), sendWithCorruptLink(), withLinear()

### Community 557 - "heartbeat-retry-scheduling.test.ts"
Cohesion: 0.04
Nodes (40): row(), CAPACITY_BLOCKED_HEARTBEAT_RETRY_MAX_ATTEMPTS, HeartbeatEnvironmentRuntime, INTERACTION_CONTINUATION_INFRA_RETRY_REASON, INTERACTION_CONTINUATION_INFRA_WAKE_REASON, JOB_FAILED_HEARTBEAT_RETRY_MAX_ATTEMPTS, MAX_TURN_CONTINUATION_RETRY_REASON, MAX_TURN_CONTINUATION_WAKE_REASON (+32 more)

### Community 558 - "issue-assignment-wakeup.ts"
Cohesion: 0.40
Nodes (5): IssueAssignmentWakeupDeps, prReviewTargetFromIssue(), queueIssueAssignmentWakeup(), WakeupSource, WakeupTriggerDetail

### Community 559 - "validateTerminalUpgrade"
Cohesion: 0.50
Nodes (3): CustomImageTerminalService, terminalPayloadValidationError(), validateTerminalUpgrade()

### Community 560 - "handBackOneCandidate"
Cohesion: 0.60
Nodes (5): reconcileCancelledIssueMonitorRecoveries(), handBackOneCandidate(), sourceOwnsOpenWorkProduct(), stampHandoffDisposition(), takeCancelledMonitorInertLogSlot()

### Community 561 - "issue-goal-fallback.ts"
Cohesion: 0.60
Nodes (3): MaybeId, resolveIssueGoalId(), resolveNextIssueGoalId()

### Community 562 - "ensureHumanRoleDefaultGrants"
Cohesion: 0.07
Nodes (22): __clearIssueListResponseCacheForTests(), __getIssueListResponseCacheSizeForTests(), ISSUE_LIST_SERVER_CACHE_MAX_ENTRIES, ensureRoleDefaultGrants(), ensureHumanRoleDefaultGrants(), GrantInput, insertMissingPrincipalGrants(), PrincipalAccessCompatibilityBackfillStats (+14 more)

### Community 563 - "file-resources.ts"
Cohesion: 0.14
Nodes (22): activityDetails(), createFileResourceLimiter(), createFileResourceListLimiter(), denialReasonFromError(), FileResourceLimiter, fileResourceRoutes(), logDeniedAttempt(), logListDeniedAttempt() (+14 more)

### Community 564 - "issue-monitor-convergence-message.test.ts"
Cohesion: 0.32
Nodes (6): loadIssueUnblockOwners(), recordMonitorConvergenceEscalation(), IssueUnblockOwner, monitorConvergenceComment(), convergence, owner()

### Community 565 - "board-only-permission-keys.test.ts"
Cohesion: 0.50
Nodes (4): ALLOWED_READERS, filesNaming(), serverSrc, sourceFiles()

### Community 567 - "plugin-agent-invoke-wake-fanout.test.ts"
Cohesion: 0.60
Nodes (4): createEventBusStub(), hostServices(), issuePrefix(), seedBusyAgent()

### Community 568 - "readProjectWorkspaceRuntimeConfig"
Cohesion: 0.81
Nodes (6): cloneRecord(), isRecord(), mergeProjectWorkspaceRuntimeConfig(), readDesiredState(), readProjectWorkspaceRuntimeConfig(), readServiceStates()

### Community 570 - "instance-settings-routes.test.ts"
Cohesion: 0.29
Nodes (5): createApp(), mockEnvironmentService, mockHeartbeatService, mockInstanceSettingsService, mockLogActivity

### Community 572 - "recovery-manual-resolution-guidance-sites.test.ts"
Cohesion: 0.29
Nodes (4): EMITTING_FILES, EmittingFile, Handoff, SERVICES_DIR

### Community 577 - "issue-adoption-execution-agent-name-key.test.ts"
Cohesion: 0.53
Nodes (4): seedAgent(), seedCompany(), seedContendedIssue(), seedRun()

### Community 578 - "issue-assigned-backlog-contract-routes.test.ts"
Cohesion: 0.29
Nodes (4): createApp(), mockIssueService, mockLogActivity, mockWakeup

### Community 579 - "issue-checkout-routine-lock-conflict.test.ts"
Cohesion: 0.53
Nodes (4): seedAgent(), seedCompany(), seedDuplicateRoutineExecutions(), seedRun()

### Community 583 - "listServerAdapters"
Cohesion: 0.73
Nodes (4): listServerAdapters(), fetchAllQuotaWindows(), providerSlugForAdapterType(), withQuotaTimeout()

### Community 587 - "monitor-clear-activity-defer-publish.test.ts"
Cohesion: 0.50
Nodes (3): clearAudit(), helperInput(), publishLiveEvent

### Community 588 - "external-wait-doc-contract.test.ts"
Cohesion: 0.67
Nodes (3): docPath, documentedSection(), documentedSnippet()

### Community 589 - "plugin-worker-stdin-closed.cjs"
Cohesion: 0.50
Nodes (3): fs, readline, rl

### Community 591 - "agent-host-execution.ts"
Cohesion: 0.20
Nodes (11): AGENT_STRATEGY_VALUES, AgentExecutionConfig, changedKeys(), collectHostExecutionChanges(), hostExecutionRefusal(), looksLikeAnOption(), PROGRAM_KEYS, record() (+3 more)

## Knowledge Gaps
- **4368 isolated node(s):** `CEO`, `OPERATOR`, `ENGINEER`, `Access`, `MemberRow` (+4363 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 6537 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **66 communities omitted from the detail section** — 1–12 nodes each in graph.json, 35 of them ≥3; graphify omits a community with <3 nodes once file-hub and AST-stub nodes are discounted — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `heartbeatService()` connect `heartbeatService` to `heartbeat.ts`, `source-trust.ts`, `issue-continuation-summary.ts`, `run-log-store.ts`, `services/index.ts`, `github-status-delivery-outbox.ts`, `utils.ts`, `environmentService`, `heartbeat-run-summary.ts`, `services/runtime-prompt.ts`, `trust-preset-resolver.ts`, `workspace-runtime.ts`, `github-webhook.ts`, `heartbeat-run-runtime-status.ts`, `issue-rewake-throttle.ts`, `k8s-job-liveness.ts`, `model-profile-hint.ts`, `executeRun`, `agent-auth-jwt.ts`, `parseObject`, `issueService`, `successful-run-handoff.ts`, `agent-start-lock.ts`, `issue-park-expiry.ts`, `db-retry.ts`, `adapters/index.ts`, `recoveryService`, `log-redaction.ts`, `handleRunLivenessContinuation`, `heartbeat-retry-scheduling.test.ts`, `github-app-auth.ts`, `handBackOneCandidate`, `ccrotate-capacity-retry.ts`, `managed-checkout-partial-clone.ts`, `execution-workspace-cleanup.test.ts`, `external-runtime-reservations.ts`, `process-loss-classification.ts`, `redaction.ts`, `agent-invokability.ts`, `conflict`, `services/execution-workspaces.ts`, `services/instance-settings.ts`, `heartbeat-stop-metadata.ts`, `instanceSettingsService`, `run-scratch.ts`, `environment-run-orchestrator.ts`, `unprocessable`, `execution-policy-bootstrap.ts`, `run-liveness.ts`, `task-watchdogs.ts`, `services/issue-tree-control.ts`, `config.ts`, `visibleIssueCondition`, `budgetService`, `dispatch-readiness.ts`, `penstock-availability-gate.test.ts`, `companySkillService`, `hot-restart.ts`, `deferred-wake-reopen.ts`, `PluginWorkerManager`, `billing-classification.ts`, `execution-workspace-policy.ts`, `pull-request-work-products.ts`, `sweep-wake-preflight.ts`, `parseIssueExecutionState`, `normalizeIssueExecutionPolicy`, `heartbeat-provider-capacity-horizon.test.ts`, `productivityReviewService`, `ensurePersistedExecutionWorkspaceAvailable`?**
  _High betweenness centrality (0.001) - this node is a cross-community bridge._
- **Why does `issueRoutes()` connect `issueRoutes` to `issueRecoveryActionService`, `source-trust.ts`, `services/issues.ts`, `services/index.ts`, `forbidden`, `issue-approval-link-authorization.ts`, `routes/issues.ts`, `environmentService`, `trust-preset-resolver.ts`, `routes/companies.ts`, `issue-comment-effects.ts`, `documents.ts`, `model-profile-hint.ts`, `issue-efficiency.ts`, `issueService`, `parseObject`, `agent-inbox-lite.ts`, `routes/agents.ts`, `issue-park-expiry.ts`, `cases.ts`, `recoveryService`, `feedback.ts`, `metrics.ts`, `issue-create-deduplication-routes.test.ts`, `http-log-policy.ts`, `issue-assignment-wakeup.ts`, `issue-monitor-convergence-message.test.ts`, `redaction.ts`, `config`, `conflict`, `services/execution-workspaces.ts`, `body-parsers.ts`, `attachment-types.ts`, `instanceSettingsService`, `services/projects.ts`, `issue-thread-interactions.ts`, `unprocessable`, `agentService`, `company-search.ts`, `issueReferenceService`, `issues-open-assignment-census.test.ts`, `orphan-reap-adapter-invoke-probe-batching.test.ts`, `issueApprovalService`, `routes/decision-training.ts`, `heartbeatService`, `successful-run-handoff-state.ts`, `recovery/service.ts`, `companySkillService`, `accessService`, `PluginWorkerManager`, `plugin-host-services.ts`, `pull-request-work-products.ts`, `parseIssueExecutionState`, `normalizeIssueExecutionPolicy`, `external-objects.ts`, `stranded-blocked-issue-reconciler.ts`, `routes/projects.ts`, `routineService`, `routes/approvals.ts`, `company-artifacts.ts`, `plugin-config-masking.ts`?**
  _High betweenness centrality (0.001) - this node is a cross-community bridge._
- **Why does `issueService()` connect `issueService` to `services/issues.ts`, `run-log-store.ts`, `assertAssignableAgent`, `issues-service.test.ts`, `github-webhook.ts`, `issue-repo-binding-guard.ts`, `parseObject`, `evidence-gate.ts`, `recovery/index.ts`, `recoveryService`, `log-redaction.ts`, `github-app-auth.ts`, `issue-goal-fallback.ts`, `pipelineService`, `services/instance-settings.ts`, `services/execution-workspaces.ts`, `conflict`, `instanceSettingsService`, `pr-review-duplicate-issue-guard.ts`, `services/projects.ts`, `unprocessable`, `task-watchdogs.ts`, `services/issue-tree-control.ts`, `issue-list-timeout-explain.ts`, `heartbeatService`, `config.ts`, `workspace-dir-claims.ts`, `visibleIssueCondition`, `listBlockedInboxIssues`, `plugin-state-store.ts`, `accessService`, `execution-workspace-policy.ts`, `plugin-host-services.ts`, `parseIssueExecutionState`, `normalizeIssueExecutionPolicy`, `identifier-allocator.ts`, `done-gate.ts`, `stranded-blocked-issue-reconciler.ts`, `routine-scheduler-heartbeat.ts`?**
  _High betweenness centrality (0.000) - this node is a cross-community bridge._
- **Are the 47 inferred relationships involving `heartbeatService()` (e.g. with `decorateHeartbeatRunRuntimeStatus()` and `buildIssueGraphLivenessAutoRecoveryPreview()`) actually correct?**
  _`heartbeatService()` has 47 INFERRED edges - model-reasoned connections that need verification._
- **Are the 7 inferred relationships involving `issueRoutes()` (e.g. with `applyCreateIssueStatusDefault()` and `captureUnrecognizedInteractionPayloadKeys()`) actually correct?**
  _`issueRoutes()` has 7 INFERRED edges - model-reasoned connections that need verification._
- **Are the 3 inferred relationships involving `issueService()` (e.g. with `cancelStaleIssueContextRuns()` and `clearCheckoutRunIfTerminal()`) actually correct?**
  _`issueService()` has 3 INFERRED edges - model-reasoned connections that need verification._
- **What connects `CEO`, `OPERATOR`, `ENGINEER` to the rest of the system?**
  _4368 weakly-connected nodes found - possible documentation gaps or missing edges._