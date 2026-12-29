# Installing VynCICD with Helm

The chart in `deploy/helm/vyncicd` runs the VynCICD control plane (Next.js app) and a runner on Kubernetes.

| Resource | Notes |
|---|---|
| `Deployment <release>-vyncicd` | App. Always **1 replica** with the `Recreate` strategy because storage is single-writer. Probes hit `/api/health`. |
| `Deployment <release>-vyncicd-runner` | Polls the app for work (`VYNCICD_URL`, `RUNNER_SECRET`). Ships `git`, `kubectl` and `helm`. |
| `Service`, optional `Ingress` | HTTP on port 3050. |
| `PVC -data`, `-artifacts`, `-snapshots` | Annotated `helm.sh/resource-policy: keep`, so `helm uninstall` never deletes data. |
| Hook `Job -pre-upgrade-backup` | File storage only. Runs `node ops/backup/backup.mjs backup` before every upgrade. If it fails, the upgrade is aborted. |
| Hook `Job -db-migrate` | Only when `database.enabled`. Runs `node ops/postgres/pg-tool.mjs migrate` before install/upgrade. |
| Optional `StatefulSet -postgresql` | Off by default; meant for evaluation only. |

All pods run as non-root (uid 1000) with `allowPrivilegeEscalation: false`, all capabilities dropped, a read-only root filesystem, and no service-account token.

## 1. Build and push the images

```bash
docker build -t registry.example.com/vyncicd:1.0.0 .
docker build -f Dockerfile.runner -t registry.example.com/vyncicd-runner:1.0.0 .
docker push registry.example.com/vyncicd:1.0.0
docker push registry.example.com/vyncicd-runner:1.0.0
```

## 2. Create the secrets (values never go in `values.yaml`)

```bash
kubectl create namespace vyncicd
kubectl -n vyncicd create secret generic vyncicd-secrets \
  --from-literal=VYNCICD_SECRET="$(openssl rand -hex 32)" \
  --from-literal=RUNNER_SECRET="$(openssl rand -hex 32)" \
  --from-literal=VYNCICD_ENCRYPTION_KEY="$(openssl rand -hex 32)"

# Kubeconfigs of the clusters VynCICD deploys to (mounted at /etc/vyncicd/kubeconfigs/<key>)
kubectl -n vyncicd create secret generic vyncicd-kubeconfigs \
  --from-file=prod=./prod.kubeconfig --from-file=staging=./staging.kubeconfig

# Optional: external PostgreSQL
kubectl -n vyncicd create secret generic vyncicd-db \
  --from-literal=VYNCICD_DATABASE_URL='postgres://vyncicd:...@db.example.com:5432/vyncicd'
```

When you use PostgreSQL, the app will not start on an empty database. For a brand-new install, set `database.allowEmpty=true`. To move existing file data in, run `pg-tool.mjs import` first instead.

Keep a copy of `VYNCICD_ENCRYPTION_KEY` somewhere safe. Without it, the encrypted vault cannot be read.

When registering clusters in VynCICD, use the mounted path as the kubeconfig path, e.g. `/etc/vyncicd/kubeconfigs/prod`.

## 3. Install / upgrade

The same command is used for both install and upgrade:

```bash
helm upgrade --install vyncicd deploy/helm/vyncicd -n vyncicd \
  --set secrets.existingSecret=vyncicd-secrets \
  --set kubeconfigs.existingSecret=vyncicd-kubeconfigs \
  --set app.image.repository=registry.example.com/vyncicd,app.image.tag=1.0.0 \
  --set runner.image.repository=registry.example.com/vyncicd-runner,runner.image.tag=1.0.0 \
  --set publicUrl=https://ci.example.com \
  --set ingress.enabled=true,ingress.host=ci.example.com \
  --wait --timeout 10m
```

PostgreSQL storage: add `--set database.enabled=true,database.existingSecret=vyncicd-db`. Migrations then run as a hook before the new version starts.

The bundled database is for evaluation only:
1. Create a Secret holding `POSTGRES_PASSWORD`.
2. Set `postgresql.enabled=true,postgresql.existingSecret=<it>`.
3. Point the URL secret at `<release>-vyncicd-postgresql:5432`.

With the bundled database, migrations run post-install the first time.

### Safe upgrades

- **File storage (default):**
  - Each `helm upgrade` first archives `/app/data` into the snapshots PVC (keeping `backup.keep` archives).
  - The backup Job uses pod affinity to run on the app's node, because the data PVC is `ReadWriteOnce`.
  - Enable `backup.enabled` (the default) at install time, because the snapshots PVC is a normal resource created after hooks run.
- **PostgreSQL:** back up the database with your usual tooling before upgrading; the migration hook does not take a backup.
- The app uses `Recreate`: the old pod stops before the new one starts, so there is a short downtime and never two writers.

Copy archives off the cluster regularly; they contain the vault key material:

```bash
POD=$(kubectl -n vyncicd get pod -l app.kubernetes.io/component=app -o name | head -1)
kubectl -n vyncicd exec "$POD" -- ls /app/data   # live data
kubectl -n vyncicd get jobs                      # backup job (kept on failure for inspection)
```

To read the snapshots PVC, mount it in a temporary pod or set `backup.existingClaim` to storage you already back up.

## 4. Roll back

```bash
helm history vyncicd -n vyncicd
helm rollback vyncicd <REVISION> -n vyncicd --wait
```

`helm rollback` restores the previous images and settings but **not data**. If the newer version changed stored data, restore the pre-upgrade archive as well:

1. `kubectl -n vyncicd scale deploy/vyncicd --replicas=0`
2. Start a pod with the app image (uid 1000) that mounts the snapshots PVC at `/snapshots`, the data PVC at `/app/data`, and an `emptyDir` at `/scratch`. Because `restore` renames the data directory and a mount point cannot be renamed, restore into scratch space first and then copy the result:
   ```bash
   node ops/backup/backup.mjs restore --archive /snapshots/<archive> --data /scratch/data --yes
   find /app/data -mindepth 1 -maxdepth 1 ! -name lost+found -exec rm -rf {} +
   cp -a /scratch/data/. /app/data/
   ```
3. `helm rollback ...` (this scales the app back to 1).

## High availability (active/passive)

VynCICD keeps its working set in memory and is a **single writer**, so HA is active/passive: every app pod
campaigns for a PostgreSQL advisory lock, and only the holder hydrates from the database and serves.
Requirements: `database.enabled=true` and storage reachable from every replica.

```bash
helm upgrade --install vyncicd deploy/helm/vyncicd \
  --set secrets.existingSecret=vyncicd-secrets \
  --set database.enabled=true --set database.existingSecret=vyncicd-db \
  --set ha.enabled=true --set app.replicas=2 \
  --set persistence.data.accessMode=ReadWriteMany --set persistence.artifacts.accessMode=ReadWriteMany
```

- `ha.enabled` sets `VYNCICD_HA=1` and `VYNCICD_INSTANCE_ID=<pod name>`. `app.replicas > 1` without it fails to render.
- Readiness is `/api/health`. Standbys return `503 {"role":"standby"}`, so the Service only routes to the leader.
  Liveness becomes a TCP check, so standbys are not restarted.
- When the leader dies, its database session ends and the lock is released. A standby takes the lock,
  hydrates fresh from PostgreSQL and becomes ready. Expect a few seconds of 503s (the retry interval is
  `VYNCICD_HA_RETRY_MS`, default 5000 ms).
- Fencing: if the leader loses its lock connection, or a heartbeat (`VYNCICD_HA_HEARTBEAT_MS`) finds the lock
  gone, it stops serving and exits immediately. Kubernetes restarts it as a standby. Every storage flush also
  checks that the lock is still held before committing.
- Data and artifact volumes must be `ReadWriteMany`. Alternatively, set `ha.allowReadWriteOnce=true` and
  pin all replicas to one node with `app.nodeSelector`/`app.affinity`; this protects against process
  crashes but not node failure.
- The strategy stays `Recreate`: a rolling update would wait forever for new pods that cannot become ready
  while the old leader holds the lock.
- The runner is unaffected; it talks to the Service and so always reaches the leader.

See `ops/ha/README.md` for running without Kubernetes (PM2, nginx/HAProxy) and `ops/loadtest/` for load testing.

## Prerequisites and limitations

- Kubernetes 1.23+, a default StorageClass (or `persistence.*.storageClass`), and Helm 3.
- The runner image has no Docker daemon. Pipelines with Docker build stages need a runner on a host with Docker, or Kubernetes build pods. Deploy stages (kubectl, kustomize via `kubectl apply -k`, helm) work in the chart's runner.
- Helm deploy stages that use repository charts (`repo/chart`) need `helm repo add` on the runner (e.g. via `runner.extraEnv` plus an init script). Local charts in the repo and `oci://` refs work as-is.
- If the app logs filesystem write errors with `app.readOnlyRootFilesystem=true`, set it to `false`.
- `VYNCICD_ARTIFACT_DIR=/app/artifacts` is set when `persistence.artifacts.enabled`.

## Validating the chart

```bash
helm lint deploy/helm/vyncicd --strict --set secrets.existingSecret=x
helm template t deploy/helm/vyncicd --set secrets.existingSecret=x
```
