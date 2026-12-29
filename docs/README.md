# VynCICD documentation

VynCICD is a self-hosted CI/CD control plane: a Next.js dashboard and API (the **app**) plus a separate Node.js
**runner** (`src/agent/runner.mjs`) that polls the app for work. It connects Gitea, GitHub, GitLab and Bitbucket
repositories, runs or tracks pipelines, deploys to Kubernetes, and records deployments, security scans, supply-chain
facts, incidents and DORA metrics.

## Execution modes

Each pipeline has exactly one execution engine. Do not let two engines run the same pipeline.

| Mode | Who executes | Defined in | Typical use |
| --- | --- | --- | --- |
| **Native** | VynCICD runner (shell on the runner host or Kubernetes build pods) | UI stages or a repository file (`.vyncicd.yml`) | Build, test, scan, sign and deploy entirely inside VynCICD |
| **Jenkinsfile** | Jenkins | Jenkinsfile / Jenkins job | Keep existing Jenkins jobs; VynCICD triggers them and shows the result |
| **Argo CD** | Argo CD controller | Argo CD Application + GitOps repository | GitOps deploys; VynCICD triggers a sync and tracks sync/health |

All three can be started by the play button, a Git webhook or a schedule. Only native runs are claimed by the runner.

## Documents

| Document | Read it if you… |
| --- | --- |
| [install.md](install.md) | install, configure or upgrade VynCICD (PM2 or Helm, JSON files or PostgreSQL) |
| [admin.md](admin.md) | manage users, teams, SSO, runners, environments, approvals, backups, HA and the audit log |
| [pipeline-yaml.md](pipeline-yaml.md) | write pipelines: the full `.vyncicd.yml` reference with worked examples |
| [policies.md](policies.md) | secure the supply chain (SBOM, cosign, provenance) and gate deploys with policies and OPA |
| [api.md](api.md) | script against VynCICD or integrate runners and webhooks |
| [troubleshooting.md](troubleshooting.md) | something fails |

## Audience map

| Role | Start with | Then |
| --- | --- | --- |
| Operator / platform engineer | [install.md](install.md) | [admin.md](admin.md) (runners, backups, HA), [troubleshooting.md](troubleshooting.md) |
| VynCICD admin | [admin.md](admin.md) | [policies.md](policies.md), [api.md](api.md) |
| Pipeline author (editor) | [pipeline-yaml.md](pipeline-yaml.md) | [policies.md](policies.md) (what a protected environment requires) |
| Security / compliance | [policies.md](policies.md) | [admin.md](admin.md#audit-log), [admin.md](admin.md#fork-pull-requests-untrusted-runs) |
| Viewer / approver | [admin.md](admin.md#approvals-and-protected-environments) | — |

## Other references in the repository

- Top-level `README.md` — lab setup for Jenkins, Gitea, Argo CD, k3d and the registry.
- `ops/postgres/README.md`, `ops/backup/README.md`, `ops/ha/README.md`, `ops/k8s-runner/README.md`,
  `ops/loadtest/README.md`, `ops/updater/README.md` — operational detail for each tool.
- `deploy/helm/README.md` — the Helm chart.
