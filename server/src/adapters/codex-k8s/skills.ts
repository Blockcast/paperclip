import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterSkillContext, AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import {
  buildRuntimeMountedSkillSnapshot,
  readPaperclipRuntimeSkillEntries,
  resolvePaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
// Repo-root skills/, four levels up from server/{src,dist}/adapters/codex-k8s.
const skillRoots = [path.resolve(moduleDir, "../../../../skills")];

async function snapshot(config: Record<string, unknown>): Promise<AdapterSkillSnapshot> {
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, moduleDir, skillRoots);
  return buildRuntimeMountedSkillSnapshot({
    adapterType: "codex_k8s",
    availableEntries,
    desiredSkills: resolvePaperclipDesiredSkillNames(config, availableEntries),
    configuredDetail: "Will be linked into CODEX_HOME/skills/ in the next run's Job.",
  });
}

export const listSkills = (ctx: AdapterSkillContext) => snapshot(ctx.config);
export const syncSkills = (ctx: AdapterSkillContext, _desired: string[]) => snapshot(ctx.config);
