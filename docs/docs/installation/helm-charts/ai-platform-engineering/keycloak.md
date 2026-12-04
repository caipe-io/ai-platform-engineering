---
id: keycloak-chart
sidebar_label: keycloak
---

:::caution Auto-generated
This page is auto-generated from the Helm chart source. Do not edit directly.
Regenerate with `make docs-helm-charts`.
:::

# keycloak

Keycloak identity provider for CAIPE RBAC, token exchange, and identity federation

| | |
|---|---|
| **Version** | `1.1.0` |
| **Type** | application |

## Quick Start

```bash
# Add and install the chart
helm install keycloak oci://ghcr.io/caipe-io/charts/keycloak --version 1.1.0

# Upgrade an existing release
helm upgrade keycloak oci://ghcr.io/caipe-io/charts/keycloak --version 1.1.0
```

## Customizing Values

Override default values using `--set` flags or a custom values file:

```bash
# Override individual values
helm install keycloak oci://ghcr.io/caipe-io/charts/keycloak --version 1.1.0 \
  --set replicaCount=2

# Use a custom values file
helm install keycloak oci://ghcr.io/caipe-io/charts/keycloak --version 1.1.0 \
  -f custom-values.yaml

# Show all configurable values
helm show values oci://ghcr.io/caipe-io/charts/keycloak --version 1.1.0
```

## Reading the Values Table

| Column | Meaning |
|--------|---------|
| **Key** | Dot-separated path into `values.yaml` (e.g. `image.repository`) |
| **Type** | Go/Helm data type (`string`, `int`, `bool`, `object`, `list`) |
| **Default** | Value used when not overridden |
| **Description** | What the parameter controls |

## Values

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| admin.externalSecret.enabled | bool | `false` |  |
| admin.externalSecret.refreshInterval | string | `"1h"` |  |
| admin.externalSecret.remoteRefs.password.key | string | `""` |  |
| admin.externalSecret.remoteRefs.password.property | string | `""` |  |
| admin.externalSecret.remoteRefs.username.key | string | `""` |  |
| admin.externalSecret.remoteRefs.username.property | string | `""` |  |
| admin.externalSecret.secretStoreRef.kind | string | `"ClusterSecretStore"` |  |
| admin.externalSecret.secretStoreRef.name | string | `"vault"` |  |
| admin.frontendUrl | string | `""` |  |
| admin.password | string | `""` |  |
| admin.secretRef | string | `""` |  |
| admin.username | string | `"admin"` |  |
| affinity | object | `{}` |  |
| authReconcile.adminApiClients | list | `["caipe-platform"]` | Admin API service clients that need the built-in kc-admin-api default scope. |
| authReconcile.enabled | bool | `true` |  |
| authReconcile.hook.argocdHook | string | `"PreSync"` |  |
| authReconcile.hook.argocdHookDeletePolicy | string | `"BeforeHookCreation,HookSucceeded"` |  |
| authReconcile.hook.argocdSyncWave | string | `"-10"` |  |
| authReconcile.hook.helmHook | string | `"post-install,pre-upgrade"` |  |
| authReconcile.hook.helmHookDeletePolicy | string | `"before-hook-creation,hook-succeeded"` |  |
| authReconcile.hook.helmHookWeight | string | `"-10"` |  |
| bootstrapAdminEmails | string | `""` |  |
| cliClient.accessTokenLifespan | int | `28800` |  |
| cliClient.clientId | string | `"caipe-cli"` |  |
| cliClient.redirectUris[0] | string | `"http://localhost:8085"` |  |
| cliClient.redirectUris[1] | string | `"http://localhost:8085/*"` |  |
| cliClient.redirectUris[2] | string | `"http://127.0.0.1:8085"` |  |
| cliClient.redirectUris[3] | string | `"http://127.0.0.1:8085/*"` |  |
| cliClient.webOrigins[0] | string | `"http://localhost:8085"` |  |
| cliClient.webOrigins[1] | string | `"http://127.0.0.1:8085"` |  |
| database.enabled | bool | `false` |  |
| database.existingSecret | string | `""` |  |
| database.existingSecretPasswordKey | string | `"password"` |  |
| database.externalSecret.enabled | bool | `false` |  |
| database.externalSecret.refreshInterval | string | `"1h"` |  |
| database.externalSecret.remoteRef.key | string | `""` |  |
| database.externalSecret.remoteRef.property | string | `""` |  |
| database.externalSecret.secretStoreRef.kind | string | `"ClusterSecretStore"` |  |
| database.externalSecret.secretStoreRef.name | string | `"vault"` |  |
| database.host | string | `""` |  |
| database.hostnameStrict | string | `"false"` |  |
| database.httpEnabled | string | `"true"` |  |
| database.name | string | `"keycloak"` |  |
| database.port | int | `5432` |  |
| database.username | string | `"keycloak"` |  |
| demoUsers.enabled | bool | `false` |  |
| env | object | `{}` |  |
| externalSecrets.apiVersion | string | `"v1beta1"` |  |
| externalSecrets.data | list | `[]` |  |
| externalSecrets.enabled | bool | `false` |  |
| externalSecrets.secretStoreRef.kind | string | `"ClusterSecretStore"` |  |
| externalSecrets.secretStoreRef.name | string | `"vault"` |  |
| externalSecretsApiVersion | string | `"v1beta1"` |  |
| features.adminFineGrainedAuthz | bool | `true` |  |
| features.tokenExchange | bool | `true` |  |
| fullnameOverride | string | `""` |  |
| idp.accessGroup | string | `""` |  |
| idp.adminGroup | string | `""` |  |
| idp.alias | string | `""` |  |
| idp.clientId | string | `""` |  |
| idp.displayName | string | `""` |  |
| idp.enabled | bool | `false` |  |
| idp.externalSecret.enabled | bool | `false` |  |
| idp.externalSecret.refreshInterval | string | `"1h"` |  |
| idp.externalSecret.remoteRef.key | string | `""` |  |
| idp.externalSecret.remoteRef.property | string | `""` |  |
| idp.externalSecret.secretStoreRef.kind | string | `"ClusterSecretStore"` |  |
| idp.externalSecret.secretStoreRef.name | string | `"vault"` |  |
| idp.forceRedirect | bool | `true` |  |
| idp.hook.argocdHook | string | `"PostSync"` |  |
| idp.hook.argocdHookDeletePolicy | string | `"BeforeHookCreation,HookSucceeded"` |  |
| idp.hook.argocdSyncWave | string | `"20"` |  |
| idp.hook.helmHookDeletePolicy | string | `"before-hook-creation,hook-succeeded"` |  |
| idp.issuer | string | `""` |  |
| idp.pkce.enabled | bool | `false` |  |
| idp.pkce.method | string | `"S256"` |  |
| idp.secretRef | string | `""` |  |
| image.pullPolicy | string | `"IfNotPresent"` |  |
| image.repository | string | `"quay.io/keycloak/keycloak"` |  |
| image.tag | string | `"26.8.2"` |  |
| ingress.annotations | object | `{}` | With F5 NGINX Ingress Controller, set `nginx.org/use-cluster-ip: "true"` if OIDC discovery or signing-key requests return HTTP 502 while the Keycloak Service is healthy. This routes requests through the Service's ClusterIP. For the parent chart, set this under `keycloak.ingress.annotations`. |
| ingress.className | string | `""` |  |
| ingress.enabled | bool | `false` |  |
| ingress.hosts[0].host | string | `"idp.local"` |  |
| ingress.hosts[0].paths[0].path | string | `"/realms/caipe"` |  |
| ingress.hosts[0].paths[0].pathType | string | `"Prefix"` |  |
| ingress.hosts[0].paths[1].path | string | `"/resources"` |  |
| ingress.hosts[0].paths[1].pathType | string | `"Prefix"` |  |
| ingress.tls | list | `[]` |  |
| initImage.pullPolicy | string | `"IfNotPresent"` |  |
| initImage.repository | string | `"ghcr.io/caipe-io/keycloak-init"` |  |
| initImage.tag | string | `""` |  |
| jobPodSecurityContext.runAsGroup | int | `65532` |  |
| jobPodSecurityContext.runAsNonRoot | bool | `true` |  |
| jobPodSecurityContext.runAsUser | int | `65532` |  |
| jobResources.limits.cpu | string | `"500m"` |  |
| jobResources.limits.memory | string | `"512Mi"` |  |
| jobResources.requests.cpu | string | `"100m"` |  |
| jobResources.requests.memory | string | `"128Mi"` |  |
| jobSecurityContext.allowPrivilegeEscalation | bool | `false` |  |
| jobSecurityContext.capabilities.drop[0] | string | `"ALL"` |  |
| jobSecurityContext.runAsGroup | int | `65532` |  |
| jobSecurityContext.runAsNonRoot | bool | `true` |  |
| jobSecurityContext.runAsUser | int | `65532` |  |
| jobSecurityContext.seccompProfile.type | string | `"RuntimeDefault"` |  |
| mcpDcr.enabled | bool | `false` |  |
| mcpDcr.platformClientIds[0] | string | `"caipe-ui"` |  |
| mcpDcr.platformClientIds[1] | string | `"caipe-cli"` |  |
| mcpDcr.platformClientIds[2] | string | `"caipe-platform"` |  |
| mcpDcr.platformClientIds[3] | string | `"caipe-slack-bot"` |  |
| mcpDcr.platformClientIds[4] | string | `"caipe-webex-bot"` |  |
| mcpDcr.platformClientIds[5] | string | `"caipe-scheduler-runner"` |  |
| mcpDcr.platformClientIds[6] | string | `"caipe-webex-bot-admin"` |  |
| mcpDcr.platformClientIds[7] | string | `"caipe-rag-ingestor"` |  |
| mcpDcr.resourceClientId | string | `"caipe-mcp-dcr"` |  |
| mcpDcr.resourceUrl | string | `""` |  |
| nameOverride | string | `""` |  |
| nodeSelector | object | `{}` |  |
| platformClient.externalSecret.enabled | bool | `false` |  |
| platformClient.externalSecret.refreshInterval | string | `"1h"` |  |
| platformClient.externalSecret.remoteRef.key | string | `""` |  |
| platformClient.externalSecret.remoteRef.property | string | `""` |  |
| platformClient.externalSecret.secretStoreRef.kind | string | `"ClusterSecretStore"` |  |
| platformClient.externalSecret.secretStoreRef.name | string | `"vault"` |  |
| platformClient.secretKey | string | `"OIDC_CLIENT_SECRET"` |  |
| platformClient.secretRef | string | `""` |  |
| podAnnotations | object | `{}` |  |
| podDisruptionBudget.annotations | object | `{}` |  |
| podDisruptionBudget.enabled | bool | `false` |  |
| podDisruptionBudget.maxUnavailable | int | `1` |  |
| podSecurityContext.runAsNonRoot | bool | `true` |  |
| realm.accessTokenLifespan | int | `3600` |  |
| realm.accessTokenLifespanForImplicitFlow | int | `900` |  |
| realm.name | string | `"caipe"` |  |
| realm.sslRequired | string | `"external"` |  |
| realm.ssoSessionIdleTimeout | int | `28800` |  |
| realm.ssoSessionMaxLifespan | int | `86400` |  |
| replicaCount | int | `1` |  |
| resources.limits.cpu | string | `"1"` |  |
| resources.limits.memory | string | `"2Gi"` |  |
| resources.requests.cpu | string | `"250m"` |  |
| resources.requests.memory | string | `"1Gi"` |  |
| schedulerTokenExchange.botClientId | string | `"caipe-scheduler-runner"` |  |
| schedulerTokenExchange.botClientSecret | string | `""` |  |
| schedulerTokenExchange.enabled | bool | `true` |  |
| schedulerTokenExchange.externalSecret.enabled | bool | `false` |  |
| schedulerTokenExchange.externalSecret.refreshInterval | string | `"1h"` |  |
| schedulerTokenExchange.externalSecret.remoteRef.key | string | `""` |  |
| schedulerTokenExchange.externalSecret.remoteRef.property | string | `""` |  |
| schedulerTokenExchange.externalSecret.secretStoreRef.kind | string | `"ClusterSecretStore"` |  |
| schedulerTokenExchange.externalSecret.secretStoreRef.name | string | `"vault"` |  |
| schedulerTokenExchange.secretRef | string | `""` |  |
| securityContext.allowPrivilegeEscalation | bool | `false` |  |
| securityContext.capabilities.drop[0] | string | `"ALL"` |  |
| securityContext.runAsNonRoot | bool | `true` |  |
| securityContext.seccompProfile.type | string | `"RuntimeDefault"` |  |
| service.port | int | `8080` |  |
| service.type | string | `"ClusterIP"` |  |
| serviceAccount.annotations | object | `{}` |  |
| serviceAccount.automount | bool | `false` |  |
| serviceAccount.create | bool | `true` |  |
| serviceAccount.name | string | `""` |  |
| strictClientSecrets | bool | `false` |  |
| theme.brandName | string | `"CAIPE"` |  |
| theme.colors.alertErrorBorder | string | `"#ef5350"` |  |
| theme.colors.background | string | `"linear-gradient(135deg, #0a0a0a 0%, #1a1a2e 50%, #16213e 100%)"` |  |
| theme.colors.cardShadow | string | `"0 8px 32px rgba(0, 0, 0, 0.4)"` |  |
| theme.colors.dividerText | string | `"#888"` |  |
| theme.colors.inputBorder | string | `"#333"` |  |
| theme.colors.primary | string | `"#00bcd4"` |  |
| theme.colors.primaryHover | string | `"#00acc1"` |  |
| theme.colors.socialBackground | string | `"#1e1e2e"` |  |
| theme.colors.socialBorder | string | `"#333"` |  |
| theme.colors.socialHoverBackground | string | `"#2a2a3e"` |  |
| theme.colors.socialHoverText | string | `"#fff"` |  |
| theme.colors.socialText | string | `"#e0e0e0"` |  |
| theme.enabled | bool | `true` |  |
| theme.existingConfigMap | string | `""` |  |
| theme.files.css | string | `""` |  |
| theme.files.logoSvg | string | `""` |  |
| theme.files.themeProperties | string | `""` |  |
| theme.items[0].key | string | `"theme.properties"` |  |
| theme.items[0].path | string | `"login/theme.properties"` |  |
| theme.items[1].key | string | `"caipe.css"` |  |
| theme.items[1].path | string | `"login/resources/css/caipe.css"` |  |
| theme.items[2].key | string | `"logo.svg"` |  |
| theme.items[2].path | string | `"login/resources/img/logo.svg"` |  |
| theme.name | string | `"caipe"` |  |
| tokenExchange.botClientId | string | `"caipe-slack-bot"` |  |
| tokenExchange.botClientSecret | string | `""` |  |
| tokenExchange.enabled | bool | `true` |  |
| tokenExchange.externalSecret.enabled | bool | `false` |  |
| tokenExchange.externalSecret.refreshInterval | string | `"1h"` |  |
| tokenExchange.externalSecret.remoteRef.key | string | `""` |  |
| tokenExchange.externalSecret.remoteRef.property | string | `""` |  |
| tokenExchange.externalSecret.secretStoreRef.kind | string | `"ClusterSecretStore"` |  |
| tokenExchange.externalSecret.secretStoreRef.name | string | `"vault"` |  |
| tokenExchange.hook.argocdHook | string | `"PostSync"` |  |
| tokenExchange.hook.argocdHookDeletePolicy | string | `"BeforeHookCreation,HookSucceeded"` |  |
| tokenExchange.hook.argocdSyncWave | string | `"10"` |  |
| tokenExchange.hook.helmHook | string | `"post-install,post-upgrade"` |  |
| tokenExchange.hook.helmHookDeletePolicy | string | `"before-hook-creation,hook-succeeded"` |  |
| tokenExchange.hook.helmHookWeight | string | `"10"` |  |
| tokenExchange.openfgaHttp | string | `""` |  |
| tokenExchange.openfgaStoreName | string | `"caipe-openfga"` |  |
| tokenExchange.secretRef | string | `""` |  |
| tolerations | list | `[]` |  |
| uiClient.externalSecret.enabled | bool | `false` |  |
| uiClient.externalSecret.refreshInterval | string | `"1h"` |  |
| uiClient.externalSecret.remoteRef.key | string | `""` |  |
| uiClient.externalSecret.remoteRef.property | string | `""` |  |
| uiClient.externalSecret.secretStoreRef.kind | string | `"ClusterSecretStore"` |  |
| uiClient.externalSecret.secretStoreRef.name | string | `"vault"` |  |
| uiClient.redirectUris[0] | string | `"http://localhost:3000/*"` |  |
| uiClient.secretKey | string | `"OIDC_CLIENT_SECRET"` |  |
| uiClient.secretRef | string | `""` |  |
| uiClient.webOrigins[0] | string | `"http://localhost:3000"` |  |
| userProfile.customAttributes[0].displayName | string | `"Slack User ID"` |  |
| userProfile.customAttributes[0].name | string | `"slack_user_id"` |  |
| userProfile.customAttributes[0].permissions.edit[0] | string | `"admin"` |  |
| userProfile.customAttributes[0].permissions.view[0] | string | `"admin"` |  |
| userProfile.customAttributes[1].displayName | string | `"Webex User ID"` |  |
| userProfile.customAttributes[1].name | string | `"webex_user_id"` |  |
| userProfile.customAttributes[1].permissions.edit[0] | string | `"admin"` |  |
| userProfile.customAttributes[1].permissions.view[0] | string | `"admin"` |  |
| userProfile.unmanagedAttributePolicy | string | `"ADMIN_EDIT"` |  |
| volumeMounts | list | `[]` |  |
| volumes | list | `[]` |  |
| webexTokenExchange.botClientId | string | `"caipe-webex-bot"` |  |
| webexTokenExchange.botClientSecret | string | `""` |  |
| webexTokenExchange.enabled | bool | `true` |  |
| webexTokenExchange.externalSecret.enabled | bool | `false` |  |
| webexTokenExchange.externalSecret.refreshInterval | string | `"1h"` |  |
| webexTokenExchange.externalSecret.remoteRef.key | string | `""` |  |
| webexTokenExchange.externalSecret.remoteRef.property | string | `""` |  |
| webexTokenExchange.externalSecret.secretStoreRef.kind | string | `"ClusterSecretStore"` |  |
| webexTokenExchange.externalSecret.secretStoreRef.name | string | `"vault"` |  |
| webexTokenExchange.secretRef | string | `""` |  |
