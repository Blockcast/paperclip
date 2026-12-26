import type { UIAdapterModule } from "../types";
import { parseCodexStdoutLine } from "@paperclipai/adapter-codex-local/ui";
import { SchemaConfigFields, buildSchemaAdapterConfig } from "../schema-config-fields";

export const codexK8sUIAdapter: UIAdapterModule = {
  type: "codex_k8s",
  label: "Codex (Kubernetes)",
  parseStdoutLine: parseCodexStdoutLine,
  ConfigFields: SchemaConfigFields,
  buildAdapterConfig: buildSchemaAdapterConfig,
};
