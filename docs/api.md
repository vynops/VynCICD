# API overview

VynCICD's dashboard uses the same JSON API under `/api` that you can script against. All bodies are JSON. This page
summarises authentication and the main endpoints; the roles listed are the **minimum** role required (higher roles
also pass). Team ownership, protected environments and approver lists can narrow access further (403).

## Authentication

| Caller | Mechanism | Notes |
| --- | --- | --- |
| Users / scripts | Session cookie `vyncicd_session` (signed JWT) from `POST /api/auth/login` `{"email","password"}` or OIDC (`/api/auth/oidc/login`) | Without a valid cookie, API requests are redirected to `/login`. Until the initial password is changed every API call returns `403 {"code":"PASSWORD_CHANGE_REQUIRED"}` (except `/api/auth/me` and `/api/auth/change-password`). If `VYNCICD_SECRET` is missing, authenticated routes answer 503. |
| Runner | Header `x-runner-token: <RUNNER_SECRET>` | Accepted only under `/api/runner`, `/api/runs`, `/api/webhooks`, `/api/alerts/incoming`, `/api/deployments`, `/api/security`. Invalid token → 401. |
| Git webhooks | Provider signature, verified in the handler with the webhook secret | GitHub `x-hub-signature-256`; Gitea `x-gitea-signature` or `x-hub-signature-256`; GitLab `x-gitlab-token`; Bitbucket `x-hub-signature`. |
| Alertmanager | Header `x-alertmanager-secret: <ALERTMANAGER_SECRET>` | `POST /api/alerts/incoming` |
| Public | none | `GET /api/health`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/oidc/*` |

On an HA standby every request (including `/api/health`) returns `503 {"status":"standby",…}`.

Example (curl with a cookie jar):

```bash
curl -s -c jar.txt -H 'Content-Type: application/json' \
  -d '{"email":"<EMAIL>","password":"<PASSWORD>"}' https://<SERVER>/api/auth/login
curl -s -b jar.txt -X POST https://<SERVER>/api/pipelines/<PIPELINE_ID>/trigger
```

Most state-changing requests are recorded in the [audit log](admin.md#audit-log).

## Endpoints

### Auth and users

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| POST | `/api/auth/login`, `/api/auth/logout` | public | Sign in / out |
| GET | `/api/auth/me` | session | Current user |
| POST | `/api/auth/change-password` | session | Change own password |
| GET | `/api/auth/oidc/provider`, `/api/auth/oidc/login`, `/api/auth/oidc/callback` | public | SSO flow |
| GET / POST | `/api/users` | viewer / admin | List / create users |
| GET / PATCH / DELETE | `/api/users/:id` | viewer / admin / admin | Read / update (role, active) / delete |
| GET / POST | `/api/teams` | viewer / admin | List / create teams |
| PATCH / DELETE | `/api/teams/:id` | admin | Update / delete a team |
| GET | `/api/audit?limit=1-1000&q=` | admin | Audit log |

### Repositories, pipelines and templates

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET / POST | `/api/repositories` | viewer / admin | List / add repositories |
| PATCH / DELETE | `/api/repositories/:id` | admin | Update / remove |
| GET / POST | `/api/pipelines` | viewer / admin | List / create pipelines |
| PATCH | `/api/pipelines/:id` | editor (owner teams; changing `ownerTeams` needs admin) | Update a pipeline |
| DELETE | `/api/pipelines/:id` | admin | Delete |
| POST | `/api/pipelines/:id/trigger` | editor (admin for protected environments) | Manual run → `201 {runId}` |
| GET | `/api/pipelines/:id/definition?branch=&path=` | viewer | Preview the repository YAML |
| GET | `/api/pipelines/:id/target` | viewer | Resolved deploy targets |
| POST | `/api/pipelines/validate` | editor | Validate YAML (`{yaml}` or `{repoId, branch, path}`) |
| GET / POST | `/api/templates` | viewer / editor (existing templates: owner teams, creator or admin) | List / publish a template version (`ownerTeams?` on create) |
| GET / PATCH | `/api/templates/:id` | viewer / editor (owner teams, creator or admin) | Read / deprecate (`{deprecated, version?, message?}`) |

### Runs

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/api/runs` | viewer or runner | List runs (`?status=pending` is what runners poll) |
| GET | `/api/runs/:id` | viewer or runner | Run detail |
| PATCH | `/api/runs/:id` | runner | Update run status |
| POST | `/api/runs/:id/stage` | runner | Stage status; may answer 409 `approval_required`, `approval_rejected`, `untrusted_run`, `policy_denied` |
| GET / POST | `/api/runs/:id/logs` | viewer / runner | Read / append logs |
| POST | `/api/runs/:id/approval` | viewer + listed approver | `{"decision":"approve"\|"reject","comment"}` |
| POST | `/api/runs/:id/cancel` | editor | Cancel a run |
| GET | `/api/runs/:id/artifacts`, `/api/runs/:id/artifacts/:artifactId` | viewer | List / download artifacts |
| GET | `/api/runs/:id/jenkins`, `/api/runs/:id/argocd` | viewer | Jenkins / Argo CD status |

### Deployments, environments and clusters

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET / POST | `/api/deployments` | viewer / admin or runner | List / record deployments |
| POST | `/api/deployments/:id/promote` | editor | Promote the exact digest to the next (or given `environment`) → `201 {runId}` |
| POST | `/api/deployments/:id/rollback` | editor | Redeploy the previous digest (`{reason?}`) → `201 {runId}` |
| GET / POST | `/api/environments` | viewer / admin | List / create environments |
| PATCH / DELETE | `/api/environments/:id` | admin | Update / delete |
| GET / POST | `/api/clusters` | viewer / admin | List / register clusters |
| POST / PATCH / DELETE | `/api/clusters/:id` | admin | Run the check / update / delete |

### Security, supply chain and policies

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET / POST | `/api/security` | viewer / admin or runner | Scan results |
| GET | `/api/supply-chain?runId=` | viewer | SBOM / signature / provenance records |
| GET / PUT | `/api/policies` | viewer / admin | Deploy policies and OPA config ([policies.md](policies.md)) |
| GET | `/api/vault` | editor | Secret **names** |
| POST, DELETE | `/api/vault`, `/api/vault/:id` | editor (pipeline scope) / admin (environment scope) | Create/update / delete secrets |

### Runner API (`x-runner-token`)

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/runner/claim` | Atomically claim a pending run (labels checked) |
| POST | `/api/runner/heartbeat` | Runner liveness, labels, version |
| GET | `/api/runner/settings` | Settings the runner needs (Git source, scan options, defaults) |
| GET | `/api/runner/vault?runId=&stage=` | Secrets for the stage currently executing (409 otherwise; empty for fork PRs) |
| GET | `/api/runner/deploy-target?environment=` | Cluster/kubeconfig for a deploy stage |
| GET / POST | `/api/runner/artifacts` | Artifact and report upload/download |
| GET / POST | `/api/runner/supply-chain`, GET `/api/runner/supply-chain/provenance` | Supply-chain records and provenance predicate |

### Webhooks and alerts

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/api/webhooks/github`, `/gitea`, `/gitlab`, `/bitbucket` | signature | Push / tag / pull-request events start matching pipelines |
| POST | `/api/alerts/incoming` | `x-alertmanager-secret` | Alertmanager → incidents |

### Operations, settings and other

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/api/health` | public | `status`, `product`, release `commit`, `storage` (`backend`, `pendingWrites`, `healthy`), `ha` when HA is on |
| GET / DELETE | `/api/runners`, `/api/runners?id=` | viewer / admin | Runners with online state / remove a runner record |
| GET / POST | `/api/settings` | viewer / admin | Read / update settings (secret fields are masked) |
| POST | `/api/settings/test-git`, `/test-k8s` | viewer | Connectivity tests |
| POST | `/api/settings/test-jenkins`, `/test-argocd`, `/test-notification` | admin | Connectivity tests |
| GET | `/api/release` (`?refresh=1` admin) | viewer | Latest published release |
| GET / POST | `/api/updater` | admin (+ super-admin for verify/install) | Client-approved updater |
| GET | `/api/analytics`, `/api/analytics/summary` | viewer | DORA and pipeline metrics |
| GET / POST | `/api/incidents` | viewer / editor | Incidents |
| PATCH | `/api/incidents/:id` | editor | Update an incident |
| GET | `/api/incidents/worker` | admin | Incident worker status |
| GET / POST | `/api/oncall`; PATCH / DELETE `/api/oncall/:id` | viewer / editor | On-call schedules |
| GET / POST | `/api/routing`, `/api/routing/policies`, `/api/routing/sla`; PATCH / DELETE `/api/routing/:id`, `/api/routing/policies/:id` | viewer / admin | Alert routing rules, policies, SLAs |
| POST | `/api/copilot`; GET `/api/copilot/usage`; POST `/api/copilot/test` | viewer / viewer / admin | AI assistant |
