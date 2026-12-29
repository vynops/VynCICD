{{- define "vyncicd.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "vyncicd.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "vyncicd.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "vyncicd.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "vyncicd.selectorLabels" -}}
app.kubernetes.io/name: {{ include "vyncicd.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "vyncicd.appImage" -}}
{{ .Values.app.image.repository }}:{{ .Values.app.image.tag | default .Chart.AppVersion }}
{{- end -}}

{{- define "vyncicd.runnerImage" -}}
{{ .Values.runner.image.repository }}:{{ .Values.runner.image.tag | default .Chart.AppVersion }}
{{- end -}}

{{- define "vyncicd.secretName" -}}
{{- required "secrets.existingSecret is required: create a Secret with VYNCICD_SECRET, RUNNER_SECRET and VYNCICD_ENCRYPTION_KEY" .Values.secrets.existingSecret -}}
{{- end -}}

{{- define "vyncicd.dataClaim" -}}
{{- .Values.persistence.data.existingClaim | default (printf "%s-data" (include "vyncicd.fullname" .)) -}}
{{- end -}}

{{- define "vyncicd.artifactsClaim" -}}
{{- .Values.persistence.artifacts.existingClaim | default (printf "%s-artifacts" (include "vyncicd.fullname" .)) -}}
{{- end -}}

{{/* Env var reading one key of the control-plane Secret. */}}
{{- define "vyncicd.secretEnv" -}}
- name: {{ .name }}
  valueFrom:
    secretKeyRef:
      name: {{ include "vyncicd.secretName" .root }}
      key: {{ .key }}
{{- end -}}

{{- define "vyncicd.databaseEnv" -}}
{{- if .Values.database.enabled }}
- name: VYNCICD_DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ required "database.existingSecret is required when database.enabled=true" .Values.database.existingSecret }}
      key: {{ .Values.database.urlKey }}
{{- if .Values.database.allowEmpty }}
- name: VYNCICD_DATABASE_ALLOW_EMPTY
  value: "1"
{{- end }}
{{- end }}
{{- end -}}

{{- define "vyncicd.podSecurityContext" -}}
{{- toYaml .Values.podSecurityContext }}
{{- end -}}

{{/* Container security context with the given readOnlyRootFilesystem setting. */}}
{{- define "vyncicd.containerSecurityContext" -}}
{{- $ctx := deepCopy .root.Values.containerSecurityContext -}}
{{- $_ := set $ctx "readOnlyRootFilesystem" .readOnly -}}
{{- $_ := set $ctx "runAsNonRoot" true -}}
{{- toYaml $ctx }}
{{- end -}}
