{{- /*
Agent Team (@team) sidecars. The BFF talks to the team worker over a Unix
socket in a shared memory volume; the worker reaches the actor broker the same
way. Keys, the node CA and the node client secret are mounted only into the
worker. Rendered when global.slimTeam.enabled is true.
*/ -}}

{{- define "caipe-ui.slimTeamEnabled" -}}
{{- if dig "slimTeam" "enabled" false (.Values.global | default dict) -}}true{{- end -}}
{{- end -}}

{{- define "caipe-ui.slimTeamValidate" -}}
{{- $t := .Values.slimTeam -}}
{{- if not $t.keysSecret }}{{ fail "global.slimTeam.enabled requires caipe-ui.slimTeam.keysSecret (coordinator.key and one <agent-id>.key per teammate)" }}{{ end }}
{{- if not $t.caSecret.name }}{{ fail "global.slimTeam.enabled requires caipe-ui.slimTeam.caSecret.name (the CA that signed the SLIM node certificate)" }}{{ end }}
{{- if not (hasPrefix "https://" ($t.tokenUrl | default "")) }}{{ fail "global.slimTeam.enabled requires an HTTPS caipe-ui.slimTeam.tokenUrl (the Keycloak token endpoint)" }}{{ end }}
{{- $roles := list "summarizer" "reviewer" "risk" "actions" "evidence" "editor" -}}
{{- range $agentId, $role := $t.profiles }}
{{- if not (has $role $roles) }}{{ fail (printf "caipe-ui.slimTeam.profiles.%s must be one of %s" $agentId (join ", " $roles)) }}{{ end }}
{{- end }}
{{- range $agentId, $_ := $t.identities }}
{{- if not (hasKey $t.profiles $agentId) }}{{ fail (printf "caipe-ui.slimTeam.identities.%s has no matching profile" $agentId) }}{{ end }}
{{- end }}
{{- end -}}

{{- define "caipe-ui.slimTeamNodeEndpoint" -}}
{{- .Values.slimTeam.nodeEndpoint | default (printf "%s:46357" (printf "%s-slim-node" .Release.Name | trunc 63 | trimSuffix "-")) -}}
{{- end -}}

{{- define "caipe-ui.slimTeamClientSecretName" -}}
{{- .Values.slimTeam.clientSecret.name | default (printf "%s-slim-team" (printf "%s-keycloak" .Release.Name | trunc 46 | trimSuffix "-")) -}}
{{- end -}}

{{- define "caipe-ui.slimTeamEnv" -}}
- name: CAIPE_SLIM_TEAM_SOCKET
  value: /run/slim-team/team.sock
- name: CAIPE_SLIM_TEAM_PROFILES
  value: {{ .Values.slimTeam.profiles | toJson | quote }}
- name: CAIPE_SLIM_TEAM_IDENTITIES
  value: {{ .Values.slimTeam.identities | toJson | quote }}
{{- end -}}

{{- define "caipe-ui.slimTeamMounts" -}}
- name: slim-team-socket
  mountPath: /run/slim-team
{{- end -}}

{{- define "caipe-ui.slimTeamContainerSecurity" -}}
securityContext:
  runAsNonRoot: true
  runAsUser: 65532
  runAsGroup: 65532
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: {drop: [ALL]}
  seccompProfile: {type: RuntimeDefault}
{{- end -}}

{{- define "caipe-ui.slimTeamContainers" -}}
{{- $t := .Values.slimTeam -}}
{{- $image := printf "%s:%s" $t.worker.image.repository ($t.worker.image.tag | default (include "caipe-ui.appVersion" .)) -}}
- name: slim-team-worker
  image: {{ $image | quote }}
  imagePullPolicy: {{ $t.worker.image.pullPolicy }}
  args: ["python", "team_worker.py"]
  {{- include "caipe-ui.slimTeamContainerSecurity" . | nindent 2 }}
  env:
    - {name: SLIM_ENDPOINT, value: {{ include "caipe-ui.slimTeamNodeEndpoint" . | quote }}}
    - {name: SLIM_TLS_CA, value: /etc/slim-team/ca/ca.crt}
    - {name: CAIPE_SLIM_TEAM_KEYS_DIR, value: /etc/slim-team/keys}
    - {name: CAIPE_SLIM_TEAM_TOKEN_URL, value: {{ $t.tokenUrl | quote }}}
    - {name: CAIPE_SLIM_TEAM_CLIENT_ID, value: {{ $t.clientId | quote }}}
    - {name: CAIPE_SLIM_TEAM_CLIENT_SECRET_FILE, value: /etc/slim-team/client/secret}
    - {name: CAIPE_SLIM_TEAM_TOKEN_FILE, value: /run/slim-token/node.jwt}
  readinessProbe:
    exec:
      command: ["python", "-c", "import os, stat; assert stat.S_ISSOCK(os.stat('/run/slim-team/team.sock').st_mode)"]
    periodSeconds: 10
  {{- with $t.worker.resources }}
  resources:
    {{- toYaml . | nindent 4 }}
  {{- end }}
  volumeMounts:
    - {name: slim-team-socket, mountPath: /run/slim-team}
    - {name: slim-team-actors, mountPath: /run/actors}
    - {name: slim-team-token, mountPath: /run/slim-token}
    - {name: slim-team-tmp, mountPath: /tmp}
    - {name: slim-team-keys, mountPath: /etc/slim-team/keys, readOnly: true}
    - {name: slim-team-ca, mountPath: /etc/slim-team/ca, readOnly: true}
    - {name: slim-team-client, mountPath: /etc/slim-team/client, readOnly: true}
- name: slim-team-broker
  image: {{ $image | quote }}
  imagePullPolicy: {{ $t.worker.image.pullPolicy }}
  args: ["python", "actor_broker.py"]
  {{- include "caipe-ui.slimTeamContainerSecurity" . | nindent 2 }}
  env:
    - {name: ATE_BROKER_SOCKET, value: /run/actors/actor.sock}
    {{- range $name, $value := $t.broker.env }}
    - {name: {{ $name }}, value: {{ $value | quote }}}
    {{- end }}
  {{- with $t.broker.resources }}
  resources:
    {{- toYaml . | nindent 4 }}
  {{- end }}
  volumeMounts:
    - {name: slim-team-actors, mountPath: /run/actors}
    - {name: slim-team-broker-tmp, mountPath: /tmp}
    {{- with $t.broker.volumeMounts }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
{{- end -}}

{{- define "caipe-ui.slimTeamVolumes" -}}
{{- $t := .Values.slimTeam -}}
- {name: slim-team-socket, emptyDir: {medium: Memory, sizeLimit: 1Mi}}
- {name: slim-team-actors, emptyDir: {medium: Memory, sizeLimit: 1Mi}}
- {name: slim-team-token, emptyDir: {medium: Memory, sizeLimit: 1Mi}}
- {name: slim-team-tmp, emptyDir: {medium: Memory, sizeLimit: 64Mi}}
- {name: slim-team-broker-tmp, emptyDir: {sizeLimit: 256Mi}}
- name: slim-team-keys
  secret: {secretName: {{ $t.keysSecret | quote }}, defaultMode: 0440}
- name: slim-team-ca
  secret:
    secretName: {{ $t.caSecret.name | quote }}
    defaultMode: 0444
    items: [{key: {{ $t.caSecret.key | quote }}, path: ca.crt}]
- name: slim-team-client
  secret:
    secretName: {{ include "caipe-ui.slimTeamClientSecretName" . | quote }}
    defaultMode: 0440
    items: [{key: {{ $t.clientSecret.key | quote }}, path: secret}]
{{- with $t.broker.volumes }}
{{ toYaml . }}
{{- end }}
{{- end -}}
