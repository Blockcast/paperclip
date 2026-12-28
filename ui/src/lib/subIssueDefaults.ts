import type { Issue } from "@paperclipai/shared";

type SubIssueDefaultSource = Pick<
  Issue,
  | "id"
  | "identifier"
  | "title"
  | "projectId"
  | "projectWorkspaceId"
  | "goalId"
  | "executionWorkspaceId"
  | "executionWorkspacePreference"
  | "currentExecutionWorkspace"
  | "assigneeAgentId"
  | "assigneeUserId"
>;

export function buildSubIssueDefaults(issue: SubIssueDefaultSource) {
  return buildSubIssueDefaultsForViewer(issue);
}

export function buildSubIssueDefaultsForViewer(
  issue: SubIssueDefaultSource,
  currentUserId?: string | null,
) {
  const parentExecutionWorkspaceLabel =
    issue.currentExecutionWorkspace?.name
    ?? issue.currentExecutionWorkspace?.branchName
    ?? issue.currentExecutionWorkspace?.cwd
    ?? null;
  // A git worktree can be on another branch by dispatch, which strands a child pinned to it.
  // List rows carry no strategy: leave the mode to the project default.
  const parentWorkspaceStrategy = issue.currentExecutionWorkspace?.strategyType;
  let executionWorkspaceMode: string | null = issue.executionWorkspacePreference;
  if (issue.executionWorkspaceId) {
    if (!parentWorkspaceStrategy) executionWorkspaceMode = null;
    else executionWorkspaceMode = parentWorkspaceStrategy === "git_worktree" ? "isolated_workspace" : "reuse_existing";
  }
  const shouldInheritUserAssignee = Boolean(issue.assigneeUserId && issue.assigneeUserId !== currentUserId);
  const inheritedAssigneeUserId = shouldInheritUserAssignee ? issue.assigneeUserId ?? undefined : undefined;

  return {
    parentId: issue.id,
    parentIdentifier: issue.identifier ?? undefined,
    parentTitle: issue.title,
    ...(issue.projectId ? { projectId: issue.projectId } : {}),
    ...(issue.projectWorkspaceId ? { projectWorkspaceId: issue.projectWorkspaceId } : {}),
    ...(issue.goalId ? { goalId: issue.goalId } : {}),
    ...(executionWorkspaceMode ? { executionWorkspaceMode } : {}),
    ...(issue.executionWorkspaceId && executionWorkspaceMode === "reuse_existing"
      ? { executionWorkspaceId: issue.executionWorkspaceId }
      : {}),
    ...(issue.executionWorkspaceId ? { parentExecutionWorkspaceId: issue.executionWorkspaceId } : {}),
    ...(parentExecutionWorkspaceLabel ? { parentExecutionWorkspaceLabel } : {}),
    ...(issue.assigneeAgentId ? { assigneeAgentId: issue.assigneeAgentId } : {}),
    ...(inheritedAssigneeUserId ? { assigneeUserId: inheritedAssigneeUserId } : {}),
  };
}
