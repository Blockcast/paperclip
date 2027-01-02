import {
  getAdapterSessionManagement,
  type AdapterModel,
  type AdapterModelProfileDefinition,
} from "@paperclipai/adapter-utils";
import type { ServerAdapterModule } from "../types.js";
import { execute } from "./execute.js";
import { testEnvironment } from "./test.js";
import { sessionCodec } from "./session.js";
import { getConfigSchema } from "./config-schema.js";
import { listSkills, syncSkills } from "./skills.js";

/** Bare ids, as Codex and the gateway take them. */
const models: AdapterModel[] = [
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-6-astra",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.4",
].map((id) => ({ id, label: id }));

const modelProfiles: AdapterModelProfileDefinition[] = [
  {
    key: "cheap",
    label: "Cheap",
    description: "Use the lowest-cost model without changing the primary model.",
    adapterConfig: { model: "gpt-6-luna" },
    source: "adapter_default",
  },
];

const agentConfigurationDoc = `# codex_k8s agent configuration

Adapter: codex_k8s

Runs \`codex exec --json\` in a Kubernetes Job. The Job inherits the image,
imagePullSecrets, DNS config and data volume of the running Paperclip server.

Core fields:
- model (string): Codex model id, for example gpt-6.2-sol (an "openai/" prefix is accepted and stripped)
- modelReasoningEffort (string, optional): passed as -c model_reasoning_effort=...
- search (boolean, optional): codex --search
- instructionsFilePath (string, optional): markdown instructions prepended to the prompt
- promptTemplate, bootstrapPromptTemplate (string, optional)
- resumeLastSession (boolean, optional): default true
- mcpServers (object, optional): extra MCP servers in .mcp.json form (stdio or streamable HTTP)
- extraArgs (string[], optional): extra \`codex exec\` arguments
- env (object, optional): environment variables for the Job
- timeoutSec, graceSec (number, optional)

Kubernetes fields: serviceAccountName, namespace, image, imagePullPolicy,
resources, nodeSelector, tolerations, labels, ttlSecondsAfterFinished,
retainJobs, enableDocker (privileged DinD sidecar; refused unless the server sets
PAPERCLIP_CODEX_K8S_ALLOW_DOCKER=true). Cluster credentials come
only from the environment config; otherwise the server's in-cluster account is
used. Labels the platform selects on (paperclip.io/, kubernetes.io/, app, and
similar) are reserved and ignored.

Model access comes from PAPERCLIP_CODEX_PROVIDERS (same JSON as codex_local),
or OPENAI_API_KEY with optional OPENAI_BASE_URL. ChatGPT-subscription
auth.json is not supported: parallel pods would reuse its single-use refresh token.

CODEX_HOME is chosen by the adapter. Only its sessions/ directory survives
between runs.

The Job does not see the whole data volume. It gets this agent's own directory
and workspace, the project it works on, the company's docs and skills
(read-only), and the company's scratch space at /paperclip/work and
/paperclip/wt. Anything else written under /paperclip is lost when the run ends.
A workspace or instructions path outside those directories fails the run.
`;

export const codexK8sAdapter: ServerAdapterModule = {
  type: "codex_k8s",
  execute,
  testEnvironment,
  sessionCodec,
  sessionManagement: getAdapterSessionManagement("codex_k8s") ?? undefined,
  listSkills,
  syncSkills,
  models,
  modelProfiles,
  supportsLocalAgentJwt: true,
  supportsInstructionsBundle: true,
  instructionsPathKey: "instructionsFilePath",
  requiresMaterializedRuntimeSkills: false,
  // The run lives in another pod: the reaper must not look for a local PID.
  // Cast below: adapter-utils' ServerAdapterModule predates this field.
  hasOutOfProcessLiveness: true,
  agentConfigurationDoc,
  getConfigSchema,
} as ServerAdapterModule;
