---
sidebar_position: 2
---

# Deploy CAIPE with Helm

Use the Helm chart to run CAIPE on any Kubernetes cluster — EKS, GKE, AKS, KinD, or self-managed.

:::tip Need a cluster first?
If you don't have a Kubernetes cluster yet, see [Cluster Setup](./cluster-setup.md) for KinD (local, no cloud account needed) and AWS EKS instructions. Return here once `kubectl get nodes` shows nodes in `Ready` state.
:::

## Prerequisites

| Requirement | Notes |
|-------------|-------|
| Kubernetes 1.28+ | [Set one up](./cluster-setup.md) if needed |
| `kubectl` | Configured against your cluster |
| Helm 3 | `helm version` to verify |
| LLM credentials | OpenAI, Azure OpenAI, or AWS Bedrock |

---

## Starting RAG on 1.7

For the first start of a **new** RAG database, set
`global.rag.mongodb.initialize=true`. Remove this setting after the
first successful start. Leave it disabled for existing deployments.
The RAG process reads the database marker using its application credentials.
Helm needs no access to MongoDB.

## Upgrading RAG to 1.7

Deployments that previously stored RAG state in Redis must complete the
[1.5.x or 1.6.x Redis-to-MongoDB cutover](https://github.com/caipe-io/ai-platform-engineering/blob/main/ai_platform_engineering/knowledge_bases/rag/MONGODB_MIGRATION.md)
and verify ingestion before applying the 1.7 chart. Keep the existing
`global.rag.mongodb` Secret, database, and CA settings during the upgrade.

Do not jump straight from 1.4. A RAG startup error cannot undo Helm
resource deletion. Remove the legacy `rag-stack.rag-redis`, `global.rag.redis`
and `global.rag.redisMigration`
values. Preserve the verified external backup and check the installed pre-upgrade
manifest for the `helm.sh/resource-policy: keep` annotation on any legacy
Redis PVC before an upgrade prunes the Redis workload. The optional
`caipe-redis` platform cache has separate configuration and storage.

## Configure Secrets

Create the namespace and secrets before running the Helm install. The commands
below are safe to repeat.

```bash
kubectl create namespace ai-platform-engineering \
  --dry-run=client -o yaml | kubectl apply -f -
```

### LLM credentials

Pick the provider you're using:

**OpenAI**
```bash
kubectl create secret generic llm-secret \
  -n ai-platform-engineering \
  --from-literal=LLM_PROVIDER=openai \
  --from-literal=OPENAI_API_KEY=<token> \
  --from-literal=OPENAI_MODEL_NAME=gpt-4o \
  --dry-run=client -o yaml | kubectl apply -f -
```

**Azure OpenAI**
```bash
kubectl create secret generic llm-secret \
  -n ai-platform-engineering \
  --from-literal=LLM_PROVIDER=azure-openai \
  --from-literal=AZURE_OPENAI_API_KEY=<token> \
  --from-literal=AZURE_OPENAI_ENDPOINT=https://example.openai.azure.com \
  --from-literal=AZURE_OPENAI_API_VERSION=2025-03-01-preview \
  --from-literal=AZURE_OPENAI_DEPLOYMENT=gpt-4o \
  --dry-run=client -o yaml | kubectl apply -f -
```

**AWS Bedrock**
```bash
kubectl create secret generic llm-secret \
  -n ai-platform-engineering \
  --from-literal=LLM_PROVIDER=aws-bedrock \
  --from-literal=AWS_ACCESS_KEY_ID=<access-key> \
  --from-literal=AWS_SECRET_ACCESS_KEY=<secret-key> \
  --from-literal=AWS_REGION=us-east-1 \
  --from-literal=AWS_BEDROCK_MODEL_ID=us.amazon.nova-pro-v1:0 \
  --from-literal=AWS_BEDROCK_PROVIDER=amazon \
  --dry-run=client -o yaml | kubectl apply -f -
```

### MCP server credentials

Create only the secrets for MCP servers you plan to enable:

```bash
kubectl create secret generic github-secret \
  -n ai-platform-engineering \
  --from-literal=GITHUB_PERSONAL_ACCESS_TOKEN=<token> \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic argocd-secret \
  -n ai-platform-engineering \
  --from-literal=ARGOCD_TOKEN=<token> \
  --from-literal=ARGOCD_API_URL=https://argocd.example.com \
  --from-literal=ARGOCD_VERIFY_SSL=true \
  --dry-run=client -o yaml | kubectl apply -f -
```

Dynamic Agents and the CAIPE UI both need MongoDB-compatible persistence. For
a local evaluation, enable the bundled MongoDB and provide its connection URI
through a shared Secret. Use a managed MongoDB or DocumentDB connection for
production instead of the placeholder credentials shown here.

```bash
kubectl create secret generic caipe-runtime-secret \
  -n ai-platform-engineering \
  --from-literal=MONGODB_URI='mongodb://admin:changeme@ai-platform-engineering-mongodb:27017/caipe?authSource=admin' \
  --dry-run=client -o yaml | kubectl apply -f -
```

### Existing Secrets and External Secrets Operator

If you already provision credentials, point the workloads at the existing
Secrets with `dynamic-agents.llmSecret`, `mcp-<name>.agentSecrets.secretName`,
and the `existingSecret` values for the UI and Dynamic Agents. For development,
the chart also offers a [values file example](https://github.com/caipe-io/ai-platform-engineering/blob/main/charts/ai-platform-engineering/values-secrets.yaml.example).
Keep any populated values file out of Git.

With External Secrets Operator, create a `SecretStore` or `ClusterSecretStore`
first. Enable `global.externalSecrets.enabled`, set `global.externalSecrets.secretStoreRef`,
and map the provider keys listed above under `global.llmSecrets.externalSecrets.data`.
Use the same `global.llmSecrets.secretName` for the generated Secret and the
workloads that use it.

```yaml
global:
  externalSecrets:
    enabled: true
    apiVersion: v1
    secretStoreRef:
      name: example-store
      kind: ClusterSecretStore
  llmSecrets:
    secretName: llm-secret
    externalSecrets:
      data:
        - secretKey: OPENAI_API_KEY
          remoteRef:
            key: example/llm
            property: api-key
```

Add the remaining provider keys before installing. Select the API version served
by your cluster. An explicit `global.externalSecrets.apiVersion` takes precedence
over `global.llmSecrets.externalSecrets.apiVersion`. With both unset, the chart
uses `v1beta1` for compatibility. Upgrade existing releases before the old API
is removed. If Helm can no longer read the previous manifest, follow the
[Helm API migration guide](https://helm.sh/docs/topics/kubernetes_apis/#updating-api-versions-of-a-release-manifest).

---

## Install from OCI

The chart is published as an OCI artifact in the `caipe-io` registry. Set the
release version you want to install, then verify that it is available:

```bash
export CAIPE_CHART=oci://ghcr.io/caipe-io/charts/ai-platform-engineering
export CAIPE_VERSION=1.1.0  # replace with the release you want to install

helm show chart "${CAIPE_CHART}" --version "${CAIPE_VERSION}"
```

Minimal install — UI, Dynamic Agents, bundled MongoDB, and a starter MCP
server:

```bash
helm upgrade --install ai-platform-engineering "${CAIPE_CHART}" \
  --version "${CAIPE_VERSION}" \
  --namespace ai-platform-engineering \
  --create-namespace \
  --set-string tags.caipe-ui=true \
  --set-string tags.dynamic-agents=true \
  --set-string tags.mcp-netutils=true \
  --set-string caipe-ui.mongodb.enabled=true \
  --set-string caipe-ui.config.DYNAMIC_AGENTS_ENABLED=true \
  --set-string caipe-ui.existingSecret=caipe-runtime-secret \
  --set-string dynamic-agents.existingSecret=caipe-runtime-secret \
  --set-string dynamic-agents.llmSecret=llm-secret
```

MongoDB remains the default. For the opt-in DocumentDB values and required
shared `MONGODB_URI` Secret, see [Persistence](../../installation/persistence.md).

With GitHub, ArgoCD, and RAG:

```bash
helm upgrade --install ai-platform-engineering "${CAIPE_CHART}" \
  --version "${CAIPE_VERSION}" \
  --namespace ai-platform-engineering \
  --create-namespace \
  --set-string tags.caipe-ui=true \
  --set-string tags.dynamic-agents=true \
  --set-string tags.mcp-github=true \
  --set-string tags.mcp-argocd=true \
  --set-string tags.rag-stack=true \
  --set-string caipe-ui.mongodb.enabled=true \
  --set-string caipe-ui.config.DYNAMIC_AGENTS_ENABLED=true \
  --set-string caipe-ui.existingSecret=caipe-runtime-secret \
  --set-string dynamic-agents.existingSecret=caipe-runtime-secret \
  --set-string dynamic-agents.llmSecret=llm-secret \
  --set-string mcp-github.agentSecrets.secretName=github-secret \
  --set-string mcp-argocd.agentSecrets.secretName=argocd-secret
```

### Values file

```yaml
tags:
  caipe-ui: true
  dynamic-agents: true
  mcp-github: true
  mcp-argocd: true
  rag-stack: true

global:
  llmSecrets:
    secretName: llm-secret

caipe-ui:
  existingSecret: caipe-runtime-secret
  mongodb:
    enabled: true
  config:
    DYNAMIC_AGENTS_ENABLED: "true"
  # Optional: pre-seed model choices in the UI
  appConfig:
    models:
      - model_id: gpt-4o
        name: GPT-4o
        provider: openai
        enabled: true

dynamic-agents:
  existingSecret: caipe-runtime-secret
  llmSecret: llm-secret

mcp-github:
  agentSecrets:
    secretName: github-secret

mcp-argocd:
  agentSecrets:
    secretName: argocd-secret
```

```bash
helm upgrade --install ai-platform-engineering "${CAIPE_CHART}" \
  --version "${CAIPE_VERSION}" \
  --namespace ai-platform-engineering \
  --create-namespace \
  --values values.yaml
```

---

## Chart Components

| Component | Tag | Purpose |
|-----------|-----|---------|
| CAIPE UI | `tags.caipe-ui=true` | Web UI and BFF API |
| Dynamic Agents | `tags.dynamic-agents=true` | Chat, Agent Builder, workflows, checkpointed state |
| MCP servers | `tags.mcp-<name>=true` | Tool integrations exposed to agents |
| RAG stack | `tags.rag-stack=true` | Knowledge base and embeddings |
| Slack bot | `tags.slack-bot=true` | Slack integration |
| Webex bot | `tags.webex-bot=true` | Webex integration |

Available MCP tags: `mcp-argocd`, `mcp-aws`, `mcp-backstage`, `mcp-confluence`, `mcp-github`, `mcp-gitlab`, `mcp-jira`, `mcp-komodor`, `mcp-pagerduty`, `mcp-sharepoint`, `mcp-slack`, `mcp-splunk`, `mcp-victorops`, `mcp-webex`, `mcp-netutils`.

See the [parent chart reference](../../installation/helm-charts/ai-platform-engineering/index.md)
for the full parameter list, including [persistence](../../installation/persistence.md)
and ingress. The repository includes an [ingress values example](https://github.com/caipe-io/ai-platform-engineering/blob/main/charts/ai-platform-engineering/values-ingress.yaml.example).

---

## Verify

```bash
helm list -n ai-platform-engineering
kubectl get pods -n ai-platform-engineering
kubectl logs -n ai-platform-engineering -l app.kubernetes.io/name=dynamic-agents
```

---

## EKS Auto Mode node pools

For an EKS Auto Mode cluster, apply the RAG NodePool and the Auto Mode storage
class from the [EKS setup guide](../eks/setup.md). The optional values overlay
places RAG workloads on that pool and enables PodDisruptionBudgets for platform
services. Use it with your existing values and tags:

```bash
helm upgrade --install ai-platform-engineering "${CAIPE_CHART}" \
  --version "${CAIPE_VERSION}" \
  --namespace ai-platform-engineering \
  --create-namespace \
  --values values.yaml \
  --values charts/ai-platform-engineering/values-karpenter.yaml
```

The RAG pool uses on-demand memory-optimized instances. Other services use
the built-in `general-purpose` pool. A PodDisruptionBudget limits voluntary
evictions, but a single replica can still be unavailable during a node drain.
Use multiple replicas for uninterrupted service. See the
[NodePool guide](https://github.com/caipe-io/ai-platform-engineering/blob/main/deploy/eks/karpenter/README.md)
for verification and troubleshooting.

---

## Troubleshooting

- **Pods not starting**: `kubectl describe pod <pod> -n ai-platform-engineering`
- **Check rendered manifests**: `helm template ai-platform-engineering charts/ai-platform-engineering --values values.yaml`
- Ensure `tags.dynamic-agents=true` is set when Dynamic Agents should run
- MCP tag names use `mcp-*` prefix (e.g. `tags.mcp-github=true`)
