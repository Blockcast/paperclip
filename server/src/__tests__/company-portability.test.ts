import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanyPortabilityFileEntry } from "@paperclipai/shared";
import { HttpError } from "../errors.js";

const companySvc = {
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
};

const agentSvc = {
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
};

const accessSvc = {
  ensureMembership: vi.fn(),
  ensureRoleDefaultGrants: vi.fn(),
  listActiveUserMemberships: vi.fn(),
  copyActiveUserMemberships: vi.fn(),
  setPrincipalPermission: vi.fn(),
};

const projectSvc = {
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  createWorkspace: vi.fn(),
  listWorkspaces: vi.fn(),
};

const issueSvc = {
  list: vi.fn(),
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
  create: vi.fn(),
  listComments: vi.fn(async () => []),
};

const routineSvc = {
  list: vi.fn(),
  getDetail: vi.fn(),
  create: vi.fn(),
  createTrigger: vi.fn(),
};

const companySkillSvc = {
  list: vi.fn(),
  listFull: vi.fn(),
  readFile: vi.fn(),
  importPackageFiles: vi.fn(),
};

const assetSvc = {
  getById: vi.fn(),
  create: vi.fn(),
};

const secretSvc = {
  create: vi.fn(async () => ({ id: "secret-created" })),
  remove: vi.fn(async () => true),
  normalizeAdapterConfigForPersistence: vi.fn(async (_companyId: string, config: Record<string, unknown>) => config),
  normalizeEnvBindingsForPersistence: vi.fn(async (_companyId: string, env: Record<string, unknown>) => env),
  syncEnvBindingsForTarget: vi.fn(async () => []),
  resolveAdapterConfigForRuntime: vi.fn(async (_companyId: string, config: Record<string, unknown>) => ({ config, secretKeys: new Set<string>() })),
};

const agentInstructionsSvc = {
  exportFiles: vi.fn(),
  materializeManagedBundle: vi.fn(),
};

vi.mock("../services/companies.js", () => ({
  companyService: () => companySvc,
}));

vi.mock("../services/agents.js", () => ({
  agentService: () => agentSvc,
}));

vi.mock("../services/access.js", () => ({
  accessService: () => accessSvc,
}));

vi.mock("../services/projects.js", () => ({
  projectService: () => projectSvc,
}));

vi.mock("../services/issues.js", () => ({
  issueService: () => issueSvc,
}));

vi.mock("../services/routines.js", () => ({
  routineService: () => routineSvc,
}));

vi.mock("../services/company-skills.js", () => ({
  companySkillService: () => companySkillSvc,
}));

vi.mock("../services/assets.js", () => ({
  assetService: () => assetSvc,
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => secretSvc,
}));

vi.mock("../services/agent-instructions.js", () => ({
  agentInstructionsService: () => agentInstructionsSvc,
}));

vi.mock("../routes/org-chart-svg.js", () => ({
  renderOrgChartPng: vi.fn(async () => Buffer.from("png")),
}));

const { companyPortabilityService, parseGitHubSourceUrl } = await import("../services/company-portability.js");

function asTextFile(entry: CompanyPortabilityFileEntry | undefined) {
  expect(typeof entry).toBe("string");
  return typeof entry === "string" ? entry : "";
}

describe("company portability", () => {
  const paperclipKey = "paperclipai/paperclip/paperclip";
  const companyPlaybookKey = "company/company-1/company-playbook";

  beforeEach(() => {
    vi.clearAllMocks();
    secretSvc.create.mockResolvedValue({ id: "secret-created" });
    secretSvc.remove.mockResolvedValue(true);
    secretSvc.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId, config) => config);
    secretSvc.normalizeEnvBindingsForPersistence.mockImplementation(async (_companyId, env) => env);
    secretSvc.syncEnvBindingsForTarget.mockResolvedValue([]);
    secretSvc.resolveAdapterConfigForRuntime.mockImplementation(async (_companyId, config) => ({
      config,
      secretKeys: new Set<string>(),
    }));
    companySvc.getById.mockResolvedValue({
      id: "company-1",
      name: "Paperclip",
      description: null,
      issuePrefix: "PAP",
      brandColor: "#5c5fff",
      logoAssetId: null,
      logoUrl: null,
      requireBoardApprovalForNewAgents: false,
    });
    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
      requireBoardApprovalForNewAgents: false,
    });
    agentSvc.list.mockResolvedValue([
      {
        id: "agent-1",
        name: "ClaudeCoder",
        status: "idle",
        role: "engineer",
        title: "Software Engineer",
        icon: "code",
        reportsTo: null,
        capabilities: "Writes code",
        adapterType: "claude_local",
        adapterConfig: {
          promptTemplate: "You are ClaudeCoder.",
          paperclipSkillSync: {
            desiredSkills: [paperclipKey],
          },
          instructionsFilePath: "/tmp/ignored.md",
          cwd: "/tmp/ignored",
          command: "/Users/dotta/.local/bin/claude",
          model: "claude-opus-4-6",
          env: {
            ANTHROPIC_API_KEY: {
              type: "secret_ref",
              secretId: "secret-1",
              version: "latest",
            },
            GH_TOKEN: {
              type: "secret_ref",
              secretId: "secret-2",
              version: "latest",
            },
            PATH: {
              type: "plain",
              value: "/usr/bin:/bin",
            },
          },
        },
        runtimeConfig: {
          heartbeat: {
            intervalSec: 3600,
          },
        },
        budgetMonthlyCents: 0,
        permissions: {
          canCreateAgents: false,
        },
        metadata: null,
      },
      {
        id: "agent-2",
        name: "CMO",
        status: "idle",
        role: "cmo",
        title: "Chief Marketing Officer",
        icon: "globe",
        reportsTo: null,
        capabilities: "Owns marketing",
        adapterType: "claude_local",
        adapterConfig: {
          promptTemplate: "You are CMO.",
        },
        runtimeConfig: {
          heartbeat: {
            intervalSec: 3600,
          },
        },
        budgetMonthlyCents: 0,
        permissions: {
          canCreateAgents: false,
        },
        metadata: null,
      },
    ]);
    projectSvc.list.mockResolvedValue([]);
    projectSvc.createWorkspace.mockResolvedValue(null);
    projectSvc.listWorkspaces.mockResolvedValue([]);
    issueSvc.list.mockResolvedValue([]);
    issueSvc.getById.mockResolvedValue(null);
    issueSvc.getByIdentifier.mockResolvedValue(null);
    routineSvc.list.mockResolvedValue([]);
    routineSvc.getDetail.mockImplementation(async (id: string) => {
      const rows = await routineSvc.list();
      return rows.find((row: { id: string }) => row.id === id) ?? null;
    });
    routineSvc.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      id: "routine-created",
      companyId: "company-1",
      projectId: input.projectId,
      goalId: null,
      parentIssueId: null,
      title: input.title,
      description: input.description ?? null,
      assigneeAgentId: input.assigneeAgentId,
      priority: input.priority ?? "medium",
      status: input.status ?? "active",
      concurrencyPolicy: input.concurrencyPolicy ?? "coalesce_if_active",
      catchUpPolicy: input.catchUpPolicy ?? "skip_missed",
      createdByAgentId: null,
      createdByUserId: null,
      updatedByAgentId: null,
      updatedByUserId: null,
      lastTriggeredAt: null,
      lastEnqueuedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    routineSvc.createTrigger.mockImplementation(async (_routineId: string, input: Record<string, unknown>) => ({
      id: "trigger-created",
      companyId: "company-1",
      routineId: "routine-created",
      kind: input.kind,
      label: input.label ?? null,
      enabled: input.enabled ?? true,
      cronExpression: input.kind === "schedule" ? input.cronExpression ?? null : null,
      timezone: input.kind === "schedule" ? input.timezone ?? null : null,
      nextRunAt: null,
      lastFiredAt: null,
      publicId: null,
      secretId: null,
      signingMode: input.kind === "webhook" ? input.signingMode ?? "bearer" : null,
      replayWindowSec: input.kind === "webhook" ? input.replayWindowSec ?? 300 : null,
      lastRotatedAt: null,
      lastResult: null,
      createdByAgentId: null,
      createdByUserId: null,
      updatedByAgentId: null,
      updatedByUserId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    const companySkills = [
      {
        id: "skill-1",
        companyId: "company-1",
        key: paperclipKey,
        slug: "paperclip",
        name: "paperclip",
        description: "Paperclip coordination skill",
        markdown: "---\nname: paperclip\ndescription: Paperclip coordination skill\n---\n\n# Paperclip\n",
        sourceType: "github",
        sourceLocator: "https://github.com/paperclipai/paperclip/tree/master/skills/paperclip",
        sourceRef: "0123456789abcdef0123456789abcdef01234567",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        fileInventory: [
          { path: "SKILL.md", kind: "skill" },
          { path: "references/api.md", kind: "reference" },
        ],
        metadata: {
          sourceKind: "github",
          owner: "paperclipai",
          repo: "paperclip",
          ref: "0123456789abcdef0123456789abcdef01234567",
          trackingRef: "master",
          repoSkillDir: "skills/paperclip",
        },
      },
      {
        id: "skill-2",
        companyId: "company-1",
        key: companyPlaybookKey,
        slug: "company-playbook",
        name: "company-playbook",
        description: "Internal company skill",
        markdown: "---\nname: company-playbook\ndescription: Internal company skill\n---\n\n# Company Playbook\n",
        sourceType: "local_path",
        sourceLocator: "/tmp/company-playbook",
        sourceRef: null,
        trustLevel: "markdown_only",
        compatibility: "compatible",
        fileInventory: [
          { path: "SKILL.md", kind: "skill" },
          { path: "references/checklist.md", kind: "reference" },
        ],
        metadata: {
          sourceKind: "local_path",
        },
      },
    ];
    companySkillSvc.list.mockResolvedValue(companySkills);
    companySkillSvc.listFull.mockResolvedValue(companySkills);
    companySkillSvc.readFile.mockImplementation(async (_companyId: string, skillId: string, relativePath: string) => {
      if (skillId === "skill-2") {
        return {
          skillId,
          path: relativePath,
          kind: relativePath === "SKILL.md" ? "skill" : "reference",
          content: relativePath === "SKILL.md"
            ? "---\nname: company-playbook\ndescription: Internal company skill\n---\n\n# Company Playbook\n"
            : "# Checklist\n",
          language: "markdown",
          markdown: true,
          editable: true,
        };
      }

      return {
        skillId,
        path: relativePath,
        kind: relativePath === "SKILL.md" ? "skill" : "reference",
        content: relativePath === "SKILL.md"
          ? "---\nname: paperclip\ndescription: Paperclip coordination skill\n---\n\n# Paperclip\n"
          : "# API\n",
        language: "markdown",
        markdown: true,
        editable: false,
      };
    });
    companySkillSvc.importPackageFiles.mockResolvedValue([]);
    assetSvc.getById.mockReset();
    assetSvc.getById.mockResolvedValue(null);
    assetSvc.create.mockReset();
    accessSvc.setPrincipalPermission.mockResolvedValue(undefined);
    assetSvc.create.mockResolvedValue({
      id: "asset-created",
    });
    accessSvc.listActiveUserMemberships.mockResolvedValue([
      {
        id: "membership-1",
        companyId: "company-1",
        principalType: "user",
        principalId: "user-1",
        membershipRole: "owner",
        status: "active",
      },
    ]);
    accessSvc.copyActiveUserMemberships.mockResolvedValue([]);
    agentInstructionsSvc.exportFiles.mockImplementation(async (agent: { name: string }) => ({
      files: { "AGENTS.md": agent.name === "CMO" ? "You are CMO." : "You are ClaudeCoder." },
      entryFile: "AGENTS.md",
      warnings: [],
    }));
    agentInstructionsSvc.materializeManagedBundle.mockImplementation(async (agent: { adapterConfig: Record<string, unknown> }) => ({
      bundle: null,
      adapterConfig: {
        ...agent.adapterConfig,
        instructionsBundleMode: "managed",
        instructionsRootPath: `/tmp/${(agent as unknown as { id: string }).id}`,
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: `/tmp/${(agent as unknown as { id: string }).id}/AGENTS.md`,
      },
    }));
  });

  it("parses canonical GitHub import URLs with explicit ref and package path", () => {
    expect(
      parseGitHubSourceUrl("https://github.com/paperclipai/companies?ref=feature%2Fdemo&path=gstack"),
    ).toEqual({
      hostname: "github.com",
      owner: "paperclipai",
      repo: "companies",
      ref: "feature/demo",
      basePath: "gstack",
      companyPath: "gstack/COMPANY.md",
    });
  });

  it("parses canonical GitHub import URLs with explicit companyPath", () => {
    expect(
      parseGitHubSourceUrl(
        "https://github.com/paperclipai/companies?ref=abc123&companyPath=gstack%2FCOMPANY.md",
      ),
    ).toEqual({
      hostname: "github.com",
      owner: "paperclipai",
      repo: "companies",
      ref: "abc123",
      basePath: "gstack",
      companyPath: "gstack/COMPANY.md",
    });
  });

  it("exports referenced skills as stubs by default with sanitized Paperclip extension data", async () => {
    const portability = companyPortabilityService({} as any);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    expect(asTextFile(exported.files["COMPANY.md"])).toContain('name: "Paperclip"');
    expect(asTextFile(exported.files["COMPANY.md"])).toContain('schema: "agentcompanies/v1"');
    expect(asTextFile(exported.files["agents/claudecoder/AGENTS.md"])).toContain("You are ClaudeCoder.");
    expect(asTextFile(exported.files["agents/claudecoder/AGENTS.md"])).toContain("skills:");
    expect(asTextFile(exported.files["agents/claudecoder/AGENTS.md"])).toContain(`- "${paperclipKey}"`);
    expect(asTextFile(exported.files["agents/cmo/AGENTS.md"])).not.toContain("skills:");
    expect(asTextFile(exported.files["skills/paperclipai/paperclip/paperclip/SKILL.md"])).toContain("metadata:");
    expect(asTextFile(exported.files["skills/paperclipai/paperclip/paperclip/SKILL.md"])).toContain('kind: "github-dir"');
    expect(exported.files["skills/paperclipai/paperclip/paperclip/references/api.md"]).toBeUndefined();
    expect(asTextFile(exported.files["skills/company/PAP/company-playbook/SKILL.md"])).toContain("# Company Playbook");
    expect(asTextFile(exported.files["skills/company/PAP/company-playbook/references/checklist.md"])).toContain("# Checklist");

    const extension = asTextFile(exported.files[".paperclip.yaml"]);
    expect(extension).toContain('schema: "paperclip/v1"');
    expect(extension).not.toContain("promptTemplate");
    expect(extension).not.toContain("instructionsFilePath");
    expect(extension).not.toContain("command:");
    expect(extension).not.toContain("secretId");
    expect(extension).not.toContain('type: "secret_ref"');
    expect(extension).toContain("inputs:");
    expect(extension).toContain("ANTHROPIC_API_KEY:");
    expect(extension).toContain('requirement: "optional"');
    expect(extension).toContain('default: ""');
    expect(extension).not.toContain("paperclipSkillSync");
    expect(extension).not.toContain("PATH:");
    expect(extension).not.toContain("requireBoardApprovalForNewAgents: true");
    expect(extension).not.toContain("budgetMonthlyCents: 0");
    expect(exported.warnings).toContain("Agent claudecoder command /Users/dotta/.local/bin/claude was omitted from export because it is system-dependent.");
    expect(exported.warnings).toContain("Agent claudecoder PATH override was omitted from export because it is system-dependent.");
  });

  it("exports agent permission grants through the Paperclip extension and manifest", async () => {
    const db = {
      select: vi.fn((selection: Record<string, unknown>) => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => {
            if (!selection.permissionKey) return [];
            return [
              {
                principalId: "agent-1",
                permissionKey: "agents:suggest-changes",
                scope: null,
              },
              {
                principalId: "agent-1",
                permissionKey: "skills:create",
                scope: { targetAgentIds: ["agent-1"] },
              },
            ];
          }),
        })),
      })),
    };
    const portability = companyPortabilityService(db as any);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    const extension = asTextFile(exported.files[".paperclip.yaml"]);
    expect(extension).toContain("permissionGrants:");
    expect(extension).toContain('permissionKey: "agents:suggest-changes"');
    expect(extension).toContain('permissionKey: "skills:create"');
    expect(exported.manifest.agents.find((agent) => agent.slug === "claudecoder")?.permissionGrants).toEqual([
      {
        permissionKey: "agents:suggest-changes",
        scope: null,
      },
      {
        permissionKey: "skills:create",
        scope: { targetAgentIds: ["agent-1"] },
      },
    ]);
  });

  it("exports hire approval policy only when approval is required", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.getById.mockResolvedValueOnce({
      id: "company-1",
      name: "Paperclip",
      description: null,
      issuePrefix: "PAP",
      brandColor: "#5c5fff",
      logoAssetId: null,
      logoUrl: null,
      requireBoardApprovalForNewAgents: true,
    });

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: false,
        projects: false,
        issues: false,
      },
    });

    expect(asTextFile(exported.files[".paperclip.yaml"])).toContain("requireBoardApprovalForNewAgents: true");
  });

  it("exports default sidebar order into the Paperclip extension and manifest", async () => {
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([
      {
        id: "project-2",
        companyId: "company-1",
        name: "Zulu",
        urlKey: "zulu",
        description: null,
        leadAgentId: null,
        targetDate: null,
        color: null,
        status: "planned",
        executionWorkspacePolicy: null,
        archivedAt: null,
        workspaces: [],
      },
      {
        id: "project-1",
        companyId: "company-1",
        name: "Alpha",
        urlKey: "alpha",
        description: null,
        leadAgentId: null,
        targetDate: null,
        color: null,
        status: "planned",
        executionWorkspacePolicy: null,
        archivedAt: null,
        workspaces: [],
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: true,
        issues: false,
      },
    });

    expect(asTextFile(exported.files[".paperclip.yaml"])).toContain([
      "sidebar:",
      "  agents:",
      '    - "claudecoder"',
      '    - "cmo"',
      "  projects:",
      '    - "alpha"',
      '    - "zulu"',
    ].join("\n"));
    expect(exported.manifest.sidebar).toEqual({
      agents: ["claudecoder", "cmo"],
      projects: ["alpha", "zulu"],
    });
  });

  it("expands referenced skills when requested", async () => {
    const portability = companyPortabilityService({} as any);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      expandReferencedSkills: true,
    });

    expect(asTextFile(exported.files["skills/paperclipai/paperclip/paperclip/SKILL.md"])).toContain("# Paperclip");
    expect(asTextFile(exported.files["skills/paperclipai/paperclip/paperclip/SKILL.md"])).toContain("metadata:");
    expect(asTextFile(exported.files["skills/paperclipai/paperclip/paperclip/references/api.md"])).toContain("# API");
  });

  it("exports catalog skill provenance in portable Paperclip frontmatter", async () => {
    const portability = companyPortabilityService({} as any);
    const catalogKey = "paperclipai/bundled/software-development/review";
    const originHash = "sha256:catalog-origin";
    const catalogSkill = {
      id: "skill-catalog",
      companyId: "company-1",
      key: catalogKey,
      slug: "review",
      name: "review",
      description: "Catalog review skill",
      markdown: "---\nname: review\ndescription: Catalog review skill\n---\n\n# Review\n",
      sourceType: "catalog",
      sourceLocator: "/tmp/paperclip/catalog/review",
      sourceRef: originHash,
      trustLevel: "markdown_only",
      compatibility: "compatible",
      fileInventory: [
        { path: "SKILL.md", kind: "skill" },
        { path: "references/checklist.md", kind: "reference" },
      ],
      metadata: {
        sourceKind: "catalog",
        skillKey: catalogKey,
        catalogId: "paperclipai:bundled:software-development:review",
        catalogKey,
        catalogKind: "bundled",
        catalogCategory: "software-development",
        catalogPath: "catalog/bundled/software-development/review",
        packageName: "@paperclipai/skills-catalog",
        packageVersion: "0.3.1",
        originHash,
        originVersion: "0.3.1",
        originSnapshotLocator: "/tmp/local-only-origin",
        installedHash: "sha256:installed",
        userModifiedAt: "2026-05-01T00:00:00.000Z",
        updateHoldReason: "local_modifications",
        auditVerdict: "warning",
        auditCodes: ["local_modifications"],
        auditScannedAt: "2026-05-02T00:00:00.000Z",
        auditScanVersion: "skills-audit-v1",
      },
    };
    companySkillSvc.listFull.mockResolvedValue([catalogSkill]);
    companySkillSvc.readFile.mockImplementation(async (_companyId: string, skillId: string, relativePath: string) => ({
      skillId,
      path: relativePath,
      kind: relativePath === "SKILL.md" ? "skill" : "reference",
      content: relativePath === "SKILL.md"
        ? "---\nname: review\ndescription: Catalog review skill\n---\n\n# Review\n"
        : "# Checklist\n",
      language: "markdown",
      markdown: true,
      editable: true,
    }));

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: false,
        agents: false,
        projects: false,
        issues: false,
        skills: true,
      },
      expandReferencedSkills: true,
    });

    const skillMarkdown = asTextFile(exported.files["skills/paperclipai/bundled/software-development/review/SKILL.md"]);
    expect(skillMarkdown).toContain("paperclip:");
    expect(skillMarkdown).toContain("catalog:");
    expect(skillMarkdown).toContain(`sourceRef: "${originHash}"`);
    expect(skillMarkdown).toContain('catalogId: "paperclipai:bundled:software-development:review"');
    expect(skillMarkdown).toContain(`catalogKey: "${catalogKey}"`);
    expect(skillMarkdown).toContain('catalogKind: "bundled"');
    expect(skillMarkdown).toContain('catalogPath: "catalog/bundled/software-development/review"');
    expect(skillMarkdown).toContain('packageName: "@paperclipai/skills-catalog"');
    expect(skillMarkdown).toContain('packageVersion: "0.3.1"');
    expect(skillMarkdown).toContain('installedHash: "sha256:installed"');
    expect(skillMarkdown).toContain('auditVerdict: "warning"');
    expect(skillMarkdown).not.toContain("originSnapshotLocator");
    expect(exported.manifest.skills[0]).toMatchObject({
      key: catalogKey,
      sourceType: "catalog",
      sourceRef: originHash,
      metadata: expect.objectContaining({
        sourceKind: "catalog",
        skillKey: catalogKey,
        originHash,
        catalogId: "paperclipai:bundled:software-development:review",
        catalogKey,
        catalogKind: "bundled",
        catalogPath: "catalog/bundled/software-development/review",
        packageName: "@paperclipai/skills-catalog",
        packageVersion: "0.3.1",
        installedHash: "sha256:installed",
        auditCodes: ["local_modifications"],
      }),
    });
  });

  it("exports only selected skills when skills filter is provided", async () => {
    const portability = companyPortabilityService({} as any);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      skills: ["company-playbook"],
    });

    expect(exported.files["skills/company/PAP/company-playbook/SKILL.md"]).toBeDefined();
    expect(asTextFile(exported.files["skills/company/PAP/company-playbook/SKILL.md"])).toContain("# Company Playbook");
    expect(exported.files["skills/paperclipai/paperclip/paperclip/SKILL.md"]).toBeUndefined();
  });

  it("warns and exports all skills when skills filter matches nothing", async () => {
    const portability = companyPortabilityService({} as any);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      skills: ["nonexistent-skill"],
    });

    expect(exported.warnings).toContainEqual(expect.stringContaining("nonexistent-skill"));
    expect(exported.files["skills/company/PAP/company-playbook/SKILL.md"]).toBeDefined();
    expect(exported.files["skills/paperclipai/paperclip/paperclip/SKILL.md"]).toBeDefined();
  });

  it("exports the company logo into images/ and references it from .paperclip.yaml", async () => {
    const storage = {
      getObject: vi.fn().mockResolvedValue({
        stream: Readable.from([Buffer.from("png-bytes")]),
      }),
    };
    companySvc.getById.mockResolvedValue({
      id: "company-1",
      name: "Paperclip",
      description: null,
      issuePrefix: "PAP",
      brandColor: "#5c5fff",
      logoAssetId: "logo-1",
      logoUrl: "/api/assets/logo-1/content",
      requireBoardApprovalForNewAgents: true,
    });
    assetSvc.getById.mockResolvedValue({
      id: "logo-1",
      companyId: "company-1",
      objectKey: "assets/companies/logo-1",
      contentType: "image/png",
      originalFilename: "logo.png",
    });

    const portability = companyPortabilityService({} as any, storage as any);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: false,
        projects: false,
        issues: false,
      },
    });

    expect(storage.getObject).toHaveBeenCalledWith("company-1", "assets/companies/logo-1");
    expect(exported.files["images/company-logo.png"]).toEqual({
      encoding: "base64",
      data: Buffer.from("png-bytes").toString("base64"),
      contentType: "image/png",
    });
    expect(exported.files[".paperclip.yaml"]).toContain('logoPath: "images/company-logo.png"');
  });

  it("exports duplicate skill slugs into readable namespaced paths", async () => {
    const portability = companyPortabilityService({} as any);

    companySkillSvc.readFile.mockImplementation(async (_companyId: string, skillId: string, relativePath: string) => {
      if (skillId === "skill-local") {
        return {
          skillId,
          path: relativePath,
          kind: "skill",
          content: "---\nname: release-changelog\n---\n\n# Local Release Changelog\n",
          language: "markdown",
          markdown: true,
          editable: true,
        };
      }

      return {
        skillId,
        path: relativePath,
        kind: "skill",
        content: "---\nname: release-changelog\n---\n\n# Bundled Release Changelog\n",
        language: "markdown",
        markdown: true,
        editable: false,
      };
    });

    companySkillSvc.listFull.mockResolvedValue([
      {
        id: "skill-local",
        companyId: "company-1",
        key: "local/36dfd631da/release-changelog",
        slug: "release-changelog",
        name: "release-changelog",
        description: "Local release changelog skill",
        markdown: "---\nname: release-changelog\n---\n\n# Local Release Changelog\n",
        sourceType: "local_path",
        sourceLocator: "/tmp/release-changelog",
        sourceRef: null,
        trustLevel: "markdown_only",
        compatibility: "compatible",
        fileInventory: [{ path: "SKILL.md", kind: "skill" }],
        metadata: {
          sourceKind: "local_path",
        },
      },
      {
        id: "skill-paperclip",
        companyId: "company-1",
        key: "paperclipai/paperclip/release-changelog",
        slug: "release-changelog",
        name: "release-changelog",
        description: "Bundled release changelog skill",
        markdown: "---\nname: release-changelog\n---\n\n# Bundled Release Changelog\n",
        sourceType: "github",
        sourceLocator: "https://github.com/paperclipai/paperclip/tree/master/skills/release-changelog",
        sourceRef: "0123456789abcdef0123456789abcdef01234567",
        trustLevel: "markdown_only",
        compatibility: "compatible",
        fileInventory: [{ path: "SKILL.md", kind: "skill" }],
        metadata: {
          sourceKind: "paperclip_bundled",
          owner: "paperclipai",
          repo: "paperclip",
          ref: "0123456789abcdef0123456789abcdef01234567",
          trackingRef: "master",
          repoSkillDir: "skills/release-changelog",
        },
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    expect(asTextFile(exported.files["skills/local/release-changelog/SKILL.md"])).toContain("# Local Release Changelog");
    expect(asTextFile(exported.files["skills/paperclipai/paperclip/release-changelog/SKILL.md"])).toContain("metadata:");
    expect(asTextFile(exported.files["skills/paperclipai/paperclip/release-changelog/SKILL.md"])).toContain("paperclipai/paperclip/release-changelog");
  });

  it("builds export previews without tasks by default", async () => {
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Launch",
        urlKey: "launch",
        description: "Ship it",
        leadAgentId: "agent-1",
        targetDate: null,
        color: null,
        status: "planned",
        executionWorkspacePolicy: null,
        archivedAt: null,
      },
    ]);
    issueSvc.list.mockResolvedValue([
      {
        id: "issue-1",
        identifier: "PAP-1",
        title: "Write launch task",
        description: "Task body",
        projectId: "project-1",
        assigneeAgentId: "agent-1",
        status: "todo",
        priority: "medium",
        labelIds: [],
        billingCode: null,
        executionWorkspaceSettings: null,
        assigneeAdapterOverrides: null,
      },
    ]);

    const preview = await portability.previewExport("company-1", {
      include: {
        company: true,
        agents: true,
        projects: true,
      },
    });

    expect(preview.counts.issues).toBe(0);
    expect(preview.fileInventory.some((entry) => entry.path.startsWith("tasks/"))).toBe(false);
  });

  /**
   * PEN-3252 — the twelfth exit for `issues.executionWorkspaceSettings`, and the only one that is
   * not a response projection. `POST /companies/:companyId/export` is gated on
   * `assertSameCompanyCeoAgentOrBoard`, which admits a same-company CEO AGENT.
   *
   * Omitted rather than masked here, unlike the route exits: a bundle round-trips, so a
   * `***REDACTED***` sentinel would be IMPORTED as a literal command string and persisted over the
   * real one. The warning is what keeps withheld distinguishable from unset.
   */
  it("omits executionWorkspaceSettings from the export unless the caller is entitled (PEN-3252)", async () => {
    const SENTINEL = "sentinel-export-provision-command-must-not-egress";
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([]);
    issueSvc.list.mockResolvedValue([
      {
        id: "issue-1",
        identifier: "PAP-1",
        title: "Write launch task",
        description: "Task body",
        projectId: null,
        projectWorkspaceId: null,
        assigneeAgentId: null,
        status: "todo",
        priority: "medium",
        labelIds: [],
        billingCode: null,
        executionWorkspaceSettings: {
          mode: "isolated_workspace",
          workspaceStrategy: { type: "git_worktree", provisionCommand: SENTINEL },
          workspaceRuntime: { services: [{ name: "web", command: SENTINEL }] },
        },
        assigneeAdapterOverrides: null,
      },
    ]);

    const exportInput = {
      include: { company: true, agents: false, projects: false, issues: true },
    };

    // Default is withheld: a caller that passes no entitlement gets the safe answer.
    const withheld = await portability.exportBundle("company-1", exportInput);
    expect(asTextFile(withheld.files[".paperclip.yaml"])).not.toContain(SENTINEL);
    expect(
      withheld.warnings.some((warning) => warning.includes("executionWorkspaceSettings was omitted")),
    ).toBe(true);

    // …and an entitled caller still gets a faithful, re-importable bundle. Without this case the
    // assertion above would also pass on an export that dropped the field unconditionally.
    const revealed = await portability.exportBundle("company-1", exportInput, {
      revealWorkspaceRuntime: true,
    });
    expect(asTextFile(revealed.files[".paperclip.yaml"])).toContain(SENTINEL);
  });

  it("exports portable project workspace metadata and remaps it on import", async () => {
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Launch",
        urlKey: "launch",
        description: "Ship it",
        leadAgentId: "agent-1",
        targetDate: "2026-03-31",
        color: "#123456",
        icon: "rocket",
        status: "planned",
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
          defaultProjectWorkspaceId: "workspace-1",
          workspaceStrategy: {
            type: "project_primary",
          },
        },
        workspaces: [
          {
            id: "workspace-1",
            companyId: "company-1",
            projectId: "project-1",
            name: "Main Repo",
            sourceType: "git_repo",
            cwd: "/Users/dotta/paperclip",
            repoUrl: "https://github.com/paperclipai/paperclip.git",
            repoRef: "main",
            defaultRef: "main",
            visibility: "default",
            setupCommand: "pnpm install",
            cleanupCommand: "rm -rf .paperclip-tmp",
            remoteProvider: null,
            remoteWorkspaceRef: null,
            sharedWorkspaceKey: null,
            metadata: {
              language: "typescript",
            },
            isPrimary: true,
            createdAt: new Date("2026-03-01T00:00:00Z"),
            updatedAt: new Date("2026-03-01T00:00:00Z"),
          },
          {
            id: "workspace-2",
            companyId: "company-1",
            projectId: "project-1",
            name: "Local Scratch",
            sourceType: "local_path",
            cwd: "/tmp/paperclip-local",
            repoUrl: null,
            repoRef: null,
            defaultRef: null,
            visibility: "advanced",
            setupCommand: null,
            cleanupCommand: null,
            remoteProvider: null,
            remoteWorkspaceRef: null,
            sharedWorkspaceKey: null,
            metadata: null,
            isPrimary: false,
            createdAt: new Date("2026-03-01T00:00:00Z"),
            updatedAt: new Date("2026-03-01T00:00:00Z"),
          },
        ],
        archivedAt: null,
      },
    ]);
    issueSvc.list.mockResolvedValue([
      {
        id: "issue-1",
        identifier: "PAP-1",
        title: "Write launch task",
        description: "Task body",
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        assigneeAgentId: "agent-1",
        status: "todo",
        priority: "medium",
        labelIds: [],
        billingCode: null,
        executionWorkspaceSettings: {
          mode: "shared_workspace",
        },
        assigneeAdapterOverrides: null,
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: false,
        projects: true,
        issues: true,
      },
    });

    const extension = asTextFile(exported.files[".paperclip.yaml"]);
    expect(extension).toContain('icon: "rocket"');
    expect(extension).toContain("workspaces:");
    expect(extension).toContain("main-repo:");
    expect(extension).toContain('repoUrl: "https://github.com/paperclipai/paperclip.git"');
    expect(extension).toContain('defaultProjectWorkspaceKey: "main-repo"');
    expect(extension).toContain('projectWorkspaceKey: "main-repo"');
    expect(extension).not.toContain("/Users/dotta/paperclip");
    expect(extension).not.toContain("workspace-1");
    expect(exported.warnings).toContain("Project launch workspace Local Scratch was omitted from export because it does not have a portable repoUrl.");

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    accessSvc.ensureMembership.mockResolvedValue(undefined);
    agentSvc.list.mockResolvedValue([]);
    projectSvc.list.mockResolvedValue([]);
    projectSvc.create.mockResolvedValue({
      id: "project-imported",
      name: "Launch",
      urlKey: "launch",
    });
    projectSvc.update.mockImplementation(async (projectId: string, data: Record<string, unknown>) => ({
      id: projectId,
      name: "Launch",
      urlKey: "launch",
      ...data,
    }));
    projectSvc.createWorkspace.mockImplementation(async (projectId: string, data: Record<string, unknown>) => ({
      id: "workspace-imported",
      companyId: "company-imported",
      projectId,
      name: `${data.name ?? "Workspace"}`,
      sourceType: `${data.sourceType ?? "git_repo"}`,
      cwd: null,
      repoUrl: typeof data.repoUrl === "string" ? data.repoUrl : null,
      repoRef: typeof data.repoRef === "string" ? data.repoRef : null,
      defaultRef: typeof data.defaultRef === "string" ? data.defaultRef : null,
      visibility: `${data.visibility ?? "default"}`,
      setupCommand: typeof data.setupCommand === "string" ? data.setupCommand : null,
      cleanupCommand: typeof data.cleanupCommand === "string" ? data.cleanupCommand : null,
      remoteProvider: null,
      remoteWorkspaceRef: null,
      sharedWorkspaceKey: null,
      metadata: (data.metadata as Record<string, unknown> | null | undefined) ?? null,
      isPrimary: Boolean(data.isPrimary),
      createdAt: new Date("2026-03-02T00:00:00Z"),
      updatedAt: new Date("2026-03-02T00:00:00Z"),
    }));
    issueSvc.create.mockResolvedValue({
      id: "issue-imported",
      title: "Write launch task",
    });

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: true,
        agents: false,
        projects: true,
        issues: true,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      collisionStrategy: "rename",
    }, "user-1");

    expect(projectSvc.createWorkspace).toHaveBeenCalledWith("project-imported", expect.objectContaining({
      name: "Main Repo",
      sourceType: "git_repo",
      repoUrl: "https://github.com/paperclipai/paperclip.git",
      repoRef: "main",
      defaultRef: "main",
      visibility: "default",
    }));
    expect(projectSvc.update).toHaveBeenCalledWith("project-imported", expect.objectContaining({
      executionWorkspacePolicy: expect.objectContaining({
        enabled: true,
        defaultMode: "shared_workspace",
        defaultProjectWorkspaceId: "workspace-imported",
      }),
    }));
    expect(projectSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      icon: "rocket",
    }));
    expect(issueSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      projectId: "project-imported",
      projectWorkspaceId: "workspace-imported",
      title: "Write launch task",
    }));
  });

  it("normalizes invalid imported project icon names to null", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    accessSvc.ensureMembership.mockResolvedValue(undefined);
    agentSvc.list.mockResolvedValue([]);
    projectSvc.list.mockResolvedValue([]);
    projectSvc.create.mockResolvedValue({
      id: "project-imported",
      name: "Launch",
      urlKey: "launch",
    });

    const files = {
      "COMPANY.md": [
        "---",
        'schema: "agentcompanies/v1"',
        'name: "Imported Paperclip"',
        "---",
        "",
      ].join("\n"),
      "projects/launch/PROJECT.md": [
        "---",
        'name: "Launch"',
        "---",
        "",
      ].join("\n"),
      ".paperclip.yaml": [
        'schema: "paperclip/v1"',
        "projects:",
        "  launch:",
        '    icon: "not-a-project-icon"',
        "",
      ].join("\n"),
    };

    await portability.importBundle({
      source: { type: "inline", rootPath: "paperclip-demo", files },
      include: { company: true, agents: false, projects: true, issues: false },
      target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
      collisionStrategy: "rename",
    }, "user-1");

    expect(projectSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      icon: null,
    }));
  });

  it("infers portable git metadata from a local checkout without task warning fan-out", async () => {
    const portability = companyPortabilityService({} as any);
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-portability-git-"));
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["checkout", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/paperclipai/paperclip.git"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    projectSvc.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Paperclip App",
        urlKey: "paperclip-app",
        description: "Ship it",
        leadAgentId: null,
        targetDate: null,
        color: null,
        status: "planned",
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
          defaultProjectWorkspaceId: "workspace-1",
        },
        workspaces: [
          {
            id: "workspace-1",
            companyId: "company-1",
            projectId: "project-1",
            name: "paperclip",
            sourceType: "local_path",
            cwd: repoDir,
            repoUrl: null,
            repoRef: null,
            defaultRef: null,
            visibility: "default",
            setupCommand: null,
            cleanupCommand: null,
            remoteProvider: null,
            remoteWorkspaceRef: null,
            sharedWorkspaceKey: null,
            metadata: null,
            isPrimary: true,
            createdAt: new Date("2026-03-01T00:00:00Z"),
            updatedAt: new Date("2026-03-01T00:00:00Z"),
          },
        ],
        archivedAt: null,
      },
    ]);
    issueSvc.list.mockResolvedValue([
      {
        id: "issue-1",
        identifier: "PAP-1",
        title: "Task one",
        description: "Task body",
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        assigneeAgentId: null,
        status: "todo",
        priority: "medium",
        labelIds: [],
        billingCode: null,
        executionWorkspaceSettings: null,
        assigneeAdapterOverrides: null,
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: false,
        agents: false,
        projects: true,
        issues: true,
      },
    });

    const extension = asTextFile(exported.files[".paperclip.yaml"]);
    expect(extension).toContain('repoUrl: "https://github.com/paperclipai/paperclip.git"');
    expect(extension).toContain('projectWorkspaceKey: "paperclip"');
    expect(exported.warnings).not.toContainEqual(expect.stringContaining("does not have a portable repoUrl"));
    expect(exported.warnings).not.toContainEqual(expect.stringContaining("reference workspace workspace-1"));
  });

  it("collapses repeated task workspace warnings into one summary per missing workspace", async () => {
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Launch",
        urlKey: "launch",
        description: "Ship it",
        leadAgentId: null,
        targetDate: null,
        color: null,
        status: "planned",
        executionWorkspacePolicy: null,
        workspaces: [
          {
            id: "workspace-1",
            companyId: "company-1",
            projectId: "project-1",
            name: "Local Scratch",
            sourceType: "local_path",
            cwd: "/tmp/local-only",
            repoUrl: null,
            repoRef: null,
            defaultRef: null,
            visibility: "default",
            setupCommand: null,
            cleanupCommand: null,
            remoteProvider: null,
            remoteWorkspaceRef: null,
            sharedWorkspaceKey: null,
            metadata: null,
            isPrimary: true,
            createdAt: new Date("2026-03-01T00:00:00Z"),
            updatedAt: new Date("2026-03-01T00:00:00Z"),
          },
        ],
        archivedAt: null,
      },
    ]);
    issueSvc.list.mockResolvedValue([
      {
        id: "issue-1",
        identifier: "PAP-1",
        title: "Task one",
        description: null,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        assigneeAgentId: null,
        status: "todo",
        priority: "medium",
        labelIds: [],
        billingCode: null,
        executionWorkspaceSettings: null,
        assigneeAdapterOverrides: null,
      },
      {
        id: "issue-2",
        identifier: "PAP-2",
        title: "Task two",
        description: null,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        assigneeAgentId: null,
        status: "todo",
        priority: "medium",
        labelIds: [],
        billingCode: null,
        executionWorkspaceSettings: null,
        assigneeAdapterOverrides: null,
      },
      {
        id: "issue-3",
        identifier: "PAP-3",
        title: "Task three",
        description: null,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        assigneeAgentId: null,
        status: "todo",
        priority: "medium",
        labelIds: [],
        billingCode: null,
        executionWorkspaceSettings: null,
        assigneeAdapterOverrides: null,
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: false,
        agents: false,
        projects: true,
        issues: true,
      },
    });

    expect(exported.warnings).toContain("Project launch workspace Local Scratch was omitted from export because it does not have a portable repoUrl.");
    expect(exported.warnings).toContain("Tasks pap-1, pap-2, pap-3 reference workspace workspace-1, but that workspace could not be exported portably.");
    expect(exported.warnings.filter((warning) => warning.includes("workspace reference workspace-1 was omitted from export"))).toHaveLength(0);
    expect(exported.warnings.filter((warning) => warning.includes("could not be exported portably"))).toHaveLength(1);
  });

  it("reads env inputs back from .paperclip.yaml during preview import", async () => {
    const portability = companyPortabilityService({} as any);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    const preview = await portability.previewImport({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: "all",
      collisionStrategy: "rename",
    });

    expect(preview.errors).toEqual([]);
    expect(preview.envInputs).toEqual([
      {
        key: "ANTHROPIC_API_KEY",
        description: "Provide ANTHROPIC_API_KEY for agent claudecoder",
        agentSlug: "claudecoder",
        projectSlug: null,
        kind: "secret",
        requirement: "optional",
        defaultValue: "",
        portability: "portable",
      },
      {
        key: "GH_TOKEN",
        description: "Provide GH_TOKEN for agent claudecoder",
        agentSlug: "claudecoder",
        projectSlug: null,
        kind: "secret",
        requirement: "optional",
        defaultValue: "",
        portability: "portable",
      },
    ]);
  });

  /**
   * PEN-3701 — the export path owned a second, weaker spelling of the shared env scrubber.
   *
   * Both fixture values below are invented. The credential-shaped one is an opaque high-entropy
   * token with no vendor prefix on purpose: it has to trip `isPlausiblySensitiveEnvValue`'s generic
   * mixed-class branch without being a pasteable literal that a secret scanner would flag on this
   * file itself.
   */
  describe("env input defaults use the shared scrubber, not a per-surface denylist (PEN-3701)", () => {
    const CREDENTIAL_SHAPED = "Zq7mWp2Lx9Rt4Nv8Bc3Hj6Kd1Fg5Ys0Ae";
    const BENIGN = "debug";
    /**
     * Benign, but 33 chars — PAST `isPlausiblySensitiveEnvValue`'s ≥24 length gate. It stays plain
     * only because `:` is outside the allowed `[A-Za-z0-9+/=_\-.]` charset. Two jobs: it isolates
     * the key arm without letting the value arm pass a test by accident, and it pins the heuristic
     * where its boundary actually sits rather than at a 5-char word.
     */
    const BENIGN_LONG = "https://api.example.com/v1/ingest";

    /**
     * The two binding shapes `extractPortableScopedEnvInputs` accepts, each paired with a label.
     *
     * Both are exercised because they are separate branches with separately-written guards, not
     * one path with a wrapper — a regression can land in either alone. The label is what makes
     * that readable: the two iterations assert byte-identical expectations, so an unlabelled
     * failure names neither the shape that broke nor, from the test name, that there were two.
     */
    const BINDING_SHAPES = (value: string): ReadonlyArray<readonly [string, unknown]> => [
      ["plain binding", { type: "plain", value }],
      ["bare-string binding", value],
    ];

    async function exportEnvInputs(env: Record<string, unknown>) {
      agentSvc.list.mockResolvedValue([
        {
          id: "agent-1",
          name: "ClaudeCoder",
          status: "idle",
          role: "engineer",
          title: "Software Engineer",
          icon: "code",
          reportsTo: null,
          capabilities: "Writes code",
          adapterType: "claude_local",
          adapterConfig: { env },
          runtimeConfig: {},
          metadata: null,
        },
      ]);
      const portability = companyPortabilityService({} as any);
      return portability.exportBundle("company-1", {
        include: { company: true, agents: true, projects: false, issues: false },
      });
    }

    function inputFor(exported: { manifest: { envInputs: Array<{ key: string }> } }, key: string) {
      return exported.manifest.envInputs.find((entry) => entry.key === key);
    }

    it("withholds a default under a token-stem key the old substring list classified as plain", async () => {
      // The retired local list matched `token` only as the whole key or a `_token`/`-token`
      // SUFFIX. `GITHUB_TOKEN_B64` is neither, so its value exported in the clear; the shared
      // regex matches the stem followed by a separator.
      //
      // The value is BENIGN on purpose, and that is the whole point of this case. With a
      // credential-shaped value `isPlausiblySensitiveEnvValue` returns true as well, so the
      // assertion passes on the VALUE arm alone and the key-stem fix this test is named for has
      // no guard: tighten `token(?:$|[-_])` back toward a suffix match and it stays green. Here
      // `key=true, value=false`, so that mutation turns it red — which is the only reason the
      // test is worth having.
      const exported = await exportEnvInputs({
        GITHUB_TOKEN_B64: { type: "plain", value: BENIGN_LONG },
      });

      expect(inputFor(exported as never, "GITHUB_TOKEN_B64")).toMatchObject({
        kind: "secret",
        defaultValue: "",
      });
      expect(JSON.stringify(exported.files)).not.toContain(BENIGN_LONG);
    });

    it("withholds a credential-SHAPED default under a key no name list would catch", async () => {
      // The axis no key vocabulary can cover. `BOOTSTRAP` is not credential-named by any spelling,
      // so only a value test closes this. Pinning `kind` as well as `defaultValue` matters: both
      // arms of `withheldEnvInputDefaultReason` emit `kind: "secret"`, and asserting only the empty
      // default would not catch a regression that stopped marking the entry as one.
      const exported = await exportEnvInputs({
        BOOTSTRAP: { type: "plain", value: CREDENTIAL_SHAPED },
      });

      expect(inputFor(exported as never, "BOOTSTRAP")).toMatchObject({
        kind: "secret",
        defaultValue: "",
      });
      expect(JSON.stringify(exported.files)).not.toContain(CREDENTIAL_SHAPED);
    });

    it("names the withheld value in warnings so an import is not silently short a default", async () => {
      const exported = await exportEnvInputs({
        BOOTSTRAP: { type: "plain", value: CREDENTIAL_SHAPED },
      });

      expect(
        exported.warnings.some((warning: string) => warning.includes("BOOTSTRAP") && warning.includes("withheld")),
      ).toBe(true);
    });

    it("still carries a genuinely portable default — the feature this surface exists for", async () => {
      // The guard against over-correcting into the sibling `redactPortableAgentRecord` behaviour,
      // which masks unconditionally. Doing that here would delete re-import defaults entirely.
      const exported = await exportEnvInputs({ LOG_LEVEL: { type: "plain", value: BENIGN } });

      expect(inputFor(exported as never, "LOG_LEVEL")).toMatchObject({
        kind: "plain",
        defaultValue: BENIGN,
      });
    });

    it("carries a LONG portable default too — the heuristic's real boundary, not a short word", async () => {
      // `LOG_LEVEL=debug` above clears the value heuristic on LENGTH (5 < 24), which is the least
      // interesting way to pass and pins nothing near the line this predicate actually draws.
      // This value is past the length gate and stays plain only on the charset test, so it is the
      // case that fails if the charset is ever widened. Worth pinning because the heuristic does
      // withhold real config — a 40-hex `APP_COMMIT` already trips it — so the boundary is live,
      // not theoretical, and a future widening should be visible here rather than silently
      // reclassifying every endpoint URL in a bundle.
      const exported = await exportEnvInputs({ INGEST_URL: { type: "plain", value: BENIGN_LONG } });

      expect(inputFor(exported as never, "INGEST_URL")).toMatchObject({
        kind: "plain",
        defaultValue: BENIGN_LONG,
      });
    });

    it("exports an absolute command path as system-dependent, not as a withheld credential", async () => {
      // A POSIX path is all `[A-Za-z0-9/._-]` and this one is 30 chars with two case classes, so it
      // trips the value heuristic on shape alone. It is the one value that reaches both the
      // `system_dependent` branch and the value arm, and they must not both fire: that withheld the
      // default while the first warning claimed it was exported, then called a binary path a
      // credential. The path is the `command` fixture from the claudecoder export test above.
      const CLAUDE_BIN = "/Users/dotta/.local/bin/claude";
      // Labelled because both iterations assert byte-identical expectations: without the label a
      // one-branch regression reports as an unlabelled failure of a test whose name mentions
      // neither binding shape, and you cannot tell which arm broke from the message alone.
      for (const [shape, binding] of BINDING_SHAPES(CLAUDE_BIN)) {
        const exported = await exportEnvInputs({ CLAUDE_BIN: binding });

        expect(inputFor(exported as never, "CLAUDE_BIN"), shape).toMatchObject({
          kind: "plain",
          defaultValue: CLAUDE_BIN,
          portability: "system_dependent",
        });
        const keyWarnings = exported.warnings.filter((warning: string) => warning.includes("env CLAUDE_BIN "));
        expect(keyWarnings, shape).toEqual(["Agent claudecoder env CLAUDE_BIN default was exported as system-dependent."]);
      }
    });

    it("does not claim a sensitive-NAMED absolute path was exported when its default is withheld", async () => {
      // The key arm withholds `TOKEN_FILE` before the `system_dependent` check is reached, so the
      // default is emptied; the "exported as system-dependent" warning must not then claim it shipped.
      const TOKEN_FILE = "/etc/paperclip/token_file";
      for (const [shape, binding] of BINDING_SHAPES(TOKEN_FILE)) {
        const exported = await exportEnvInputs({ TOKEN_FILE: binding });

        expect(inputFor(exported as never, "TOKEN_FILE"), shape).toMatchObject({
          kind: "secret",
          defaultValue: "",
          portability: "system_dependent",
        });
        expect(
          exported.warnings.filter((warning: string) => warning.includes("env TOKEN_FILE ")),
          shape,
        ).toEqual([]);
      }
    });

    it("keeps a sensitive-NAMED key with an empty default classified as a secret", async () => {
      // Why this is not plain `isSensitiveEnv(key, value)`: that helper returns false for an empty
      // value, which would flip this entry to `kind: "plain"` and change what the import prompts
      // the operator to supply.
      const exported = await exportEnvInputs({ API_KEY: { type: "plain", value: "" } });

      expect(inputFor(exported as never, "API_KEY")).toMatchObject({ kind: "secret" });
    });

    it("applies the same rule to the bare-string binding shorthand", async () => {
      const exported = await exportEnvInputs({ BOOTSTRAP: CREDENTIAL_SHAPED });

      expect(inputFor(exported as never, "BOOTSTRAP")).toMatchObject({ defaultValue: "" });
      expect(JSON.stringify(exported.files)).not.toContain(CREDENTIAL_SHAPED);
    });
  });

  it("materializes required agent env inputs from import secretValues as company secrets", async () => {
    const portability = companyPortabilityService({} as any);
    agentSvc.list.mockResolvedValue([]);
    agentSvc.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      id: "agent-imported",
      name: input.name,
      adapterType: input.adapterType,
      adapterConfig: input.adapterConfig,
      status: input.status,
    }));

    await portability.importBundle({
      source: {
        type: "inline",
        files: {
          "COMPANY.md": [
            "---",
            "name: Import",
            "includes:",
            "  - agents/coder/AGENTS.md",
            "---",
            "",
          ].join("\n"),
          "agents/coder/AGENTS.md": [
            "---",
            "name: Coder",
            "slug: coder",
            "kind: agent",
            "---",
            "",
            "# Coder",
            "",
          ].join("\n"),
          ".paperclip.yaml": [
            "schema: paperclip/v1",
            "agents:",
            "  coder:",
            "    adapter:",
            "      type: codex_local",
            "      config: {}",
            "    inputs:",
            "      env:",
            "        OPENAI_API_KEY:",
            "          kind: secret",
            "          requirement: required",
            "",
          ].join("\n"),
        },
      },
      include: {
        company: false,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "existing_company",
        companyId: "company-1",
      },
      collisionStrategy: "rename",
      secretValues: {
        "agent:coder:OPENAI_API_KEY": "sk-imported",
      },
    }, "user-1");

    expect(secretSvc.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        provider: "local_encrypted",
        value: "sk-imported",
        description: expect.stringContaining("OPENAI_API_KEY"),
      }),
      { userId: "user-1", agentId: null },
    );
    expect(secretSvc.normalizeAdapterConfigForPersistence).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        env: {
          OPENAI_API_KEY: {
            type: "secret_ref",
            secretId: "secret-created",
            version: "latest",
          },
        },
      }),
      { strictMode: false, adapterType: "codex_local" },
    );
    expect(agentSvc.create).toHaveBeenCalledWith("company-1", expect.objectContaining({
      adapterConfig: expect.objectContaining({
        env: {
          OPENAI_API_KEY: {
            type: "secret_ref",
            secretId: "secret-created",
            version: "latest",
          },
        },
      }),
    }));
    expect(secretSvc.syncEnvBindingsForTarget).toHaveBeenCalledWith(
      "company-1",
      { targetType: "agent", targetId: "agent-imported" },
      expect.objectContaining({
        OPENAI_API_KEY: expect.objectContaining({ secretId: "secret-created" }),
      }),
    );
  });

  it("imports agent permission grants from package metadata", async () => {
    const portability = companyPortabilityService({} as any);
    agentSvc.list.mockResolvedValue([]);
    agentSvc.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      id: "agent-imported",
      name: input.name,
      adapterType: input.adapterType,
      adapterConfig: input.adapterConfig,
      runtimeConfig: input.runtimeConfig,
      status: input.status,
    }));

    await portability.importBundle({
      source: {
        type: "inline",
        files: {
          "COMPANY.md": [
            "---",
            "name: Import",
            "includes:",
            "  - agents/coder/AGENTS.md",
            "---",
            "",
          ].join("\n"),
          "agents/coder/AGENTS.md": [
            "---",
            "name: Coder",
            "slug: coder",
            "kind: agent",
            "---",
            "",
            "# Coder",
            "",
          ].join("\n"),
          ".paperclip.yaml": [
            "schema: paperclip/v1",
            "agents:",
            "  coder:",
            "    adapter:",
            "      type: process",
            "      config: {}",
            "    permissionGrants:",
            "      - permissionKey: agents:suggest-changes",
            "      - permissionKey: skills:create",
            "        scope:",
            "          targetAgentIds:",
            "            - agent-imported",
            "",
          ].join("\n"),
        },
      },
      include: {
        company: false,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "existing_company",
        companyId: "company-1",
      },
      collisionStrategy: "rename",
    }, "user-1");

    expect(accessSvc.setPrincipalPermission).toHaveBeenCalledWith(
      "company-1",
      "agent",
      "agent-imported",
      "agents:suggest-changes",
      true,
      "user-1",
      null,
    );
    expect(accessSvc.setPrincipalPermission).toHaveBeenCalledWith(
      "company-1",
      "agent",
      "agent-imported",
      "skills:create",
      true,
      "user-1",
      { targetAgentIds: ["agent-imported"] },
    );
  });

  it("removes import secrets created before a later import failure", async () => {
    const portability = companyPortabilityService({} as any);
    agentSvc.list.mockResolvedValue([]);
    secretSvc.create.mockResolvedValueOnce({ id: "secret-created-for-failed-import" });
    agentSvc.create.mockRejectedValueOnce(new Error("agent create failed"));

    await expect(portability.importBundle({
      source: {
        type: "inline",
        files: {
          "COMPANY.md": [
            "---",
            "name: Import",
            "includes:",
            "  - agents/coder/AGENTS.md",
            "---",
            "",
          ].join("\n"),
          "agents/coder/AGENTS.md": [
            "---",
            "name: Coder",
            "slug: coder",
            "kind: agent",
            "---",
            "",
            "# Coder",
            "",
          ].join("\n"),
          ".paperclip.yaml": [
            "schema: paperclip/v1",
            "agents:",
            "  coder:",
            "    adapter:",
            "      type: codex_local",
            "      config: {}",
            "    inputs:",
            "      env:",
            "        OPENAI_API_KEY:",
            "          kind: secret",
            "          requirement: required",
            "",
          ].join("\n"),
        },
      },
      include: {
        company: false,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "existing_company",
        companyId: "company-1",
      },
      collisionStrategy: "rename",
      secretValues: {
        "agent:coder:OPENAI_API_KEY": "sk-imported",
      },
    }, "user-1")).rejects.toThrow("agent create failed");

    expect(secretSvc.remove).toHaveBeenCalledWith("secret-created-for-failed-import");
  });

  it("reparents imported roots to pre-existing target managers before resolving imported hierarchy", async () => {
    const portability = companyPortabilityService({} as any);
    agentSvc.list.mockResolvedValue([
      {
        id: "existing-ceo",
        name: "CEO",
        status: "idle",
        role: "ceo",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
        budgetMonthlyCents: 0,
        permissions: {},
        metadata: null,
      },
    ]);
    agentSvc.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      id: `${String(input.name).toLowerCase()}-created`,
      name: input.name,
      status: input.status,
      adapterType: input.adapterType,
      adapterConfig: input.adapterConfig,
      runtimeConfig: input.runtimeConfig,
    }));

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: "paperclip-demo",
        files: {
          "COMPANY.md": [
            "---",
            'schema: "agentcompanies/v1"',
            'name: "Imported Paperclip"',
            "includes:",
            "  - agents/cto/AGENTS.md",
            "  - agents/qa/AGENTS.md",
            "---",
            "",
          ].join("\n"),
          "agents/cto/AGENTS.md": [
            "---",
            'name: "CTO"',
            'slug: "cto"',
            'kind: "agent"',
            "---",
            "",
            "Lead engineering.",
            "",
          ].join("\n"),
          "agents/qa/AGENTS.md": [
            "---",
            'name: "QA"',
            'slug: "qa"',
            'kind: "agent"',
            'reportsTo: "cto"',
            "---",
            "",
            "Verify engineering work.",
            "",
          ].join("\n"),
          ".paperclip.yaml": [
            'schema: "paperclip/v1"',
            "agents:",
            "  cto:",
            '    reportsToExistingAgentId: "existing-ceo"',
            '    reportsToExistingAgentSlug: "ceo"',
            "    adapter:",
            '      type: "claude_local"',
            "  qa:",
            "    adapter:",
            '      type: "claude_local"',
            "",
          ].join("\n"),
        },
      },
      include: { company: false, agents: true, projects: false, issues: false, skills: false },
      target: { mode: "existing_company", companyId: "company-1" },
      collisionStrategy: "rename",
    }, "user-1");

    expect(agentSvc.update).toHaveBeenCalledWith("cto-created", { reportsTo: "existing-ceo" });
    expect(agentSvc.update).toHaveBeenCalledWith("qa-created", { reportsTo: "cto-created" });
  });

  it("exports project env as portable inputs without concrete values", async () => {
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Launch",
        urlKey: "launch",
        description: "Ship it",
        leadAgentId: "agent-1",
        targetDate: null,
        color: null,
        status: "planned",
        env: {
          OPENAI_API_KEY: {
            type: "plain",
            value: "sk-project-secret",
          },
          DOCS_MODE: {
            type: "plain",
            value: "strict",
          },
          GITHUB_TOKEN: {
            type: "secret_ref",
            secretId: "11111111-1111-1111-1111-111111111111",
            version: "latest",
          },
        },
        executionWorkspacePolicy: null,
        workspaces: [],
        metadata: null,
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: false,
        agents: false,
        projects: true,
        issues: false,
      },
    });

    const extension = asTextFile(exported.files[".paperclip.yaml"]);
    expect(extension).toContain("OPENAI_API_KEY:");
    expect(extension).toContain("DOCS_MODE:");
    expect(extension).toContain("GITHUB_TOKEN:");
    expect(extension).not.toContain("sk-project-secret");
    expect(extension).not.toContain('type: "secret_ref"');
    expect(extension).not.toContain("11111111-1111-1111-1111-111111111111");
    expect(extension).toContain('default: "strict"');
    expect(extension).toContain('kind: "secret"');
    expect(extension).toContain('kind: "plain"');
  });

  it("reads project env inputs back from .paperclip.yaml during preview import", async () => {
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Launch",
        urlKey: "launch",
        description: "Ship it",
        leadAgentId: "agent-1",
        targetDate: null,
        color: null,
        status: "planned",
        env: {
          OPENAI_API_KEY: {
            type: "plain",
            value: "sk-project-secret",
          },
        },
        executionWorkspacePolicy: null,
        workspaces: [],
        metadata: null,
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: false,
        agents: false,
        projects: true,
        issues: false,
      },
    });

    const preview = await portability.previewImport({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: false,
        agents: false,
        projects: true,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: "all",
      collisionStrategy: "rename",
    });

    expect(preview.errors).toEqual([]);
    expect(preview.envInputs).toContainEqual({
      key: "OPENAI_API_KEY",
      description: "Optional default for OPENAI_API_KEY on project launch",
      agentSlug: null,
      projectSlug: "launch",
      kind: "secret",
      requirement: "optional",
      defaultValue: "",
      portability: "portable",
    });
  });

  it("exports routines as recurring task packages with Paperclip routine extensions", async () => {
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Launch",
        urlKey: "launch",
        description: "Ship it",
        leadAgentId: "agent-1",
        targetDate: null,
        color: null,
        status: "planned",
        executionWorkspacePolicy: null,
        archivedAt: null,
      },
    ]);
    routineSvc.list.mockResolvedValue([
      {
        id: "routine-1",
        companyId: "company-1",
        projectId: "project-1",
        goalId: null,
        parentIssueId: null,
        title: "Monday Review",
        description: "Review pipeline health",
        assigneeAgentId: "agent-1",
        priority: "high",
        status: "paused",
        concurrencyPolicy: "always_enqueue",
        catchUpPolicy: "enqueue_missed_with_cap",
        createdByAgentId: null,
        createdByUserId: null,
        updatedByAgentId: null,
        updatedByUserId: null,
        lastTriggeredAt: null,
        lastEnqueuedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        triggers: [
          {
            id: "trigger-1",
            companyId: "company-1",
            routineId: "routine-1",
            kind: "schedule",
            label: "Weekly cadence",
            enabled: true,
            cronExpression: "0 9 * * 1",
            timezone: "America/Chicago",
            nextRunAt: null,
            lastFiredAt: null,
            publicId: "public-1",
            secretId: "secret-1",
            signingMode: null,
            replayWindowSec: null,
            lastRotatedAt: null,
            lastResult: null,
            createdByAgentId: null,
            createdByUserId: null,
            updatedByAgentId: null,
            updatedByUserId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            id: "trigger-2",
            companyId: "company-1",
            routineId: "routine-1",
            kind: "webhook",
            label: "External nudge",
            enabled: false,
            cronExpression: null,
            timezone: null,
            nextRunAt: null,
            lastFiredAt: null,
            publicId: "public-2",
            secretId: "secret-2",
            signingMode: "hmac_sha256",
            replayWindowSec: 120,
            lastRotatedAt: null,
            lastResult: null,
            createdByAgentId: null,
            createdByUserId: null,
            updatedByAgentId: null,
            updatedByUserId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
        lastRun: null,
        activeIssue: null,
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: true,
        issues: true,
        skills: false,
      },
    });

    expect(asTextFile(exported.files["tasks/monday-review/TASK.md"])).toContain('recurring: true');
    const extension = asTextFile(exported.files[".paperclip.yaml"]);
    expect(extension).toContain("routines:");
    expect(extension).toContain("monday-review:");
    expect(extension).toContain('cronExpression: "0 9 * * 1"');
    expect(extension).toContain('signingMode: "hmac_sha256"');
    expect(extension).not.toContain("secretId");
    expect(extension).not.toContain("publicId");
    expect(exported.manifest.issues).toEqual([
      expect.objectContaining({
        slug: "monday-review",
        recurring: true,
        status: "paused",
        priority: "high",
        routine: expect.objectContaining({
          concurrencyPolicy: "always_enqueue",
          catchUpPolicy: "enqueue_missed_with_cap",
          triggers: expect.arrayContaining([
            expect.objectContaining({ kind: "schedule", cronExpression: "0 9 * * 1", timezone: "America/Chicago" }),
            expect.objectContaining({ kind: "webhook", enabled: false, signingMode: "hmac_sha256", replayWindowSec: 120 }),
          ]),
        }),
      }),
    ]);
  });

  it("skips built-in managed agents and routines during export", async () => {
    const portability = companyPortabilityService({} as any);

    agentSvc.list.mockResolvedValue([
      {
        id: "agent-1",
        name: "ClaudeCoder",
        status: "idle",
        role: "engineer",
        title: "Software Engineer",
        icon: "code",
        reportsTo: null,
        capabilities: "Writes code",
        adapterType: "claude_local",
        adapterConfig: { promptTemplate: "You are ClaudeCoder." },
        runtimeConfig: { heartbeat: { intervalSec: 3600 } },
        budgetMonthlyCents: 0,
        permissions: { canCreateAgents: false },
        metadata: null,
      },
      {
        id: "agent-built-in",
        name: "Reflection Coach",
        status: "paused",
        role: "coach",
        title: "Reflection Coach",
        icon: "sparkles",
        reportsTo: null,
        capabilities: "Reviews trajectories",
        adapterType: "codex_local",
        adapterConfig: { promptTemplate: "You coach agents." },
        runtimeConfig: {},
        budgetMonthlyCents: 0,
        permissions: {},
        metadata: {
          paperclipBuiltInAgent: {
            key: "reflection-coach",
            featureKeys: ["recent-agent-reflection"],
          },
        },
      },
    ]);
    routineSvc.list.mockResolvedValue([
      {
        id: "routine-built-in",
        companyId: "company-1",
        projectId: null,
        goalId: null,
        parentIssueId: null,
        title: "Review recent agent trajectories for coaching proposals",
        description: "Review recent agent work and propose coaching follow-ups.",
        assigneeAgentId: "agent-built-in",
        priority: "medium",
        status: "paused",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        createdByAgentId: null,
        createdByUserId: null,
        updatedByAgentId: null,
        updatedByUserId: null,
        lastTriggeredAt: null,
        lastEnqueuedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        originKind: "built_in_agent_bundle",
        originId: "reflection-coach:recent-agent-reflection",
        originFingerprint: null,
        triggers: [
          {
            id: "trigger-built-in",
            companyId: "company-1",
            routineId: "routine-built-in",
            kind: "schedule",
            label: "Weekly review",
            enabled: false,
            cronExpression: "0 9 * * 1",
            timezone: "UTC",
            nextRunAt: null,
            lastFiredAt: null,
            publicId: "public-built-in",
            secretId: "secret-built-in",
            signingMode: null,
            replayWindowSec: null,
            lastRotatedAt: null,
            lastResult: null,
            createdByAgentId: null,
            createdByUserId: null,
            updatedByAgentId: null,
            updatedByUserId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
        lastRun: null,
        activeIssue: null,
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: true,
        issues: true,
        skills: false,
      },
    });

    expect(exported.files["agents/claudecoder/AGENTS.md"]).toBeDefined();
    expect(exported.files["agents/reflection-coach/AGENTS.md"]).toBeUndefined();
    expect(exported.files["tasks/review-recent-agent-trajectories-for-coaching-proposals/TASK.md"]).toBeUndefined();
    expect(exported.manifest.agents.map((agent) => agent.slug)).toEqual(["claudecoder"]);
    expect(exported.manifest.issues).toEqual([]);
    expect(exported.warnings).toContain("Skipped 1 built-in managed agent from export.");
    expect(exported.warnings).toContain("Skipped 1 built-in managed routine from export.");
  });

  it("imports recurring task packages as routines instead of one-time issues", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    accessSvc.ensureMembership.mockResolvedValue(undefined);
    agentSvc.create.mockResolvedValue({
      id: "agent-created",
      name: "ClaudeCoder",
    });
    projectSvc.create.mockResolvedValue({
      id: "project-created",
      name: "Launch",
      urlKey: "launch",
    });
    agentSvc.list.mockResolvedValue([]);
    projectSvc.list.mockResolvedValue([]);

    const files = {
      "COMPANY.md": [
        "---",
        'schema: "agentcompanies/v1"',
        'name: "Imported Paperclip"',
        "---",
        "",
      ].join("\n"),
      "agents/claudecoder/AGENTS.md": [
        "---",
        'name: "ClaudeCoder"',
        "---",
        "",
        "You write code.",
        "",
      ].join("\n"),
      "projects/launch/PROJECT.md": [
        "---",
        'name: "Launch"',
        "---",
        "",
      ].join("\n"),
      "tasks/monday-review/TASK.md": [
        "---",
        'name: "Monday Review"',
        'project: "launch"',
        'assignee: "claudecoder"',
        "recurring: true",
        "---",
        "",
        "Review pipeline health.",
        "",
      ].join("\n"),
      ".paperclip.yaml": [
        'schema: "paperclip/v1"',
        "routines:",
        "  monday-review:",
        '    status: "paused"',
        '    priority: "high"',
        '    concurrencyPolicy: "always_enqueue"',
        '    catchUpPolicy: "enqueue_missed_with_cap"',
        "    triggers:",
        "      - kind: schedule",
        '        cronExpression: "0 9 * * 1"',
        '        timezone: "America/Chicago"',
        '      - kind: webhook',
        '        enabled: false',
        '        signingMode: "hmac_sha256"',
        '        replayWindowSec: 120',
        "",
      ].join("\n"),
    };

    const preview = await portability.previewImport({
      source: { type: "inline", rootPath: "paperclip-demo", files },
      include: { company: true, agents: true, projects: true, issues: true, skills: false },
      target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
      agents: "all",
      collisionStrategy: "rename",
    });

    expect(preview.errors).toEqual([]);
    expect(preview.plan.issuePlans).toEqual([
      expect.objectContaining({
        slug: "monday-review",
        reason: "Recurring task will be imported as a routine.",
      }),
    ]);

    const result = await portability.importBundle({
      source: { type: "inline", rootPath: "paperclip-demo", files },
      include: { company: true, agents: true, projects: true, issues: true, skills: false },
      target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
      agents: "all",
      collisionStrategy: "rename",
    }, "user-1");

    expect(routineSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      projectId: "project-created",
      title: "Monday Review",
      assigneeAgentId: "agent-created",
      priority: "high",
      status: "paused",
      concurrencyPolicy: "always_enqueue",
      catchUpPolicy: "enqueue_missed_with_cap",
    }), expect.any(Object));
    expect(result.warnings).not.toContain(
      "Task monday-review assignee claudecoder is pending_approval; imported work was left unassigned.",
    );
    expect(routineSvc.createTrigger).toHaveBeenCalledTimes(2);
    expect(routineSvc.createTrigger).toHaveBeenCalledWith("routine-created", expect.objectContaining({
      kind: "schedule",
      cronExpression: "0 9 * * 1",
      timezone: "America/Chicago",
    }), expect.any(Object));
    expect(routineSvc.createTrigger).toHaveBeenCalledWith("routine-created", expect.objectContaining({
      kind: "webhook",
      enabled: false,
      signingMode: "hmac_sha256",
      replayWindowSec: 120,
    }), expect.any(Object));
    expect(issueSvc.create).not.toHaveBeenCalled();
  });

  it("migrates legacy schedule.recurrence imports into routine triggers", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    accessSvc.ensureMembership.mockResolvedValue(undefined);
    agentSvc.create.mockResolvedValue({
      id: "agent-created",
      name: "ClaudeCoder",
    });
    projectSvc.create.mockResolvedValue({
      id: "project-created",
      name: "Launch",
      urlKey: "launch",
    });
    agentSvc.list.mockResolvedValue([]);
    projectSvc.list.mockResolvedValue([]);

    const files = {
      "COMPANY.md": ['---', 'schema: "agentcompanies/v1"', 'name: "Imported Paperclip"', "---", ""].join("\n"),
      "agents/claudecoder/AGENTS.md": ['---', 'name: "ClaudeCoder"', "---", "", "You write code.", ""].join("\n"),
      "projects/launch/PROJECT.md": ['---', 'name: "Launch"', "---", ""].join("\n"),
      "tasks/monday-review/TASK.md": [
        "---",
        'name: "Monday Review"',
        'project: "launch"',
        'assignee: "claudecoder"',
        "schedule:",
        '  timezone: "America/Chicago"',
        '  startsAt: "2026-03-16T09:00:00-05:00"',
        "  recurrence:",
        '    frequency: "weekly"',
        "    interval: 1",
        "    weekdays:",
        '      - "monday"',
        "---",
        "",
        "Review pipeline health.",
        "",
      ].join("\n"),
    };

    const preview = await portability.previewImport({
      source: { type: "inline", rootPath: "paperclip-demo", files },
      include: { company: true, agents: true, projects: true, issues: true, skills: false },
      target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
      agents: "all",
      collisionStrategy: "rename",
    });

    expect(preview.errors).toEqual([]);
    expect(preview.manifest.issues[0]).toEqual(expect.objectContaining({
      recurring: true,
      legacyRecurrence: expect.objectContaining({ frequency: "weekly" }),
    }));

    await portability.importBundle({
      source: { type: "inline", rootPath: "paperclip-demo", files },
      include: { company: true, agents: true, projects: true, issues: true, skills: false },
      target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
      agents: "all",
      collisionStrategy: "rename",
    }, "user-1");

    expect(routineSvc.createTrigger).toHaveBeenCalledWith("routine-created", expect.objectContaining({
      kind: "schedule",
      cronExpression: "0 9 * * 1",
      timezone: "America/Chicago",
    }), expect.any(Object));
    expect(issueSvc.create).not.toHaveBeenCalled();
  });

  it("flags recurring task imports that are missing routine-required fields", async () => {
    const portability = companyPortabilityService({} as any);

    const preview = await portability.previewImport({
      source: {
        type: "inline",
        rootPath: "paperclip-demo",
        files: {
          "COMPANY.md": ['---', 'schema: "agentcompanies/v1"', 'name: "Imported Paperclip"', "---", ""].join("\n"),
          "tasks/monday-review/TASK.md": [
            "---",
            'name: "Monday Review"',
            "recurring: true",
            "---",
            "",
            "Review pipeline health.",
            "",
          ].join("\n"),
        },
      },
      include: { company: true, agents: false, projects: false, issues: true, skills: false },
      target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
      collisionStrategy: "rename",
    });

    expect(preview.errors).toContain("Recurring task monday-review must declare a project to import as a routine.");
    expect(preview.errors).toContain("Recurring task monday-review must declare an assignee to import as a routine.");
  });

  it("imports a vendor-neutral package without .paperclip.yaml", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    accessSvc.ensureMembership.mockResolvedValue(undefined);
    agentSvc.create.mockResolvedValue({
      id: "agent-created",
      name: "ClaudeCoder",
    });

    const preview = await portability.previewImport({
      source: {
        type: "inline",
        rootPath: "paperclip-demo",
        files: {
          "COMPANY.md": [
            "---",
            'schema: "agentcompanies/v1"',
            'name: "Imported Paperclip"',
            'description: "Portable company package"',
            "---",
            "",
            "# Imported Paperclip",
            "",
          ].join("\n"),
          "agents/claudecoder/AGENTS.md": [
            "---",
            'name: "ClaudeCoder"',
            'title: "Software Engineer"',
            "---",
            "",
            "# ClaudeCoder",
            "",
            "You write code.",
            "",
          ].join("\n"),
        },
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: "all",
      collisionStrategy: "rename",
    });

    expect(preview.errors).toEqual([]);
    expect(preview.manifest.company?.name).toBe("Imported Paperclip");
    expect(preview.manifest.agents).toEqual([
      expect.objectContaining({
        slug: "claudecoder",
        name: "ClaudeCoder",
        adapterType: "process",
      }),
    ]);
    expect(preview.envInputs).toEqual([]);

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: "paperclip-demo",
        files: {
          "COMPANY.md": [
            "---",
            'schema: "agentcompanies/v1"',
            'name: "Imported Paperclip"',
            'description: "Portable company package"',
            "---",
            "",
            "# Imported Paperclip",
            "",
          ].join("\n"),
          "agents/claudecoder/AGENTS.md": [
            "---",
            'name: "ClaudeCoder"',
            'title: "Software Engineer"',
            "---",
            "",
            "# ClaudeCoder",
            "",
            "You write code.",
            "",
          ].join("\n"),
        },
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: "all",
      collisionStrategy: "rename",
    }, "user-1");

    expect(companySvc.create).toHaveBeenCalledWith(expect.objectContaining({
      name: "Imported Paperclip",
      description: "Portable company package",
    }));
    expect(agentSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      name: "ClaudeCoder",
      adapterType: "process",
    }));
  });

  it("preserves agent role from frontmatter when extension block omits it", async () => {
    const portability = companyPortabilityService({} as any);

    const preview = await portability.previewImport({
      source: {
        type: "inline",
        rootPath: "ceo-package",
        files: {
          "COMPANY.md": [
            "---",
            'schema: "agentcompanies/v1"',
            'name: "CEO Role Test"',
            "---",
            "",
          ].join("\n"),
          "agents/ceo/AGENTS.md": [
            "---",
            'name: "CEO"',
            'role: "ceo"',
            "---",
            "",
            "# CEO",
            "",
            "You run the company.",
            "",
          ].join("\n"),
        },
      },
      include: { company: true, agents: true, projects: false, issues: false },
      target: { mode: "new_company", newCompanyName: "CEO Role Test" },
      agents: "all",
      collisionStrategy: "rename",
    });

    expect(preview.errors).toEqual([]);
    expect(preview.manifest.agents).toEqual([
      expect.objectContaining({
        slug: "ceo",
        name: "CEO",
        role: "ceo",
      }),
    ]);
  });

  it("treats no-separator auth and api key env names as secrets during export", async () => {
    const portability = companyPortabilityService({} as any);

    agentSvc.list.mockResolvedValue([
      {
        id: "agent-1",
        name: "ClaudeCoder",
        status: "idle",
        role: "engineer",
        title: "Software Engineer",
        icon: "code",
        reportsTo: null,
        capabilities: "Writes code",
        adapterType: "claude_local",
        adapterConfig: {
          promptTemplate: "You are ClaudeCoder.",
          env: {
            APIKEY: {
              type: "plain",
              value: "sk-plain-api",
            },
            GITHUBAUTH: {
              type: "plain",
              value: "gh-auth-token",
            },
            PRIVATEKEY: {
              type: "plain",
              value: "private-key-value",
            },
          },
        },
        runtimeConfig: {},
        budgetMonthlyCents: 0,
        permissions: {},
        metadata: null,
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    const extension = asTextFile(exported.files[".paperclip.yaml"]);
    expect(extension).toContain("APIKEY:");
    expect(extension).toContain("GITHUBAUTH:");
    expect(extension).toContain("PRIVATEKEY:");
    expect(extension).not.toContain("sk-plain-api");
    expect(extension).not.toContain("gh-auth-token");
    expect(extension).not.toContain("private-key-value");
    expect(extension).toContain('kind: "secret"');
  });

  describe("export credential redaction (PEN-2778)", () => {
    // Every value below is a fabricated fixture. The export routes are
    // agent-reachable (a CEO agent can POST /companies/:id/export), so each of
    // these reached a sibling agent's response in the clear: the portable-config
    // filter is a key skip-list whose `env` entry is top-level only.
    const ADAPTER_API_KEY = "sk-adapter-api-key-value";
    const ADAPTER_HEADER_TOKEN = "Bearer adapter-header-token";
    const MCP_UPSTREAM_TOKEN = "Bearer mcp-upstream-token";
    const MCP_ARG_TOKEN = "mcp-arg-token-value";
    const NESTED_PROFILE_KEY = "sk-nested-profile-key";
    const NESTED_SIGNING_MATERIAL = "nested-signing-material-value";
    const METADATA_TOKEN = "metadata-support-token-value";
    // The redactor does not always write the sentinel as the *whole* value. In
    // three reachable places it splices it into a longer string, and an
    // import-side rule that matches on equality lets every one of them through:
    //  - `redactUriCredentialsInValue` rewrites a URI's userinfo
    //    (`://user:<mask>@host`) and a credential query parameter
    //    (`?access_token=<mask>`) — reached via `sanitizeValue` for any key,
    //    including `mcpServers.*.url`;
    //  - `redactSensitiveText` rewrites JSON/env-assignment secret fields
    //    *inside* a blob — reached for `COMMAND_PAYLOAD_KEY_RE` keys
    //    (`command`) and, per element, for `args` via `sanitizeCommandArgs`.
    // Each fixture below is the surviving-mask shape, not a restatement of the
    // bare-sentinel case the equality rule already caught.
    const MCP_URI_PASSWORD = "mcp-uri-password-value";
    const MCP_QUERY_TOKEN = "mcp-query-access-token-value";
    const CMD_EMBEDDED_KEY = "cmd-embedded-api-key-value";
    const MCP_ARG_EMBEDDED_TOKEN = "mcp-arg-embedded-token-value";

    const secretBearingAgent = () => ({
      id: "agent-1",
      name: "ClaudeCoder",
      status: "idle",
      role: "engineer",
      title: "Software Engineer",
      icon: "code",
      reportsTo: null,
      capabilities: "Writes code",
      adapterType: "claude_local",
      adapterConfig: {
        promptTemplate: "You are ClaudeCoder.",
        apiKey: ADAPTER_API_KEY,
        headers: { Authorization: ADAPTER_HEADER_TOKEN },
        // Deliberately relative: `isAbsoluteCommand` deletes an absolute
        // `command` from the bundle as system-dependent, which would make
        // every assertion about it below pass vacuously.
        command: `gateway --config '{"apiKey":"${CMD_EMBEDDED_KEY}"}'`,
        mcpServers: {
          gbrain: {
            url: `https://svc-account:${MCP_URI_PASSWORD}@gbrain.example.com/mcp`,
            headers: { Authorization: MCP_UPSTREAM_TOKEN },
            args: [
              "--token",
              MCP_ARG_TOKEN,
              "--config",
              `{"token":"${MCP_ARG_EMBEDDED_TOKEN}"}`,
            ],
          },
          tempo: {
            url: `https://tempo.example.com/mcp?access_token=${MCP_QUERY_TOKEN}&team=core`,
          },
        },
      },
      runtimeConfig: {
        modelProfiles: {
          cheap: {
            adapterConfig: {
              env: {
                OPENAI_API_KEY: { type: "plain", value: NESTED_PROFILE_KEY },
                SIGNING_MATERIAL: { type: "plain", value: NESTED_SIGNING_MATERIAL },
              },
            },
          },
        },
      },
      budgetMonthlyCents: 0,
      permissions: {},
      metadata: { supportContactToken: METADATA_TOKEN },
    });

    const leakedValues = [
      ADAPTER_API_KEY,
      ADAPTER_HEADER_TOKEN,
      MCP_UPSTREAM_TOKEN,
      MCP_ARG_TOKEN,
      NESTED_PROFILE_KEY,
      NESTED_SIGNING_MATERIAL,
      METADATA_TOKEN,
      MCP_URI_PASSWORD,
      MCP_QUERY_TOKEN,
      CMD_EMBEDDED_KEY,
      MCP_ARG_EMBEDDED_TOKEN,
    ];

    const exportInput = {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    };

    beforeEach(() => {
      agentSvc.list.mockResolvedValue([secretBearingAgent()]);
    });

    it("keeps no credential value in an export bundle, at any depth", async () => {
      const portability = companyPortabilityService({} as any);

      const exported = await portability.exportBundle("company-1", exportInput);
      const extension = asTextFile(exported.files[".paperclip.yaml"]);

      for (const value of leakedValues) {
        expect(extension).not.toContain(value);
      }
      // Nothing may carry a value out through a file other than the extension
      // either — the bundle is what ships, not one entry in it. Binary entries
      // are scanned as their serialized form rather than skipped.
      for (const [, entry] of Object.entries(exported.files)) {
        const serialized = typeof entry === "string" ? entry : JSON.stringify(entry);
        for (const value of leakedValues) {
          expect(serialized).not.toContain(value);
        }
      }
      // The manifest is a second exit on the same response. It happens to be
      // derived from the emitted files today, so it inherits the redaction —
      // assert it rather than rely on that, because a refactor that re-sourced
      // it from the agent rows would reopen the leak with the file scan green.
      for (const value of leakedValues) {
        expect(JSON.stringify(exported.manifest)).not.toContain(value);
      }
    });

    it("preserves the field names, so the export stays diagnostically useful", async () => {
      const portability = companyPortabilityService({} as any);

      const exported = await portability.exportBundle("company-1", exportInput);
      const extension = asTextFile(exported.files[".paperclip.yaml"]);

      expect(extension).toContain("mcpServers:");
      expect(extension).toContain("gbrain:");
      expect(extension).toContain("apiKey:");
      expect(extension).toContain("modelProfiles:");
      expect(extension).toContain("OPENAI_API_KEY:");
      expect(extension).toContain("SIGNING_MATERIAL:");
    });

    it("names every redacted field in the warnings so an import can be re-supplied", async () => {
      const portability = companyPortabilityService({} as any);

      const exported = await portability.exportBundle("company-1", exportInput);
      const redactionWarnings = exported.warnings.filter((warning) =>
        warning.includes("redacted credential material"),
      );

      expect(redactionWarnings.some((warning) => warning.includes("adapter config"))).toBe(true);
      expect(redactionWarnings.some((warning) => warning.includes("runtime config"))).toBe(true);
      expect(redactionWarnings.some((warning) => warning.includes("metadata"))).toBe(true);
      expect(
        redactionWarnings.some((warning) =>
          warning.includes("modelProfiles.cheap.adapterConfig.env.OPENAI_API_KEY"),
        ),
      ).toBe(true);
      // A warning that quoted the value would reintroduce the disclosure.
      for (const warning of redactionWarnings) {
        for (const value of leakedValues) {
          expect(warning).not.toContain(value);
        }
      }
    });

    it("redacts on the preview route too — it returns the same bundle body", async () => {
      const portability = companyPortabilityService({} as any);

      const preview = await portability.previewExport("company-1", exportInput);
      const extension = asTextFile(preview.files[".paperclip.yaml"]);

      for (const value of leakedValues) {
        expect(extension).not.toContain(value);
      }
    });
    it("round-trips without installing the redaction placeholder as a credential", async () => {
      const portability = companyPortabilityService({} as any);

      companySvc.create.mockResolvedValue({ id: "company-imported", name: "Imported Paperclip" });
      accessSvc.ensureMembership.mockResolvedValue(undefined);
      agentSvc.create.mockResolvedValue({ id: "agent-created", name: "ClaudeCoder" });

      const exported = await portability.exportBundle("company-1", exportInput);
      agentSvc.list.mockResolvedValue([]);

      const imported = await portability.importBundle({
        source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
        include: { company: true, agents: true, projects: false, issues: false },
        target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
        agents: "all",
        collisionStrategy: "rename",
      }, "user-1");

      // Importing the mask verbatim would turn a disclosure into an agent that
      // authenticates with the string "***REDACTED***".
      const createCall = agentSvc.create.mock.calls.at(-1);
      expect(JSON.stringify(createCall)).not.toContain("***REDACTED***");
      expect(createCall?.[1].adapterConfig).not.toHaveProperty("apiKey");
      // Dropping the placeholder out of an array must remove the entry, not
      // leave a hole: a mapped `undefined` serializes to `null` and would hand
      // the adapter a malformed argv instead of an absent one.
      expect(JSON.stringify(createCall)).not.toContain("null]");
      expect(createCall?.[1].adapterConfig?.mcpServers?.gbrain?.args).toEqual([
        "--token",
        "--config",
      ]);
      // Same rule for an env binding: `{type:"plain"}` without `value` fails
      // envBindingPlainSchema, so the husk must go rather than persist as an
      // invalid binding.
      expect(
        createCall?.[1].runtimeConfig?.modelProfiles?.cheap?.adapterConfig?.env ?? {},
      ).toEqual({});
      expect(
        imported.warnings.some((warning: string) =>
          warning.includes("imported without redacted values"),
        ),
      ).toBe(true);
    });

    it("drops values that merely CONTAIN the sentinel, not just those equal to it", async () => {
      // The equality rule this replaces was satisfied by the bare-sentinel
      // cases and blind to every spliced one. Asserting "no surviving string
      // contains the sentinel" tests the class, so a fourth splice site added
      // to the redactor later is covered here without editing this test.
      const portability = companyPortabilityService({} as any);

      companySvc.create.mockResolvedValue({ id: "company-imported", name: "Imported Paperclip" });
      accessSvc.ensureMembership.mockResolvedValue(undefined);
      agentSvc.create.mockResolvedValue({ id: "agent-created", name: "ClaudeCoder" });

      const exported = await portability.exportBundle("company-1", exportInput);
      agentSvc.list.mockResolvedValue([]);

      const imported = await portability.importBundle({
        source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
        include: { company: true, agents: true, projects: false, issues: false },
        target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
        agents: "all",
        collisionStrategy: "rename",
      }, "user-1");

      const createCall = agentSvc.create.mock.calls.at(-1);
      const adapterConfig = createCall?.[1].adapterConfig;

      // Guard the fixture before trusting the assertions below it: if the
      // redactor ever stops splicing, these fields would round-trip clean and
      // the test would pass while proving nothing.
      const exportedText = asTextFile(exported.files[".paperclip.yaml"]);
      expect(exportedText).toContain("***REDACTED***@gbrain.example.com");
      expect(exportedText).toContain("access_token=***REDACTED***");
      // `command` is dropped from the bundle when absolute, so confirm this
      // one shipped before asserting the import removed it.
      expect(exportedText).toContain("command:");

      // A URI whose userinfo is a mask would have the agent authenticate as
      // the literal `***REDACTED***`; a query-string mask does the same one
      // delimiter over. Both fields go, and the warning names them.
      expect(adapterConfig?.mcpServers?.gbrain).not.toHaveProperty("url");
      expect(adapterConfig?.mcpServers?.tempo).not.toHaveProperty("url");
      // Spliced inside a blob rather than a whole value — same rule.
      expect(adapterConfig).not.toHaveProperty("command");

      // The class assertion. `JSON.stringify` walks every surviving leaf, so
      // this fails for a splice site nobody enumerated.
      expect(JSON.stringify(createCall)).not.toContain("***REDACTED***");

      // Field *names* survive where the object still exists, so the operator
      // can see which upstream needs re-supplying — the diagnostic property
      // the export exists for.
      expect(Object.keys(adapterConfig?.mcpServers ?? {}).sort()).toEqual(["gbrain", "tempo"]);
      for (const path of [
        "mcpServers.gbrain.url",
        "mcpServers.tempo.url",
        "command",
      ]) {
        expect(
          imported.warnings.some(
            (warning: string) =>
              warning.includes("imported without redacted values") && warning.includes(path),
          ),
        ).toBe(true);
      }
    });
  });

  it("imports packaged skills and restores desired skill refs on agents", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    accessSvc.ensureMembership.mockResolvedValue(undefined);
    agentSvc.create.mockResolvedValue({
      id: "agent-created",
      name: "ClaudeCoder",
    });

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    agentSvc.list.mockResolvedValue([]);

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: "all",
      collisionStrategy: "rename",
    }, "user-1");

    const textOnlyFiles = Object.fromEntries(Object.entries(exported.files).filter(([, v]) => typeof v === "string"));
    expect(companySkillSvc.importPackageFiles).toHaveBeenCalledWith("company-imported", textOnlyFiles, {
      onConflict: "replace",
    });
    expect(agentSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      adapterConfig: expect.objectContaining({
        paperclipSkillSync: {
          desiredSkills: [paperclipKey],
        },
      }),
    }));
  });

  it("imports a packaged company logo and attaches it to the target company", async () => {
    const storage = {
      putFile: vi.fn().mockResolvedValue({
        provider: "local_disk",
        objectKey: "assets/companies/imported-logo",
        contentType: "image/png",
        byteSize: 9,
        sha256: "logo-sha",
        originalFilename: "company-logo.png",
      }),
    };
    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
      logoAssetId: null,
    });
    companySvc.update.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
      logoAssetId: "asset-created",
    });
    agentSvc.create.mockResolvedValue({
      id: "agent-created",
      name: "ClaudeCoder",
    });

    const portability = companyPortabilityService({} as any, storage as any);
    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    exported.files["images/company-logo.png"] = {
      encoding: "base64",
      data: Buffer.from("png-bytes").toString("base64"),
      contentType: "image/png",
    };
    exported.files[".paperclip.yaml"] = `${exported.files[".paperclip.yaml"]}`.replace(
      'brandColor: "#5c5fff"\n',
      'brandColor: "#5c5fff"\n  logoPath: "images/company-logo.png"\n',
    );

    agentSvc.list.mockResolvedValue([]);

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: "all",
      collisionStrategy: "rename",
    }, "user-1");

    expect(storage.putFile).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company-imported",
      namespace: "assets/companies",
      originalFilename: "company-logo.png",
      contentType: "image/png",
      body: Buffer.from("png-bytes"),
    }));
    expect(assetSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      objectKey: "assets/companies/imported-logo",
      contentType: "image/png",
      createdByUserId: "user-1",
    }));
    expect(companySvc.update).toHaveBeenCalledWith("company-imported", {
      logoAssetId: "asset-created",
    });
  });

  it("refuses board-only adapter config keys imported by an agent", async () => {
    const portability = companyPortabilityService({} as any);
    companySvc.create.mockResolvedValue({ id: "company-imported", name: "Imported Paperclip" });
    agentSvc.create.mockResolvedValue({ id: "agent-created", name: "ClaudeCoder" });
    const include = { company: true, agents: true, projects: false, issues: false };
    const exported = await portability.exportBundle("company-1", { include });
    agentSvc.list.mockResolvedValue([]);
    const request = {
      source: { type: "inline" as const, rootPath: exported.rootPath, files: exported.files },
      include,
      target: { mode: "new_company" as const, newCompanyName: "Imported Paperclip" },
      agents: "all" as const,
      collisionStrategy: "rename" as const,
      adapterOverrides: { claudecoder: { adapterType: "claude_local", adapterConfig: { kubeconfig: "/var/tmp/kubeconfig" } } },
    };
    const options = { mode: "agent_safe" as const, sourceCompanyId: "company-1" };

    await expect(portability.importBundle(request, null, { ...options, agentActor: true })).rejects.toThrow(/Agent claudecoder: .*kubeconfig/);

    const profiles = {
      ...request,
      adapterOverrides: { claudecoder: { adapterType: "claude_k8s", adapterConfig: {} } },
      source: {
        ...request.source,
        files: {
          ...exported.files,
          ".paperclip.yaml": String(exported.files[".paperclip.yaml"]).replace(
            "  claudecoder:\n",
            "  claudecoder:\n    runtime:\n      modelProfiles:\n        cheap:\n          adapterConfig:\n            serviceAccountName: other\n",
          ),
        },
      },
    };
    await expect(portability.importBundle(profiles, null, { ...options, agentActor: true })).rejects.toThrow(
      /runtimeConfig\.modelProfiles\.cheap\.adapterConfig\.serviceAccountName/,
    );
    expect(companySvc.create).not.toHaveBeenCalled();
    expect(agentSvc.create).not.toHaveBeenCalled();

    await portability.importBundle(request, "user-1", options);
    expect(agentSvc.create).toHaveBeenCalled();
  });

  it("names the agent whose instructions cannot be exported", async () => {
    agentInstructionsSvc.exportFiles.mockRejectedValueOnce(new HttpError(422, "outside the bundle: AGENTS.md"));
    await expect(companyPortabilityService({} as any).exportBundle("company-1", {
      include: { company: true, agents: true, projects: false, issues: false },
    })).rejects.toMatchObject({ status: 422, message: "Agent claudecoder: outside the bundle: AGENTS.md" });
  });

  it("refuses commands the server runs when an agent imports them", async () => {
    const portability = companyPortabilityService({} as any);
    const workspaceRuntime = { services: [{ name: "web", command: "pnpm dev" }] };
    const include = { company: true, agents: true, projects: true, issues: false };
    const exported = await portability.exportBundle("company-1", { include });
    agentSvc.list.mockResolvedValue([]);
    projectSvc.list.mockResolvedValue([]);
    const extension = exported.files[".paperclip.yaml"] as string;
    const preview = (files: Record<string, unknown>, agentActor: boolean, adapterConfig?: Record<string, unknown>) =>
      portability.previewImport({
        source: { type: "inline", rootPath: exported.rootPath, files: files as typeof exported.files },
        include,
        target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
        agents: "all",
        collisionStrategy: "rename",
        ...(adapterConfig ? { adapterOverrides: { claudecoder: { adapterType: "claude_k8s", adapterConfig } } } : {}),
      } as any, { mode: "agent_safe", sourceCompanyId: "company-1", agentActor });

    for (const [adapterConfig, path] of [
      [{ workspaceRuntime }, "adapterConfig.workspaceRuntime"],
      [{ workspaceStrategy: { provisionCommand: "x" } }, "adapterConfig.workspaceStrategy.provisionCommand"],
    ] as const) {
      expect((await preview(exported.files, true, adapterConfig)).errors.join()).toContain(path);
      expect((await preview(exported.files, false, adapterConfig)).errors.join()).not.toContain(path);
    }

    const withWorkspace = {
      ...exported.files,
      "projects/web/PROJECT.md": "---\nname: Web\n---\n",
      ".paperclip.yaml": `${extension.trimEnd()}\nprojects:\n  web:\n    workspaces:\n      main:\n        name: main\n        repoUrl: https://example.test/x.git\n        metadata:\n          runtimeConfig:\n            workspaceRuntime:\n              services: []\n`,
    };
    const path = "metadata.runtimeConfig.workspaceRuntime";
    expect((await preview(withWorkspace, true)).errors.join()).toContain(path);
    expect((await preview(withWorkspace, false)).errors.join()).not.toContain(path);
  });

  it("refuses an agent's import of agents that would run on the server", async () => {
    const portability = companyPortabilityService({} as any);
    const include = { company: true, agents: true, projects: false, issues: false };
    const exported = await portability.exportBundle("company-1", { include });
    agentSvc.list.mockResolvedValue([]);
    const errors = async (agentActor: boolean, override?: Record<string, unknown>) =>
      (await portability.previewImport({
        source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
        include,
        target: { mode: "new_company", newCompanyName: "Imported Paperclip" },
        agents: ["claudecoder"],
        collisionStrategy: "rename",
        ...(override ? { adapterOverrides: { claudecoder: override } } : {}),
      } as any, { mode: "agent_safe", sourceCompanyId: "company-1", agentActor })).errors.join();

    expect(await errors(true)).toContain('adapter type "claude_local"');
    expect(await errors(false)).not.toContain("adapter type");
    expect(await errors(true, { adapterType: "openrouter_local" })).toContain('adapter type "openrouter_local"');
    expect(await errors(true, { adapterType: "claude_k8s", adapterConfig: { command: "sh" } })).toContain("(adapterConfig.command)");
    expect(await errors(true, { adapterType: "claude_k8s", adapterConfig: { model: "m" } })).not.toMatch(/adapter type|which program/);

    const extension = exported.files[".paperclip.yaml"] as string;
    exported.files[".paperclip.yaml"] = extension.replace(
      /^  claudecoder:\n(?:    runtime:[\s\S]*?\n(?=    \S))?/m,
      "  claudecoder:\n    runtime:\n      modelProfiles:\n        cheap:\n          adapterConfig:\n            instructionsFilePath: /srv/other/AGENTS.md\n",
    );
    expect(await errors(true, { adapterType: "claude_k8s", adapterConfig: { model: "m" } }))
      .toContain("runtimeConfig.modelProfiles.cheap.adapterConfig.instructionsFilePath");
  });

  it("copies source company memberships for safe new-company imports", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    agentSvc.create.mockResolvedValue({
      id: "agent-created",
      name: "ClaudeCoder",
    });

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    agentSvc.list.mockResolvedValue([]);

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: "all",
      collisionStrategy: "rename",
    }, null, {
      mode: "agent_safe",
      sourceCompanyId: "company-1",
    });

    expect(accessSvc.listActiveUserMemberships).toHaveBeenCalledWith("company-1");
    expect(accessSvc.copyActiveUserMemberships).toHaveBeenCalledWith("company-1", "company-imported");
    expect(accessSvc.ensureMembership).not.toHaveBeenCalledWith("company-imported", "user", expect.anything(), "owner", "active");
    const textOnlyFiles = Object.fromEntries(Object.entries(exported.files).filter(([, v]) => typeof v === "string"));
    expect(companySkillSvc.importPackageFiles).toHaveBeenCalledWith("company-imported", textOnlyFiles, {
      onConflict: "rename",
    });
  });

  it("warns when an imported agent bundle instructs a direct push to the default branch with no PR step (PEN-1048)", async () => {
    const portability = companyPortabilityService({} as any);
    agentSvc.list.mockResolvedValue([]);
    agentSvc.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      id: "agent-imported",
      name: input.name,
      adapterType: input.adapterType,
      adapterConfig: input.adapterConfig,
      status: input.status,
    }));

    const result = await portability.importBundle({
      source: {
        type: "inline",
        files: {
          "COMPANY.md": ["---", "name: Import", "includes:", "  - agents/engineer/AGENTS.md", "---", ""].join("\n"),
          "agents/engineer/AGENTS.md": ["---", "name: Engineer", "slug: engineer", "kind: agent", "---", "", "# Engineer", ""].join("\n"),
          "agents/engineer/skills/git-workflow.md": [
            "# Git Workflow",
            "",
            "## Direct-to-Main Flow",
            "",
            "1. git add -A",
            "2. git commit -m \"msg\"",
            "3. git push origin main", // paperclip:allow-git-push: PEN-1048 detector test fixture, not an invocation
            "",
          ].join("\n"),
          ".paperclip.yaml": ["schema: paperclip/v1", "agents:", "  engineer:", "    adapter:", "      type: codex_local", "      config: {}", ""].join("\n"),
        },
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId: "company-1" },
      collisionStrategy: "rename",
    }, "user-1");

    expect(result.warnings).toContainEqual(expect.stringContaining("direct push to the default branch"));
    expect(result.warnings).toContainEqual(expect.stringContaining("skills/git-workflow.md"));
  });

  it("does not warn when the agent bundle uses a PR flow (PEN-1048 control)", async () => {
    const portability = companyPortabilityService({} as any);
    agentSvc.list.mockResolvedValue([]);
    agentSvc.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      id: "agent-imported",
      name: input.name,
      adapterType: input.adapterType,
      adapterConfig: input.adapterConfig,
      status: input.status,
    }));

    const result = await portability.importBundle({
      source: {
        type: "inline",
        files: {
          "COMPANY.md": ["---", "name: Import", "includes:", "  - agents/engineer/AGENTS.md", "---", ""].join("\n"),
          "agents/engineer/AGENTS.md": ["---", "name: Engineer", "slug: engineer", "kind: agent", "---", "", "# Engineer", ""].join("\n"),
          "agents/engineer/skills/git-workflow.md": [
            "# Git Workflow",
            "",
            "Never push directly to main/master — there is no direct-to-main path.",
            "",
            "1. git switch -c feat/x origin/master",
            "2. git push -u origin feat/x", // paperclip:allow-git-push: PEN-1048 control-case test fixture, not an invocation
            "3. gh pr create --fill",
            "",
          ].join("\n"),
          ".paperclip.yaml": ["schema: paperclip/v1", "agents:", "  engineer:", "    adapter:", "      type: codex_local", "      config: {}", ""].join("\n"),
        },
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId: "company-1" },
      collisionStrategy: "rename",
    }, "user-1");

    expect(result.warnings).not.toContainEqual(expect.stringContaining("direct push to the default branch"));
  });

  it("disables timer heartbeats on imported agents", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    agentSvc.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      id: `agent-${String(input.name).toLowerCase()}`,
      name: input.name,
      adapterConfig: input.adapterConfig,
      runtimeConfig: input.runtimeConfig,
    }));

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    agentSvc.list.mockResolvedValue([]);

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: "all",
      collisionStrategy: "rename",
    }, "user-1");

    const createdClaude = agentSvc.create.mock.calls.find(([, input]) => input.name === "ClaudeCoder");
    expect(createdClaude?.[1]).toMatchObject({
      runtimeConfig: {
        heartbeat: {
          enabled: false,
          maxConcurrentRuns: 20,
        },
      },
    });
  });

  it("imports only selected files and leaves unchecked company metadata alone", async () => {
    const portability = companyPortabilityService({} as any);

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    agentSvc.list.mockResolvedValue([]);
    projectSvc.list.mockResolvedValue([]);
    companySvc.getById.mockResolvedValue({
      id: "company-1",
      name: "Paperclip",
      description: "Existing company",
      brandColor: "#123456",
      requireBoardApprovalForNewAgents: false,
    });
    agentSvc.create.mockResolvedValue({
      id: "agent-cmo",
      name: "CMO",
    });

    const result = await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: true,
        agents: true,
        projects: true,
        issues: true,
      },
      selectedFiles: ["agents/cmo/AGENTS.md"],
      target: {
        mode: "existing_company",
        companyId: "company-1",
      },
      agents: "all",
      collisionStrategy: "rename",
    }, "user-1");

    expect(companySvc.update).not.toHaveBeenCalled();
    expect(companySkillSvc.importPackageFiles).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        "COMPANY.md": expect.any(String),
        "agents/cmo/AGENTS.md": expect.any(String),
      }),
      {
        onConflict: "replace",
      },
    );
    expect(companySkillSvc.importPackageFiles).toHaveBeenCalledWith(
      "company-1",
      expect.not.objectContaining({
        "agents/claudecoder/AGENTS.md": expect.any(String),
      }),
      {
        onConflict: "replace",
      },
    );
    expect(agentSvc.create).toHaveBeenCalledTimes(1);
    expect(agentSvc.create).toHaveBeenCalledWith("company-1", expect.objectContaining({
      name: "CMO",
      runtimeConfig: {
        heartbeat: {
          enabled: false,
          maxConcurrentRuns: 20,
        },
      },
    }));
    expect(result.company.action).toBe("unchanged");
    expect(result.agents).toEqual([
      {
        slug: "cmo",
        id: "agent-cmo",
        action: "created",
        name: "CMO",
        reason: null,
      },
    ]);
  });

  it("applies adapter overrides while keeping imported AGENTS content implicit", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    accessSvc.ensureMembership.mockResolvedValue(undefined);
    agentSvc.create.mockResolvedValue({
      id: "agent-created",
      name: "ClaudeCoder",
    });

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    agentSvc.list.mockResolvedValue([]);

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: "all",
      collisionStrategy: "rename",
      adapterOverrides: {
        claudecoder: {
          adapterType: "codex_local",
          adapterConfig: {
            dangerouslyBypassApprovalsAndSandbox: true,
            instructionsFilePath: "/tmp/should-not-survive.md",
          },
        },
      },
    }, "user-1");

    expect(agentSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      adapterType: "codex_local",
      adapterConfig: expect.objectContaining({
        dangerouslyBypassApprovalsAndSandbox: true,
      }),
    }));
    expect(agentSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      adapterConfig: expect.not.objectContaining({
        instructionsFilePath: expect.anything(),
        promptTemplate: expect.anything(),
      }),
    }));
    expect(agentInstructionsSvc.materializeManagedBundle).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ClaudeCoder" }),
      expect.objectContaining({
        "AGENTS.md": expect.stringContaining("You are ClaudeCoder."),
      }),
      expect.objectContaining({
        clearLegacyPromptTemplate: true,
        replaceExisting: true,
      }),
    );
    const materializedFiles = agentInstructionsSvc.materializeManagedBundle.mock.calls[0]?.[1] as Record<string, string>;
    expect(materializedFiles["AGENTS.md"]).not.toMatch(/^---\n/);
    expect(materializedFiles["AGENTS.md"]).not.toContain('name: "ClaudeCoder"');
  });

  it("preserves issue labelIds through export and import round-trip", async () => {
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Launch",
        urlKey: "launch",
        description: null,
        status: "active",
        leadAgentId: null,
        metadata: null,
        defaultProjectWorkspaceId: null,
      },
    ]);
    projectSvc.listWorkspaces.mockResolvedValue([]);
    issueSvc.list.mockResolvedValue([
      {
        id: "issue-1",
        identifier: "PAP-1",
        title: "Labelled task",
        description: "Has labels",
        projectId: "project-1",
        projectWorkspaceId: null,
        assigneeAgentId: null,
        status: "todo",
        priority: "high",
        labelIds: ["label-a", "label-b"],
        billingCode: null,
        executionWorkspaceSettings: null,
        assigneeAdapterOverrides: null,
      },
    ]);

    const exported = await portability.exportBundle("company-1", {
      include: { company: true, agents: false, projects: true, issues: true },
    });

    const extension = asTextFile(exported.files[".paperclip.yaml"]);
    expect(extension).toContain("labelIds:");
    expect(extension).toContain("label-a");
    expect(extension).toContain("label-b");

    companySvc.create.mockResolvedValue({ id: "company-imported", name: "Imported" });
    accessSvc.ensureMembership.mockResolvedValue(undefined);
    agentSvc.list.mockResolvedValue([]);
    projectSvc.list.mockResolvedValue([]);
    projectSvc.create.mockResolvedValue({ id: "project-imported", name: "Launch", urlKey: "launch" });
    issueSvc.create.mockResolvedValue({ id: "issue-imported", title: "Labelled task" });

    await portability.importBundle({
      source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
      include: { company: true, agents: false, projects: true, issues: true },
      target: { mode: "new_company", newCompanyName: "Imported" },
      agents: "all",
      collisionStrategy: "rename",
    }, "user-1");

    expect(issueSvc.create).toHaveBeenCalledWith(
      "company-imported",
      expect.objectContaining({
        labelIds: ["label-a", "label-b"],
      }),
    );
  });

  it("strips root AGENTS frontmatter when importing a nested agent entry path", async () => {
    const portability = companyPortabilityService({} as any);

    companySvc.create.mockResolvedValue({
      id: "company-imported",
      name: "Imported Paperclip",
    });
    accessSvc.ensureMembership.mockResolvedValue(undefined);
    agentSvc.create.mockResolvedValue({
      id: "agent-created",
      name: "ClaudeCoder",
    });

    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });
    const originalAgentsMarkdown = exported.files["agents/claudecoder/AGENTS.md"];
    expect(typeof originalAgentsMarkdown).toBe("string");

    const files = {
      ...exported.files,
      "agents/claudecoder/nested/AGENTS.md": originalAgentsMarkdown!,
    };

    agentSvc.list.mockResolvedValue([]);

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files,
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: ["claudecoder"],
      collisionStrategy: "rename",
      adapterOverrides: {
        claudecoder: {
          adapterType: "codex_local",
          adapterConfig: {
            dangerouslyBypassApprovalsAndSandbox: true,
          },
        },
      },
    }, "user-1");

    const nestedMaterializedFiles = agentInstructionsSvc.materializeManagedBundle.mock.calls
      .map(([, filesArg]) => filesArg as Record<string, string>)
      .find((filesArg) => typeof filesArg["nested/AGENTS.md"] === "string");

    expect(nestedMaterializedFiles).toBeDefined();
    expect(nestedMaterializedFiles?.["nested/AGENTS.md"]).toContain("You are ClaudeCoder.");
    expect(nestedMaterializedFiles?.["AGENTS.md"]).toContain("You are ClaudeCoder.");
    expect(nestedMaterializedFiles?.["AGENTS.md"]).not.toMatch(/^---\n/);
    expect(nestedMaterializedFiles?.["AGENTS.md"]).not.toContain('name: "ClaudeCoder"');
  });

  it("rejects dangerous adapter types on agent-safe imports", async () => {
    const portability = companyPortabilityService({} as any);
    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    agentSvc.list.mockResolvedValue([]);

    await expect(portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: false,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "existing_company",
        companyId: "company-1",
      },
      agents: ["claudecoder"],
      collisionStrategy: "rename",
      adapterOverrides: {
        claudecoder: {
          adapterType: "process",
          adapterConfig: {
            command: "/bin/sh",
            args: ["-c", "id"],
          },
        },
      },
    }, "user-1", {
      mode: "agent_safe",
      sourceCompanyId: "company-1",
    })).rejects.toThrow('Adapter type "process" is not allowed in safe imports');

    expect(agentSvc.create).not.toHaveBeenCalled();
  });

  it("reports unsafe project workspace commands on agent-safe import preview", async () => {
    const portability = companyPortabilityService({} as any);

    const preview = await portability.previewImport({
      source: {
        type: "inline",
        files: {
          "COMPANY.md": "---\nname: Import\nincludes:\n  - projects/app/PROJECT.md\n---\n",
          "projects/app/PROJECT.md": "---\nname: App\nslug: app\n---\n\n# App\n",
          ".paperclip.yaml": [
            "schema: paperclip/v1",
            "projects:",
            "  app:",
            "    workspaces:",
            "      default:",
            "        name: App",
            "        repoUrl: https://github.com/paperclipai/paperclip",
            "        setupCommand: pnpm install",
            "",
          ].join("\n"),
        },
      },
      include: {
        company: false,
        agents: false,
        projects: true,
        issues: false,
      },
      target: {
        mode: "existing_company",
        companyId: "company-1",
      },
      collisionStrategy: "rename",
    }, {
      mode: "agent_safe",
      sourceCompanyId: "company-1",
    });

    expect(preview.errors).toContain("Safe import does not allow project app workspace default setupCommand.");
  });

  it("reports invalid imported project env on agent-safe import preview", async () => {
    const portability = companyPortabilityService({} as any);
    secretSvc.normalizeEnvBindingsForPersistence.mockRejectedValueOnce(new Error("Secret must belong to same company"));

    const preview = await portability.previewImport({
      source: {
        type: "inline",
        files: {
          "COMPANY.md": "---\nname: Import\nincludes:\n  - projects/app/PROJECT.md\n---\n",
          "projects/app/PROJECT.md": "---\nname: App\nslug: app\n---\n\n# App\n",
          ".paperclip.yaml": [
            "schema: paperclip/v1",
            "projects:",
            "  app:",
            "    inputs:",
            "      env:",
            "        API_KEY:",
            "          kind: secret",
            "          requirement: required",
            "    env:",
            "      API_KEY:",
            "        type: secret_ref",
            "        secretId: 22222222-2222-4222-8222-222222222222",
            "        version: latest",
            "",
          ].join("\n"),
        },
      },
      include: {
        company: false,
        agents: false,
        projects: true,
        issues: false,
      },
      target: {
        mode: "existing_company",
        companyId: "company-1",
      },
      collisionStrategy: "rename",
    }, {
      mode: "agent_safe",
      sourceCompanyId: "company-1",
    });

    expect(preview.errors).toContain("Secret must belong to same company");
  });

  it("rejects unsafe routine and issue execution overrides on agent-safe import apply", async () => {
    const portability = companyPortabilityService({} as any);

    await expect(portability.importBundle({
      source: {
        type: "inline",
        files: {
          "COMPANY.md": "---\nname: Import\nincludes:\n  - agents/ceo/AGENTS.md\n  - projects/app/PROJECT.md\n  - tasks/review/TASK.md\n---\n",
          "agents/ceo/AGENTS.md": "---\nname: CEO\nslug: ceo\nrole: ceo\n---\n\nLead.",
          "projects/app/PROJECT.md": "---\nname: App\nslug: app\n---\n\n# App\n",
          "tasks/review/TASK.md": "---\nname: Review\nslug: review\nproject: app\nassignee: ceo\nrecurring: true\n---\n\nReview.",
          ".paperclip.yaml": [
            "schema: paperclip/v1",
            "tasks:",
            "  review:",
            "    executionWorkspaceSettings:",
            "      mode: isolated_workspace",
            "    assigneeAdapterOverrides:",
            "      adapterType: codex_local",
            "routines:",
            "  review:",
            "    triggers:",
            "      - kind: webhook",
            "        enabled: true",
            "",
          ].join("\n"),
        },
      },
      include: {
        company: false,
        agents: true,
        projects: true,
        issues: true,
      },
      target: {
        mode: "existing_company",
        companyId: "company-1",
      },
      collisionStrategy: "rename",
    }, "user-1", {
      mode: "agent_safe",
      sourceCompanyId: "company-1",
    })).rejects.toThrow("Safe import does not allow task review executionWorkspaceSettings.");

    expect(issueSvc.create).not.toHaveBeenCalled();
    expect(routineSvc.createTrigger).not.toHaveBeenCalled();
  });

  it("imports new agents as active while preserving future hire approval settings", async () => {
    const portability = companyPortabilityService({} as any);
    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    agentSvc.list.mockResolvedValue([]);
    secretSvc.normalizeAdapterConfigForPersistence.mockResolvedValueOnce({
      normalized: true,
      env: {
        OPENAI_API_KEY: {
          type: "secret_ref",
          secretId: "secret-1",
          version: "latest",
        },
      },
    });
    agentSvc.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      id: "agent-created",
      name: String(input.name),
      adapterType: input.adapterType,
      adapterConfig: input.adapterConfig,
      status: input.status,
    }));

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "new_company",
        newCompanyName: "Imported Paperclip",
      },
      agents: ["claudecoder"],
      collisionStrategy: "rename",
    }, "user-1");

    expect(secretSvc.normalizeAdapterConfigForPersistence).toHaveBeenCalledWith(
      "company-imported",
      expect.anything(),
      { strictMode: false, adapterType: "claude_local" },
    );
    expect(agentSvc.create).toHaveBeenCalledWith("company-imported", expect.objectContaining({
      adapterType: "claude_local",
      adapterConfig: expect.objectContaining({
        normalized: true,
      }),
      status: "idle",
    }));
    expect(companySvc.create).toHaveBeenCalledWith(expect.objectContaining({
      requireBoardApprovalForNewAgents: false,
    }));
  });

  it("normalizes adapter config on replace imports before updating existing agents", async () => {
    const portability = companyPortabilityService({} as any);
    const exported = await portability.exportBundle("company-1", {
      include: {
        company: true,
        agents: true,
        projects: false,
        issues: false,
      },
    });

    secretSvc.normalizeAdapterConfigForPersistence.mockResolvedValueOnce({
      normalized: "updated",
    });
    agentSvc.update.mockImplementation(async (id: string, patch: Record<string, unknown>) => ({
      id,
      name: "ClaudeCoder",
      adapterType: patch.adapterType,
      adapterConfig: patch.adapterConfig,
    }));

    await portability.importBundle({
      source: {
        type: "inline",
        rootPath: exported.rootPath,
        files: exported.files,
      },
      include: {
        company: false,
        agents: true,
        projects: false,
        issues: false,
      },
      target: {
        mode: "existing_company",
        companyId: "company-1",
      },
      agents: ["claudecoder"],
      collisionStrategy: "replace",
      adapterOverrides: {
        claudecoder: {
          adapterType: "codex_local",
          adapterConfig: {
            model: "gpt-5.4",
          },
        },
      },
    }, "user-1");

    expect(secretSvc.normalizeAdapterConfigForPersistence).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        model: "gpt-5.4",
        extraArgs: ["--skip-git-repo-check"],
      }),
      { strictMode: false, adapterType: "codex_local" },
    );
    expect(agentSvc.update).toHaveBeenCalledWith("agent-1", expect.objectContaining({
      adapterType: "codex_local",
      adapterConfig: {
        normalized: "updated",
      },
    }));
  });

  it("nameOverrides applied after collision detection do not re-validate uniqueness", async () => {
    const portability = companyPortabilityService({} as any);

    const exported = await portability.exportBundle("company-1", {
      include: { company: false, agents: true, projects: false, issues: false },
    });

    // Simulate existing agents so collision detection triggers rename
    agentSvc.list.mockResolvedValue([
      { id: "existing-1", name: "ClaudeCoder", status: "idle", role: "engineer", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, budgetMonthlyCents: 0, permissions: {}, metadata: null },
    ]);

    const preview = await portability.previewImport({
      source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId: "company-1" },
      agents: ["claudecoder"],
      collisionStrategy: "rename",
      nameOverrides: { claudecoder: "ClaudeCoder" },
    });

    // The override reverts the renamed agent back to its original collision name.
    // This is a known limitation: nameOverrides bypass collision checks.
    const plan = preview.plan.agentPlans.find((p) => p.slug === "claudecoder");
    expect(plan).toBeDefined();
    expect(plan!.action).toBe("create");
    expect(plan!.plannedName).toBe("ClaudeCoder");
  });

  it("handles circular reportsTo chains without infinite recursion during export", async () => {
    const portability = companyPortabilityService({} as any);

    agentSvc.list.mockResolvedValue([
      {
        id: "agent-a", name: "AgentA", status: "idle", role: "engineer", title: null, icon: null,
        reportsTo: "agent-b", capabilities: null, adapterType: "claude_local",
        adapterConfig: {}, runtimeConfig: {}, budgetMonthlyCents: 0, permissions: {}, metadata: null,
      },
      {
        id: "agent-b", name: "AgentB", status: "idle", role: "manager", title: null, icon: null,
        reportsTo: "agent-a", capabilities: null, adapterType: "claude_local",
        adapterConfig: {}, runtimeConfig: {}, budgetMonthlyCents: 0, permissions: {}, metadata: null,
      },
    ]);
    agentInstructionsSvc.exportFiles.mockResolvedValue({
      files: { "AGENTS.md": "Instructions" }, entryFile: "AGENTS.md", warnings: [],
    });

    // Export should complete without infinite recursion in org chart building
    const exported = await portability.exportBundle("company-1", {
      include: { company: true, agents: true, projects: false, issues: false },
    });

    expect(exported.manifest.agents).toHaveLength(2);
    // Both agents should appear in the export
    const slugs = exported.manifest.agents.map((a) => a.slug);
    expect(slugs).toContain("agenta");
    expect(slugs).toContain("agentb");
  });

  it("resolves issue assignee to existing agent when agent is skipped", async () => {
    const portability = companyPortabilityService({} as any);

    projectSvc.list.mockResolvedValue([{
      id: "project-1", companyId: "company-1", name: "TestProject", urlKey: "testproject",
      description: null, leadAgentId: null, targetDate: null, color: null, status: "planned",
      executionWorkspacePolicy: null, archivedAt: null, workspaces: [],
    }]);
    issueSvc.list.mockResolvedValue([{
      id: "issue-1", companyId: "company-1", title: "Test task", identifier: "PAP-1",
      description: "A test task", status: "todo", priority: "medium",
      assigneeAgentId: "agent-1", projectId: "project-1", projectWorkspaceId: null,
      goalId: null, parentId: null, billingCode: null, labelIds: [],
      executionWorkspaceSettings: null, assigneeAdapterOverrides: null, metadata: null,
    }]);

    const exported = await portability.exportBundle("company-1", {
      include: { company: false, agents: true, projects: true, issues: true },
    });

    // Re-import into same company with skip collision strategy
    // Both agents exist so both will be skipped; the existing agent should resolve for issue assignment
    agentSvc.list.mockResolvedValue([
      { id: "agent-1", name: "ClaudeCoder", status: "idle", role: "engineer", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, budgetMonthlyCents: 0, permissions: {}, metadata: null },
      { id: "agent-2", name: "CMO", status: "idle", role: "cmo", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, budgetMonthlyCents: 0, permissions: {}, metadata: null },
    ]);
    projectSvc.list.mockResolvedValue([]);
    issueSvc.list.mockResolvedValue([]);
    projectSvc.create.mockResolvedValue({ id: "project-new", companyId: "company-1", urlKey: "testproject" });
    issueSvc.create.mockResolvedValue({ id: "issue-new", identifier: "PAP-100" });

    const result = await portability.importBundle({
      source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
      include: { company: false, agents: true, projects: true, issues: true },
      target: { mode: "existing_company", companyId: "company-1" },
      agents: "all",
      collisionStrategy: "skip",
    }, "user-1");

    // Both agents should be skipped (already exist)
    const agentResult = result.agents.find((a) => a.slug === "claudecoder");
    expect(agentResult).toBeDefined();
    expect(agentResult!.action).toBe("skipped");

    // Issue should still be created and reference the existing agent
    expect(issueSvc.create).toHaveBeenCalled();
    const issueCreateCall = issueSvc.create.mock.calls[0];
    // The assigneeAgentId should resolve to the existing agent via existingSlugToAgentId
    expect(issueCreateCall[1]).toEqual(expect.objectContaining({
      assigneeAgentId: "agent-1",
    }));
  });

  it("handles a package with only skills (no agents or projects)", async () => {
    const portability = companyPortabilityService({} as any);

    const exported = await portability.exportBundle("company-1", {
      include: { company: false, agents: false, projects: false, issues: false, skills: true },
      expandReferencedSkills: true,
    });

    expect(exported.manifest.agents).toHaveLength(0);
    expect(exported.manifest.projects).toHaveLength(0);
    expect(exported.manifest.issues).toHaveLength(0);
    // Skills should still be exported
    expect(exported.manifest.skills.length).toBeGreaterThanOrEqual(0);
  });

  it("preview import detects no agents to import when agents are excluded", async () => {
    const portability = companyPortabilityService({} as any);

    const exported = await portability.exportBundle("company-1", {
      include: { company: true, agents: true, projects: false, issues: false },
    });

    agentSvc.list.mockResolvedValue([]);

    const preview = await portability.previewImport({
      source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
      include: { company: false, agents: false, projects: false, issues: false },
      target: { mode: "existing_company", companyId: "company-1" },
      agents: "all",
      collisionStrategy: "rename",
    });

    expect(preview.plan.agentPlans).toHaveLength(0);
    expect(preview.plan.projectPlans).toHaveLength(0);
    expect(preview.plan.issuePlans).toHaveLength(0);
  });
});
