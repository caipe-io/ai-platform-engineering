---
sidebar_position: 4
---

# Helm

Deploy AI Platform Engineering on any Kubernetes cluster using the official Helm chart published to GitHub Container Registry.

## Prerequisites

- [Helm 3](https://helm.sh/docs/intro/install/)
- [kubectl](https://kubernetes.io/docs/tasks/tools/) configured against your cluster
- A running cluster ([Minikube](https://minikube.sigs.k8s.io/docs/start/), Kind, EKS, GKE, AKS, etc.)

## Upgrading RAG to 1.6

Deployments that previously stored RAG state in Redis must complete the
[1.5.x Redis-to-MongoDB cutover](https://github.com/caipe-io/ai-platform-engineering/blob/main/ai_platform_engineering/knowledge_bases/rag/MONGODB_MIGRATION.md)
and verify ingestion before applying the 1.6 chart. Keep the existing
`global.rag.mongodb` Secret, database, and CA settings during the upgrade.

Remove the legacy `rag-stack.rag-redis` and `global.rag.redisMigration`
values. Preserve the verified external backup and check the installed 1.5.x
manifest for the `helm.sh/resource-policy: keep` annotation on any legacy
Redis PVC before an upgrade prunes the Redis workload. The optional
`caipe-redis` platform cache has separate configuration and storage.

## Chart registry

The chart is published as an OCI artifact:

```
oci://ghcr.io/cnoe-io/charts/ai-platform-engineering
```

Browse available versions (stable releases only, no RCs):
👉 **[ghcr.io/cnoe-io/charts/ai-platform-engineering](https://github.com/caipe-io/ai-platform-engineering/pkgs/container/charts%2Fai-platform-engineering)**

## Chart structure

```
ai-platform-engineering/        # Parent chart
├── README.md                   # Full parameter reference
└── charts/
    ├── dynamic-agents/         # Dynamic-agent chat runtime
    │   └── README.md
    ├── mcp-server/             # Generic MCP server subchart (aliased per integration)
    │   └── README.md
    ├── caipe-ui/               # CAIPE web UI (optional)
    └── rag-stack/              # RAG pipeline (optional)
```

Full parameter tables for each chart (auto-generated — regenerate with `make docs-helm-charts`):

- [ai-platform-engineering](./helm-charts/ai-platform-engineering/) — parent chart (global values, agent selection)
- [mcp-server](./helm-charts/ai-platform-engineering/mcp-server-chart) — per-integration MCP server subchart
- [caipe-ui](./helm-charts/ai-platform-engineering/caipe-ui-chart) — UI subchart values
- [caipe-ui-mongodb](./helm-charts/ai-platform-engineering/caipe-ui-mongodb-chart) — MongoDB for UI persistence
- [dynamic-agents](./helm-charts/ai-platform-engineering/dynamic-agents-chart) — dynamic agent builder service
- [slack-bot](./helm-charts/ai-platform-engineering/slack-bot-chart) — Slack bot integration
- [rag-stack](./helm-charts/rag-stack/) — RAG knowledge base (parent chart)
- [rag-server](./helm-charts/rag-stack/rag-server-chart) — RAG server
- [rag-ingestors](./helm-charts/rag-stack/rag-ingestors-chart) — data ingestors
- [agent-ontology](./helm-charts/rag-stack/agent-ontology-chart) — Graph RAG ontology agent

## Step 1 — Get example values files

Pull the chart locally to access the bundled example values files:

```bash
helm pull oci://ghcr.io/cnoe-io/charts/ai-platform-engineering --version <VERSION> --untar
```

Replace `<VERSION>` with the latest stable version from the [registry page](https://github.com/caipe-io/ai-platform-engineering/pkgs/container/charts%2Fai-platform-engineering).

## Step 2 — Configure secrets

Choose one of three approaches to provide API keys and agent credentials.

### Option A — Direct values file (development)

```bash
cp ai-platform-engineering/values-secrets.yaml.example values-secrets.yaml
# Edit values-secrets.yaml with your LLM keys and agent credentials
```

> Never commit `values-secrets.yaml`.

### Option B — Existing Kubernetes Secrets

If your secrets are already in the cluster:

```yaml
# values.yaml
mcp-argocd:
  agentSecrets:
    secretName: "my-existing-secret"
```

### Option C — External Secrets Operator (recommended for production)

```bash
cp ai-platform-engineering/values-external-secrets.yaml.example values-external-secrets.yaml
# Edit to point at your Vault / AWS Secrets Manager / GCP Secret Manager store
```

MCP ExternalSecrets retain `v1beta1` as the default for compatibility. If your
cluster serves only `external-secrets.io/v1`, set this explicitly in your values file:

```yaml
global:
  externalSecrets:
    apiVersion: v1
```

- This setting works with both the parent chart and standalone `mcp-server` installs.
- The primary parameter is empty by default, so the legacy
  `global.llmSecrets.externalSecrets.apiVersion: v1` setting also works on its own.
- A nonempty `global.externalSecrets.apiVersion` takes precedence over the legacy
  setting, including an explicit `v1beta1` override.
- Keep `apiVersion: v1beta1` for clusters that require that version.

For an existing Helm release, switch to `v1` while the cluster still serves
`v1beta1`. If `v1beta1` has already been removed and Helm cannot read the previous
release manifest, follow [Helm's release-manifest migration guidance](https://helm.sh/docs/v3/topics/kubernetes_apis/#updating-api-versions-of-a-release-manifest)
before retrying the upgrade. Changing values alone does not update the stored
manifest, and releases migrated to `v1` should not be rolled back to a chart that
requires the removed API version.

## Step 3 — Choose agents

MCP integrations are enabled via Helm tags. Common profiles:

| Tag | MCP integrations included |
|---|---|
| `basic` | argocd, backstage, github |
| `complete` | broad MCP set |
| Individual | `mcp-argocd`, `mcp-github`, `mcp-jira`, `mcp-slack`, ... |

## Step 4 — Install

```bash
# Minimal chart install
helm install ai-platform-engineering \
  oci://ghcr.io/cnoe-io/charts/ai-platform-engineering \
  --version <VERSION> \
  --values values-secrets.yaml

# With basic MCP integrations
helm install ai-platform-engineering \
  oci://ghcr.io/cnoe-io/charts/ai-platform-engineering \
  --version <VERSION> \
  --values values-secrets.yaml \
  --set tags.basic=true

# With External Secrets Operator
helm install ai-platform-engineering \
  oci://ghcr.io/cnoe-io/charts/ai-platform-engineering \
  --version <VERSION> \
  --values values-external-secrets.yaml
```

## Step 5 — Verify

```bash
kubectl get pods
kubectl get services
```

Wait for pods to reach `Running` / `1/1 Ready`.

## Step 6 — Access

### Port-forward (quickest)

```bash
kubectl port-forward service/ai-platform-engineering-dynamic-agents 8001:8001
```

Then access the runtime health endpoint:

```bash
curl http://localhost:8001/health
```

### Ingress (domain access)

```bash
# Enable ingress on Minikube
minikube addons enable ingress

# Deploy with ingress
helm upgrade ai-platform-engineering \
  oci://ghcr.io/cnoe-io/charts/ai-platform-engineering \
  --version <VERSION> \
  --values values-secrets.yaml \
  --values ai-platform-engineering/values-ingress.yaml.example

# Add Minikube IP to /etc/hosts
echo "$(minikube ip) dynamic-agents.local" | sudo tee -a /etc/hosts
```

## Upgrade and uninstall

```bash
# Upgrade to a new version
helm upgrade ai-platform-engineering \
  oci://ghcr.io/cnoe-io/charts/ai-platform-engineering \
  --version <NEW_VERSION> \
  --values values-secrets.yaml

# Uninstall
helm uninstall ai-platform-engineering
```

## Prompt configuration

| Value | Description |
|---|---|
| `promptConfigType: default` | Balanced orchestrator, general use (default) |
| `promptConfigType: deep_agent` | Strict zero-hallucination mode for production |
| `promptConfig: \|` | Provide a fully custom prompt config inline |

```bash
helm install ai-platform-engineering \
  oci://ghcr.io/cnoe-io/charts/ai-platform-engineering \
  --version <VERSION> \
  --values values-secrets.yaml \
  --set promptConfigType=deep_agent
```

## Persistence

See the [Persistence](./persistence.md) page for MongoDB-backed chat and dynamic-agent runtime state.

### Quick start

```yaml
# values-persistence.yaml
tags:
  caipe-ui: true
  dynamic-agents: true

caipe-ui:
  mongodb:
    enabled: true

dynamic-agents:
  config:
    MONGODB_DATABASE: caipe
```

```bash
helm install ai-platform-engineering \
  oci://ghcr.io/cnoe-io/charts/ai-platform-engineering \
  --version <VERSION> \
  --values values-secrets.yaml \
  --values values-persistence.yaml
```

Or as `--set` flags:

```bash
helm install ai-platform-engineering \
  oci://ghcr.io/cnoe-io/charts/ai-platform-engineering \
  --version <VERSION> \
  --values values-secrets.yaml \
  --set tags.caipe-ui=true \
  --set tags.dynamic-agents=true \
  --set caipe-ui.mongodb.enabled=true \
  --set dynamic-agents.config.MONGODB_DATABASE=caipe
```

## Optional components

| Component | Helm flag | Notes |
|---|---|---|
| RAG stack | `--set tags.rag-stack=true` | Milvus, Langfuse, embedding server |
| CAIPE UI | `--set tags.caipe-ui=true` | Web chat UI |
| MongoDB persistence | `--set caipe-ui.mongodb.enabled=true` | See [Persistence](./persistence.md) |
| Slack bot | `--set tags.slack-bot=true` | Slack client (not an agent) |

## Security notes

- Use Kubernetes Secrets or the External Secrets Operator for credentials — never inline plaintext in committed files.
- Rotate LLM API keys regularly.
- Use HTTPS in production (configure TLS in `ingress.tls`).
