import type { AdapterConfigSchema } from "@paperclipai/adapter-utils";

export function getConfigSchema(): AdapterConfigSchema {
  return {
    fields: [
      // model, promptTemplate, env and extraArgs are provided by the platform.
      {
        key: "modelReasoningEffort",
        label: "Reasoning Effort",
        type: "select",
        options: ["", "minimal", "low", "medium", "high", "xhigh"].map((value) => ({ label: value || "Model default", value })),
        group: "Core",
      },
      { key: "search", label: "Web Search", type: "toggle", default: false, group: "Core" },

      // Kubernetes fields
      {
        key: "serviceAccountName",
        label: "Service Account",
        type: "text",
        hint: "Kubernetes ServiceAccount name for the Job pod; defaults to the namespace 'default' SA. Use a dedicated SA (e.g. paperclip-developer) when the Job needs API access. The pod inherits automountServiceAccountToken from the ServiceAccount named here, so this value decides which RBAC the pod mounts — when PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES is set on the paperclip Deployment, a name outside it refuses the run rather than mounting a sibling identity's token, and leaving this blank is checked under the name 'default' rather than exempted.",
        group: "Kubernetes",
      },
      {
        key: "namespace",
        label: "Namespace",
        type: "text",
        hint: "Kubernetes namespace for Jobs; defaults to the Deployment namespace",
        group: "Kubernetes",
      },
      {
        key: "image",
        label: "Container Image",
        type: "text",
        hint: "Override container image; defaults to the running Deployment image",
        group: "Kubernetes",
      },
      {
        key: "imagePullPolicy",
        label: "Image Pull Policy",
        type: "select",
        options: [
          { label: "IfNotPresent", value: "IfNotPresent" },
          { label: "Always", value: "Always" },
          { label: "Never", value: "Never" },
        ],
        default: "IfNotPresent",
        group: "Kubernetes",
      },
      {
        key: "kubeconfig",
        label: "Kubeconfig Path",
        type: "text",
        hint: "Absolute path to a kubeconfig file; defaults to in-cluster service account auth",
        group: "Kubernetes",
      },
      {
        key: "resources.requests.cpu",
        label: "CPU Request",
        type: "text",
        hint: "e.g. '1000m' or '1'",
        group: "Kubernetes",
      },
      {
        key: "resources.requests.memory",
        label: "Memory Request",
        type: "text",
        hint: "e.g. '2Gi' or '2G'",
        group: "Kubernetes",
      },
      {
        key: "resources.limits.cpu",
        label: "CPU Limit",
        type: "text",
        hint: "e.g. '4000m' or '4'",
        group: "Kubernetes",
      },
      {
        key: "resources.limits.memory",
        label: "Memory Limit",
        type: "text",
        hint: "e.g. '8Gi' or '8G'",
        group: "Kubernetes",
      },
      {
        key: "nodeSelector",
        label: "Node Selector",
        type: "textarea",
        hint: "key=value pairs, one per line",
        group: "Kubernetes",
      },
      {
        key: "tolerations",
        label: "Tolerations",
        type: "textarea",
        hint: "JSON array of toleration objects",
        group: "Kubernetes",
      },
      {
        key: "labels",
        label: "Labels",
        type: "textarea",
        hint: "key=value pairs, one per line. Extra labels added to Job metadata.",
        group: "Kubernetes",
      },
      {
        key: "ttlSecondsAfterFinished",
        label: "TTL After Finished",
        type: "number",
        default: 300,
        hint: "Auto-cleanup delay in seconds after Job completes",
        group: "Kubernetes",
      },
      {
        key: "retainJobs",
        label: "Retain Jobs",
        type: "toggle",
        hint: "Skip cleanup on completion for debugging",
        group: "Kubernetes",
      },
      // Docker-in-Docker sidecar — opt-in. When enabled, a docker:dind
      // sidecar runs alongside the agent container and exposes
      // /var/run/docker.sock to it. Required for `docker build`,
      // `kind create cluster`, and similar tooling. Pod becomes privileged.
      {
        key: "enableDocker",
        label: "Enable Docker (DinD sidecar)",
        type: "toggle",
        default: false,
        hint: "Add a docker:dind sidecar that exposes /var/run/docker.sock to the agent. Required for `docker build` and `kind create cluster`. Pod becomes privileged.",
        group: "Docker",
      },
      {
        key: "dockerImage",
        label: "DinD Image",
        type: "text",
        hint: "Container image for the DinD sidecar (default docker:28-dind). Only used when Enable Docker is on.",
        group: "Docker",
      },
      {
        key: "dockerCpuLimit",
        label: "DinD CPU Limit",
        type: "text",
        hint: "CPU limit for the DinD sidecar (default '4'). e.g. '4', '4000m'.",
        group: "Docker",
      },
      {
        key: "dockerMemoryLimit",
        label: "DinD Memory Limit",
        type: "text",
        hint: "Memory limit for the DinD sidecar (default '8Gi'). e.g. '4Gi', '8Gi'.",
        group: "Docker",
      },

      // Operational fields (timeoutSec and graceSec are provided by the platform)
    ],
  };
}
