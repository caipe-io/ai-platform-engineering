{{/*
Shared LLM gateway wiring (global.llmGateway). Keep identical copies in the dynamic-agents and
caipe-ui subcharts so each renders standalone; tests/test_llm_gateway_helm.py checks they match.

global.llmGateway.enabled is authoritative. An omitted block or key resolves to false. A
subchart's own config.LLM_GATEWAY_ENABLED may repeat the global value; any other value fails
the render. The switch is always rendered as one explicit container env entry, so imported
ConfigMaps or Secrets (envFrom) cannot override it.
*/}}

{{/* Normalise a switch value to "true", "false" or "" (unset). Fails on anything else. */}}
{{- define "caipe.llmGateway.switchValue" -}}
{{- $raw := .value | toString | trim | lower -}}
{{- if or (eq $raw "") (eq $raw "<nil>") -}}
{{- else if or (eq $raw "true") (eq $raw "false") -}}
{{- $raw -}}
{{- else -}}
{{- fail (printf "%s must be true or false, got %q" .name (.value | toString)) -}}
{{- end -}}
{{- end -}}

{{/* Resolved switch for a subchart context: "true" or "false". */}}
{{- define "caipe.llmGateway.enabled" -}}
{{- $gateway := dig "llmGateway" dict (.Values.global | default dict) -}}
{{- $global := include "caipe.llmGateway.switchValue" (dict "name" "global.llmGateway.enabled" "value" (dig "enabled" "" $gateway)) | default "false" -}}
{{- $local := include "caipe.llmGateway.switchValue" (dict "name" (printf "%s.config.LLM_GATEWAY_ENABLED" .Chart.Name) "value" (dig "LLM_GATEWAY_ENABLED" "" (.Values.config | default dict))) -}}
{{- if and $local (ne $local $global) -}}
{{- fail (printf "%s.config.LLM_GATEWAY_ENABLED=%s conflicts with global.llmGateway.enabled=%s; remove the local value or make them match" .Chart.Name $local $global) -}}
{{- end -}}
{{- $global -}}
{{- end -}}

{{/*
Container env entries. Pass (dict "ctx" . "bff" true) for the UI backend; only the BFF
receives the management adapter. Global strings are skipped when the subchart's own config
sets the same key, so explicit subchart settings keep precedence.
*/}}
{{- define "caipe.llmGateway.env" -}}
{{- $ctx := .ctx -}}
{{- $gateway := dig "llmGateway" dict ($ctx.Values.global | default dict) -}}
{{- $config := $ctx.Values.config | default dict -}}
{{- $settings := dict "LLM_GATEWAY_BASE_URL" "baseUrl" "LLM_GATEWAY_AUTH" "auth" "LLM_GATEWAY_AUDIENCE" "audience" "LLM_GATEWAY_DEFAULT_TEAM" "defaultTeam" -}}
{{- if .bff -}}
{{- $_ := set $settings "LLM_GATEWAY_ADAPTER" "adapter" -}}
{{- end }}
- name: LLM_GATEWAY_ENABLED
  value: {{ include "caipe.llmGateway.enabled" $ctx | quote }}
{{- range $env := keys $settings | sortAlpha }}
{{- $value := dig (get $settings $env) "" $gateway | toString | trim -}}
{{- if and $value (eq (dig $env "" $config | toString) "") }}
- name: {{ $env }}
  value: {{ $value | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/* BFF-only envFrom entry for the gateway management credential, when configured. */}}
{{- define "caipe.llmGateway.adminCredentialEnvFrom" -}}
{{- $secret := dig "llmGateway" "adminCredential" "existingSecret" "" (.Values.global | default dict) -}}
{{- if $secret }}
- secretRef:
    name: {{ $secret | quote }}
{{- end }}
{{- end -}}
