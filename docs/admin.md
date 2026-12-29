# Administration guide

Admin tasks for a running VynCICD installation. For installation see [install.md](install.md); for policy rules see
[policies.md](policies.md).

## Users and roles

| Role | Can |
| --- | --- |
| **viewer** | Read everything (pipelines, runs, logs, deployments, security, analytics); approve deploys when listed as an approver. |
| **editor** | Viewer + create/edit pipelines' stages, trigger/cancel runs, promote/roll back deployments, publish templates, manage pipeline-scoped vault secrets, incidents, on-call. |
| **admin** | Editor + users, teams, settings, repositories, clusters, environments, policies, environment-scoped secrets, audit log, deleting pipelines, triggering protected environments. |

- Manage users under **Settings → Users** (`/api/users`, admin). Users can be deactivated instead of deleted.
- The bootstrap admin must change its password at first login (8–128 characters); until then the API answers
  `403 PASSWORD_CHANGE_REQUIRED`.
- **Super-admin** is a designation on one admin account (not a role) used only to approve updater installations. See
  `ops/updater/README.md` (`node ops/updater/designate-super-admin.mjs <admin-email>`).

## Teams and pipeline ownership

Teams (**Settings → Teams**, admin) group users. They are used in three places:

| Field | Where | Effect |
| --- | --- | --- |
| `ownerTeams` | Pipeline | Only admins and **editors who are members** of these teams may edit, trigger or cancel the pipeline. Unset = any editor. Changing `ownerTeams` needs admin. |
| `ownerTeams` | Template | Set when the template is created (the creating editor's teams, or ids sent in `ownerTeams`). Only admins and members may publish or deprecate versions. Unset = only the creator and admins. |
| `deployTeams` | Environment | Members may manually start deploy runs to this environment. |
| `approverTeams` | Environment | Members are added to the environment's approvers. |

A team can set an **IdP group** (`idpGroup`): on each OIDC sign-in, users in that group are added to the team and users
who left the group are removed (manually added members are kept).

## Single sign-on (OIDC)

Configure under **Settings → Authentication**. Any OIDC provider works (Keycloak, Entra ID, Okta, Google, Dex,
Authentik). There is no direct LDAP — federate LDAP/AD through Keycloak or Dex.

1. Set the **Public URL** first.
2. Register a client at the IdP with redirect URI `<PUBLIC_URL>/api/auth/oidc/callback`.
3. Fill in:

| Setting | Notes |
| --- | --- |
| Issuer URL | Must match the issuer in the discovery document exactly. |
| Client ID / Client secret | Secret is stored encrypted. |
| Scopes | Default `openid profile email`; add `groups` if your IdP needs it. |
| Groups claim | Default `groups`; dotted paths allowed (e.g. `realm_access.roles`). |
| Allowed domains | Comma-separated email domains; empty = any. |
| Auto-provision + default role | Create unknown users on first login (default role `viewer`). |
| Role mapping | One `group=role` per line; highest role wins; re-applied at every login. |
| Link existing password accounts | Allow SSO to sign in to an existing local account with the same email. |
| Allow password sign-in for non-admin users | Admins can always use their password (break-glass). |

The flow uses authorization code + PKCE, `state`/`nonce` and JWKS signature validation.

## Runners

The runner (`src/agent/runner.mjs`) polls `GET /api/runs?status=pending`, claims runs via `/api/runner/claim` and
sends a heartbeat every 15 s to `/api/runner/heartbeat`. The **Runners** page shows a runner online when it was seen in
the last 60 s. Admins can remove stale runner records.

**Labels:** a runner claims a run only if it advertises **all** labels in the run's `runsOn` (pipeline `runsOn` +
every stage `runsOn`, plus `kubernetes` when a stage uses the Kubernetes executor). A runner without labels only claims
runs that require none. A pending run that no runner can claim stays pending.

### Runner environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `VYNCICD_URL` | `http://localhost:3050` | App base URL. |
| `RUNNER_SECRET` | `VYNCICD_SECRET` | Must equal the app's `RUNNER_SECRET`. |
| `RUNNER_ID` | hostname | Stable id on the Runners page. |
| `RUNNER_LABELS` | — | Comma-separated labels (e.g. `linux,docker,gpu`). |
| `POLL_INTERVAL_MS` | `5000` | Poll interval. |
| `RUNNER_WORKSPACE` | `/tmp/vyncicd-runner` | Checkout/work directory. |
| `MAX_STAGE_TIMEOUT_MS` | `300000` | Timeout for helper commands (clone, tools). Stage timeouts come from `timeoutMinutes`/Settings. |
| `RUNNER_STAGE_CONCURRENCY` | `4` | Parallel stages per DAG run. |
| `RUNNER_ARTIFACT_MAX_MB` | `200` | Max compressed artifact per stage. |
| `RUNNER_CACHE_DIR`, `RUNNER_CACHE_MAX_MB` | `<workspace>/../runner-cache`, `2048` | Local dependency cache (LRU-pruned). |
| `KUBECONFIG` | — | Kubeconfig exposed to shell stages (deploy stages use the environment's cluster). |
| `REGISTRY_URL`, `K8S_REGISTRY_URL` | — | Values of `${REGISTRY}`/`${IMAGE}` and `${K8S_IMAGE}`. |
| `GITEA_URL`, `GITEA_TOKEN` | — | Clone fallback only when Settings has no Gitea URL/token (fetched from `/api/runner/settings`). |
| `RUNNER_K8S_ENABLED` | `false` | `true` runs `executor: kubernetes` stages as pods; adds label `kubernetes`. Implied when `RUNNER_K8S_KUBECONFIG` is set. |
| `RUNNER_K8S_KUBECONFIG` | `KUBECONFIG` | Kubeconfig of the build service account. |
| `RUNNER_K8S_NAMESPACE` | `vyncicd-builds` | Namespace for build pods. |
| `RUNNER_K8S_GIT_IMAGE` | `alpine/git:2.47.2` | Clone init container image. |
| `RUNNER_K8S_DEFAULT_IMAGE` | `node:20-bookworm` | Build image when a stage sets no `image`. |
| `RUNNER_K8S_CPU_REQUEST`, `RUNNER_K8S_CPU_LIMIT`, `RUNNER_K8S_MEMORY_REQUEST`, `RUNNER_K8S_MEMORY_LIMIT` | `250m`, `2`, `512Mi`, `4Gi` | Build container resources. |
| `RUNNER_K8S_IMAGE_PULL_SECRET`, `RUNNER_K8S_SERVICE_ACCOUNT` | — | Pull secret and service account for build pods. |
| `RUNNER_ALLOW_UNTRUSTED_HOST` | `false` | `true` runs fork-PR stages on the host. **Unsafe**; see [fork PRs](#fork-pull-requests-untrusted-runs). |
| `RUNNER_COSIGN_TLOG` | `false` | `true` uploads signatures to / verifies against the Rekor transparency log. |
| `RUNNER_COSIGN_ALLOW_INSECURE_REGISTRY` | `false` | `true` for cosign against plain-HTTP registries. |

Tools needed on the runner host depend on stages: `git`, `docker` (also for `scan` stages, which run the
`aquasec/trivy` image), `kubectl`, `helm` (Helm deploys), `syft` (SBOM), `cosign` (sign/provenance/verify), `crane`
(optional digest lookup).

## Kubernetes build pods

With `executor: kubernetes` each `run`/`test`/`build` stage runs in its own pod instead of on the runner host.

1. Create the namespace, service account and guardrails:
   ```bash
   kubectl apply -f ops/k8s-runner/build-namespace.yaml
   ```
   This creates namespace `vyncicd-builds` with ServiceAccount `vyncicd-runner`, a Role limited to `pods`, `pods/log`,
   `pods/exec` (create/get) and `secrets`, a ResourceQuota, a LimitRange, a NetworkPolicy that denies ingress, and the
   Pod Security `baseline` level.
2. Build a kubeconfig for that service account from the token secret `vyncicd-runner-token` (steps in
   `ops/k8s-runner/README.md`) and copy it to the runner host.
3. Check permissions:
   ```bash
   kubectl --kubeconfig <SA_KUBECONFIG> -n vyncicd-builds auth can-i create pods
   kubectl --kubeconfig <SA_KUBECONFIG> -n vyncicd-builds auth can-i create pods/exec
   ```
4. Start the runner with `RUNNER_K8S_ENABLED=true RUNNER_K8S_KUBECONFIG=<SA_KUBECONFIG>`.

Per stage the runner creates a Secret `vyncicd-<run>-<stage>-<rand>-env`, a pod with a git-clone init container and the
build container, streams logs, then deletes pod and Secret (always, also on failure/cancel). Pods carry the label
`app.kubernetes.io/managed-by=vyncicd`. Artifacts, cache and JUnit reports work through a collector step
(`kubectl exec … tar`). Not supported in pods: `sbom`/`sign`/`provenance` and deploy stages. The Git server must be
reachable from the pods. Cancelling a run (`POST /api/runs/<id>/cancel`) force-deletes the pod.

## Clusters and environments

**Clusters** (**Settings → Clusters**, admin): a name plus a kubeconfig **path on the VynCICD server** (the credential
is never stored or returned) and optional context. **Check** verifies that the cluster is reachable, that the
credential can create Deployments and that it is **not** cluster-admin.

**Environments** (admin) reference one cluster. A deploy stage names an environment; the server resolves the target
(`/api/runner/deploy-target`) and the manifest/chart decides the namespace. Clusters and environments in use cannot be
deleted.

| Environment field | Effect |
| --- | --- |
| `type` | development, staging, production, preview, custom |
| `protected` | Manual deploys only by admins; non-manual triggers need approval |
| `requiresApproval` | Every deploy to it needs approval |
| `approvers`, `approverTeams` | Who may approve (empty = admins) |
| `deployTeams` | Who may manually deploy |
| `promotesTo` | Next environment for **Promote** |
| `variables` | Plain environment variables |
| `requireSignedImages`, `requireProvenance`, `cosignPublicKey` | Verify-before-deploy ([policies.md](policies.md#verify-before-deploy)) |

Deploy policies per environment (registries, branches, windows, scans, OPA) are configured on the **Policies** page —
see [policies.md](policies.md).

## Approvals and protected environments

A stage waits for approval (`awaiting_approval`) when:

- it is a `manual` stage, or
- it deploys to an environment with `requiresApproval`, or
- it deploys to a `protected` environment and the run was not triggered manually.

Pipeline YAML cannot remove a gate. Approvers are the environment's `approvers` plus members of `approverTeams`; when
both are empty, any admin decides. Approve or reject in the run view or via
`POST /api/runs/<id>/approval` with `{"decision":"approve"|"reject","comment":"…"}`. Rejecting cancels the stage and
skips the rest. Secrets for a gated stage are released only after approval. Notifications for pending approvals use
the pipeline's `onApprovalRequired` setting.

## Vault (secrets)

Pipeline-scoped secrets (editor) and environment-scoped secrets (admin) are stored encrypted with
`VYNCICD_ENCRYPTION_KEY`/`data/secrets.key`. The API only lists names. They are released to the runner per stage, only
while that stage executes, never to fork-PR runs. `COSIGN_KEY`/`COSIGN_PASSWORD` are released only to build stages that
sign or attest.

## Backups and restore

`ops/backup/backup.mjs`:

| Command | Effect |
| --- | --- |
| `backup [--data DIR] [--out DIR] [--keep N] [--files]` | Archive `data/` (or a consistent database export when `VYNCICD_DATABASE_URL` is set; `--files` forces a file backup). Keeps the newest N (default 14). |
| `verify --archive FILE` | Check an archive. |
| `restore --archive FILE [--data DIR] --yes` | Replace the data directory; the old one is kept as `data.pre-restore-<stamp>`. |

Restore: `pm2 stop vyncicd vyncicd-runner`, run `restore`, then start. For a database backup, restore into a new
directory and run `pg-tool import --data <dir>` and `verify`.

Nightly cron (02:15) as the app user:

```cron
15 2 * * * cd <APP_DIR> && set -a && . <(tr -d '\r' < .env.local) && set +a && node ops/backup/backup.mjs backup --out <BACKUP_DIR> --keep 14 >> <LOG_FILE> 2>&1
```

Use `SHELL=/bin/bash` in the crontab for the `<(…)` syntax. Archives contain key material (`secrets.key`) — encrypt
them and copy them off the host. Test restores regularly.

## High availability (active/passive)

Requires PostgreSQL. Enable with `VYNCICD_HA=1` (Helm: `ha.enabled=true`).

- Instances compete for a PostgreSQL advisory lock; the holder is the **leader**, others are **standbys**.
- Standbys answer **503** on every request (including `/api/health`) with
  `{"status":"standby","role":"standby","leader":{…}}`, so a load balancer routes only to the leader. Use nginx
  `proxy_next_upstream http_503` or an HAProxy `httpchk` on `/api/health`.
- A leader that loses its lock is **fenced**: it answers 503 (`role: fenced`) and exits; PM2/Kubernetes restarts it as
  a standby.
- All instances need the same `VYNCICD_SECRET`, `RUNNER_SECRET`, encryption key, database and a **shared** artifact
  directory.
- Tuning: `VYNCICD_INSTANCE_ID`, `VYNCICD_HA_RETRY_MS`, `VYNCICD_HA_HEARTBEAT_MS`.

Limitations: no active/active; writes not yet flushed when the leader crashes are lost; PM2 fork mode only; upgrade
standbys first, leader last. Details: `ops/ha/README.md`.

## Load testing

```bash
node ops/loadtest/loadtest.mjs --url https://<SERVER> -c 20 -d 60 --target health,login,api
```

Options: `-c` concurrency, `-d` seconds or `-n` requests, `--cookie` (or `VYNCICD_LOADTEST_COOKIE`, a
`vyncicd_session` value) for API targets, `--api-path`, `--timeout`, `--insecure`, `--json`. Exits 1 on errors. Needs
Node 20+. Run against a staging instance. Details: `ops/loadtest/README.md`.

## Audit log

**Settings → Audit Log** (admin; `GET /api/audit?limit=1-1000&q=<text>`) records authentication, user and team
administration, settings, pipeline changes and runs, stage transitions, approvals (`pipeline.run.approval`), secrets,
deployments (`deployment.complete`, `deployment.promote`, `deployment.rollback`), templates, policy decisions
(`policy.decision`) and updater activity. Each entry has actor, action, result (`succeeded`/`failed`/`denied`/…) and
details. File storage keeps it in `data/audit.jsonl`. Forward or back it up for tamper-resistant retention.

## Fork pull requests (untrusted runs)

Pull requests from forks run code you have not reviewed. VynCICD marks these runs `untrusted`:

| Protection | Behavior |
| --- | --- |
| Secrets | Vault variables are never released. |
| Deploys | Deploy stages are skipped (stage API answers `409 untrusted_run`). |
| Jenkins / Argo CD | Not started for fork PRs. Bitbucket fork PRs are ignored. |
| Execution | Shell stages run in Kubernetes build pods when the runner has `RUNNER_K8S_ENABLED`; otherwise the run fails unless `RUNNER_ALLOW_UNTRUSTED_HOST=true` (unsafe: code can read the runner's credentials). |
| Cache | Read-only (cannot poison trusted builds). |
| Supply chain | SBOM only; no signing or attestation. |

Recommended: a dedicated runner with `RUNNER_K8S_ENABLED=true` and the build namespace's NetworkPolicy/quotas.
