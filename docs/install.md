# Installing and upgrading VynCICD

VynCICD has two processes:

| Process | Start command | Purpose |
| --- | --- | --- |
| `vyncicd` (app) | `npm start` (Next.js on port **3050**) | Dashboard, API, webhooks, scheduler, policy gate |
| `vyncicd-runner` | `node src/agent/runner.mjs` | Claims native runs, executes stages, deploys |

You can run several runners (one per host or label set). Run only **one** active app instance. See
[High availability](admin.md#high-availability-activepassive) for an optional passive standby.

## Requirements

| Component | Requirement |
| --- | --- |
| App host | Node.js 18+ (the container images use Node 22), npm, git |
| Runner host | Node.js 18+, git, a POSIX shell (`sh`/`bash`), plus every tool your stages call (`docker`, `kubectl`, `helm`, `syft`, `cosign`, `crane`, …) |
| Optional | PostgreSQL for database storage; Kubernetes 1.23+ and Helm 3 for the chart or for Kubernetes build pods |
| Network | The runner must reach the app URL; the app must be reachable by your Git server for webhooks |

## Configuration (environment variables)

Put the app's variables in `.env.local` in the repository root (PM2) or in Kubernetes Secrets (Helm). **Never
commit this file.** Only the names are listed here; generate random values (for example `openssl rand -base64 32`).

### App — required or strongly recommended

| Variable | Purpose |
| --- | --- |
| `VYNCICD_SECRET` | Signs session cookies. **Required** — without it authentication fails. |
| `RUNNER_SECRET` | Shared secret the runner sends as `x-runner-token`. Use a value different from `VYNCICD_SECRET` (it falls back to `VYNCICD_SECRET` when unset; set it to an empty value to disable runner access). |
| `VYNCICD_ENCRYPTION_KEY` | Key for the encrypted vault and stored credentials. If unset, a key is generated in `data/secrets.key` — back that file up. |
| `VYNCICD_ADMIN_EMAIL`, `VYNCICD_ADMIN_PASSWORD` | Bootstrap admin created on first start (defaults `admin@vyncicd.local` / `changeme`). |
| `VYNCICD_PUBLIC_URL` | External URL; used for links, OIDC redirect and Git commit statuses (also settable in Settings). |

### App — optional

| Variable | Purpose |
| --- | --- |
| `VYNCICD_DATABASE_URL` | PostgreSQL connection string (`<DB_URL>`). Unset = JSON files in `data/`. |
| `VYNCICD_DATABASE_ALLOW_EMPTY` | `1` lets the app start on an empty database (fresh installs only). |
| `VYNCICD_RUN_RETENTION` | Runs kept (default 500, minimum 50). |
| `VYNCICD_ARTIFACT_DIR`, `VYNCICD_ARTIFACT_MAX_MB` | Artifact/cache storage (default `../vyncicd-artifacts`) and per-upload limit (default 500 MB). |
| `VYNCICD_DEFINITION_TIMEOUT_MS` | Timeout for fetching `.vyncicd.yml` from the Git provider (default 30000). |
| `VYNCICD_OPA_TOKEN` | Bearer token for the OPA policy endpoint ([policies.md](policies.md#opa-integration)). |
| `VYNCICD_HA`, `VYNCICD_INSTANCE_ID`, `VYNCICD_HA_RETRY_MS`, `VYNCICD_HA_HEARTBEAT_MS` | Active/passive HA ([admin.md](admin.md#high-availability-activepassive)). |
| `SCHEDULER_ENABLED`, `INCIDENT_WORKER_ENABLED` | Set to `false` to disable the cron scheduler or the incident worker. |
| `ALERTMANAGER_SECRET` | Shared secret for `POST /api/alerts/incoming`. |
| `VYNCICD_GITHUB_TOKEN`, `VYNCICD_UPDATER_CONFIG` | Release check and the client-approved updater (`ops/updater/README.md`). |
| `GITEA_URL`, `GITEA_TOKEN`, `GITEA_WEBHOOK_SECRET`, `GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `GITLAB_URL`, `GITLAB_TOKEN`, `GITLAB_WEBHOOK_SECRET`, `BITBUCKET_USERNAME`, `BITBUCKET_APP_PASSWORD`, `BITBUCKET_WEBHOOK_SECRET` | Git provider defaults (Settings values take precedence). |
| `JENKINS_URL`, `JENKINS_USERNAME`, `JENKINS_API_TOKEN`, `ARGOCD_URL`, `ARGOCD_TOKEN` | Jenkins and Argo CD modes. |
| `K8S_API_URL`, `K8S_KUBECONFIG`, `REGISTRY_URL`, `K8S_REGISTRY_URL` | Kubernetes status pages and registry defaults. |
| `SLACK_WEBHOOK_URL`, `TEAMS_WEBHOOK_URL`, `CUSTOM_WEBHOOK_URL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | Notifications. |
| `GROQ_API_KEY` | AI assistant / failure triage. |

Runner variables (`VYNCICD_URL`, `RUNNER_SECRET`, `RUNNER_LABELS`, `RUNNER_K8S_*`, …) are listed in
[admin.md → Runners](admin.md#runners).

## Install with PM2

```bash
git clone <REPO_URL> vyncicd && cd vyncicd
# create .env.local with at least VYNCICD_SECRET, RUNNER_SECRET, VYNCICD_ENCRYPTION_KEY
npm install
npm run build

pm2 start npm --name vyncicd -- start
VYNCICD_URL=http://localhost:3050 RUNNER_SECRET=<RUNNER_SECRET> \
  pm2 start src/agent/runner.mjs --name vyncicd-runner
pm2 save
```

- Development: `npm run dev` (port 3050, hot reload).
- A runner on another host needs only the repository checkout (`src/agent/`), Node, its tools and the variables
  `VYNCICD_URL=<SERVER_URL>` and `RUNNER_SECRET`.
- PM2 must use **fork mode** for the app; never start it in cluster mode.
- Put a TLS-terminating reverse proxy in front of port 3050 and set `VYNCICD_PUBLIC_URL` to the public URL. The
  proxy must forward the public `Host` and a single `X-Forwarded-Proto` value.

## Install with Helm

The chart is in `deploy/helm/vyncicd` (details: `deploy/helm/README.md`).

```bash
docker build -t <REGISTRY>/vyncicd:<TAG> .
docker build -t <REGISTRY>/vyncicd-runner:<TAG> -f Dockerfile.runner .
docker push <REGISTRY>/vyncicd:<TAG>; docker push <REGISTRY>/vyncicd-runner:<TAG>

kubectl create namespace vyncicd
kubectl -n vyncicd create secret generic vyncicd-secrets \
  --from-literal=VYNCICD_SECRET=<RANDOM> \
  --from-literal=RUNNER_SECRET=<RANDOM> \
  --from-literal=VYNCICD_ENCRYPTION_KEY=<RANDOM_BASE64_32_BYTES>
# optional: kubeconfigs for registered clusters (mounted at /etc/vyncicd/kubeconfigs/<key>)
kubectl -n vyncicd create secret generic vyncicd-kubeconfigs --from-file=prod=<PATH_TO_KUBECONFIG>
# optional: PostgreSQL
kubectl -n vyncicd create secret generic vyncicd-db --from-literal=VYNCICD_DATABASE_URL=<DB_URL>

helm upgrade --install vyncicd deploy/helm/vyncicd -n vyncicd \
  --set secrets.existingSecret=vyncicd-secrets \
  --set kubeconfigs.existingSecret=vyncicd-kubeconfigs \
  --set app.image.repository=<REGISTRY>/vyncicd --set app.image.tag=<TAG> \
  --set runner.image.repository=<REGISTRY>/vyncicd-runner --set runner.image.tag=<TAG> \
  --set publicUrl=https://<SERVER> --set ingress.enabled=true --set ingress.host=<SERVER>
```

| Value | Meaning |
| --- | --- |
| `database.enabled`, `database.existingSecret`, `database.allowEmpty` | Use PostgreSQL from the `vyncicd-db` secret. |
| `postgresql.enabled` | Bundled PostgreSQL — evaluation only. |
| `backup.enabled`, `backup.keep` | Pre-upgrade backup Job (file storage only). |
| `ha.enabled`, `app.replicas`, `persistence.*.accessMode=ReadWriteMany`, `ha.allowReadWriteOnce` | Active/passive HA (requires PostgreSQL). |

The runner image has **no Docker daemon**; use Kubernetes build pods or an external builder for image builds.
`helm rollback` rolls back the workloads, **not data** — restore a backup for that.

## Storage: JSON files or PostgreSQL

| | JSON files (default) | PostgreSQL |
| --- | --- | --- |
| Enable | nothing (`data/*.json`) | `VYNCICD_DATABASE_URL=<DB_URL>` |
| HA standby | not possible | supported |
| Backup | `ops/backup/backup.mjs` copies `data/` | `ops/backup/backup.mjs` exports collections in one transaction |

With PostgreSQL the app loads all collections into memory at start and flushes changes asynchronously; it is a
**single writer**. `data/secrets.key`
is never stored in the database — keep it (or `VYNCICD_ENCRYPTION_KEY`) identical on every instance.
`GET /api/health` reports `storage.backend`, `pendingWrites` and `healthy`.

`ops/postgres/pg-tool.mjs` (all commands need `VYNCICD_DATABASE_URL`):

| Command | Effect |
| --- | --- |
| `migrate` | Apply the versioned schema steps (the app also applies them at start). |
| `import --data DIR` | Load JSON files from `DIR` into the database. |
| `verify --data DIR` | Compare database and files; exits 1 on mismatch. |
| `export --data DIR` | Write the database back to JSON files in an empty directory (rollback). |

The app refuses to start on an empty database unless `VYNCICD_DATABASE_ALLOW_EMPTY=1`, so an unset import cannot
silently start from scratch.

## First login

1. Open `http://<SERVER>:3050` (or your public URL).
2. Sign in with `VYNCICD_ADMIN_EMAIL` / `VYNCICD_ADMIN_PASSWORD`. You must change the password (8–128 characters)
   before anything else works.
3. In **Settings**: set the Public URL, Git provider tokens and webhook secrets, timezone, notifications.
4. Check that the runner appears as **online** on the Runners page.
5. Register clusters and environments ([admin.md](admin.md#clusters-and-environments)), then create a repository and
   a pipeline.

## Upgrade procedure

1. Back up: `node ops/backup/backup.mjs backup --out <BACKUP_DIR>` and copy the archive off the host.
2. Update and build:
   ```bash
   git pull
   npm install
   npm run build
   ```
3. Restart: `pm2 restart vyncicd vyncicd-runner --update-env`.
4. Verify: `curl -s http://localhost:3050/api/health` reports `storage.healthy: true`; the runner is online.

With PostgreSQL the app applies pending schema steps at start; you can run `node ops/postgres/pg-tool.mjs migrate`
beforehand to see failures before downtime. In an HA pair, upgrade the **standbys first and the leader last**. With Helm, `helm upgrade` with the new image
tags (enable `backup.enabled` for file storage).

Rollback: check out the previous version, rebuild and restart; restore the backup if data changed.

## Migrating from JSON files to PostgreSQL

```bash
node ops/backup/backup.mjs backup --files --out <BACKUP_DIR>   # 1. file backup
pm2 stop vyncicd vyncicd-runner                                # 2. stop writers
echo 'VYNCICD_DATABASE_URL=<DB_URL>' >> .env.local             # 3. configure
set -a; . <(tr -d '\r' < .env.local); set +a                   # 4. load env in this shell
node ops/postgres/pg-tool.mjs migrate
node ops/postgres/pg-tool.mjs import --data ./data
node ops/postgres/pg-tool.mjs verify --data ./data             # must report no mismatch
pm2 start vyncicd vyncicd-runner --update-env                  # 5. start on PostgreSQL
curl -s http://localhost:3050/api/health                       # storage.backend = "postgres"
```

Keep `data/` (including `data/secrets.key`) untouched as the fallback.

**Rollback to files:** stop the app, `node ops/postgres/pg-tool.mjs export --data <NEW_EMPTY_DIR>`, replace `data/`
with that directory (keep `secrets.key`), remove `VYNCICD_DATABASE_URL` from `.env.local`, restart.

More detail: `ops/postgres/README.md`, `ops/backup/README.md`.
