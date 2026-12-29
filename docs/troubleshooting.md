# Troubleshooting

Start with `pm2 logs vyncicd`, `pm2 logs vyncicd-runner`, the run's stage logs and `GET /api/health`. Admins can
check **Settings → Audit Log** for denied or failed actions.

## App and storage

| Symptom | Cause / fix |
| --- | --- |
| App does not start / crashes after upgrade | Run `npm install && npm run build` again, then `pm2 restart vyncicd`. Check `pm2 logs vyncicd`. |
| API answers `503 "session secret missing"` | `VYNCICD_SECRET` not set for the app process. Add it to `.env.local`, `pm2 restart vyncicd --update-env`. |
| Log: `[storage] The database is empty…` | PostgreSQL mode with an empty database. Import data (`pg-tool import --data ./data`) or, for a fresh install only, set `VYNCICD_DATABASE_ALLOW_EMPTY=1`. |
| `/api/health` shows `storage.healthy: false` or growing `pendingWrites` | Database unreachable; writes are retried every 2 s. Fix connectivity — unflushed writes are lost if the process dies. |
| Every request returns `503 {"status":"standby"}` | HA standby: this instance does not hold the leader lock. Expected — route traffic to the leader (load balancer must retry on 503). If **no** instance is leader, check database connectivity and `VYNCICD_HA=1`/`VYNCICD_DATABASE_URL` on all instances. |
| `503 role "fenced"` then the process exits | The leader lost its lock (DB outage or another leader). PM2/Kubernetes restarts it as standby; never run PM2 in cluster mode. |
| Vault secrets "could not be decrypted" | Different `VYNCICD_ENCRYPTION_KEY` / `data/secrets.key` than when the secrets were saved (e.g. after restore or on a standby). Restore the original key. |
| API calls return `403 PASSWORD_CHANGE_REQUIRED` | Change the initial password first (`/change-password`). |

## Webhooks and triggers

| Symptom | Cause / fix |
| --- | --- |
| Webhook delivery `401 invalid signature` | Webhook secret in the Git provider differs from Settings (or env default). |
| `200 {"message":"no matching pipelines"}` | No enabled pipeline for that repository full name matches the branch/tag/path filters or `triggerOn`. |
| Fork PR not started for Jenkins/Argo CD pipelines | By design; fork PRs only run native pipelines ([admin.md](admin.md#fork-pull-requests-untrusted-runs)). |
| Run fails immediately with `.vyncicd.yml:<line>: …` | Invalid or missing definition file. Validate with **Preview from repo** or `POST /api/pipelines/validate`. |
| Manual trigger `403 Only admins can run pipelines that deploy to protected environment(s)` | Protected environments need an admin for manual runs. |
| Manual trigger 403 team access | Pipeline `ownerTeams` or environment `deployTeams` exclude you. |

## Runner

| Symptom | Cause / fix |
| --- | --- |
| Runner logs `401 Unauthorized` | `RUNNER_SECRET` differs between app and runner. |
| Runs stay **pending** | No online runner has all labels in the run's `runsOn` (stage `executor: kubernetes` adds `kubernetes`). Check the Runners page; set `RUNNER_LABELS` / `RUNNER_K8S_ENABLED`. |
| Runner shown offline | No heartbeat for 60 s: process stopped or cannot reach `VYNCICD_URL`. |
| `stage requires the Kubernetes executor but RUNNER_K8S_ENABLED is not set` | Set `RUNNER_K8S_ENABLED=true` and `RUNNER_K8S_KUBECONFIG` on the runner that claimed it. |
| Fork PR fails: `fork pull request builds need the Kubernetes executor` | Use a runner with `RUNNER_K8S_ENABLED=true` (recommended) or, unsafe, `RUNNER_ALLOW_UNTRUSTED_HOST=true`. |
| `Secrets are only released to a stage that is executing` (409) | The stage is not running yet or is waiting for approval; approve or check the stage order. |
| Clone fails | Gitea URL/token in Settings (or `GITEA_URL`/`GITEA_TOKEN` fallback) wrong or unreachable from the runner. |

## Kubernetes build pods

| Symptom | Cause / fix |
| --- | --- |
| `forbidden` creating pods / secrets / `pods/exec` | Service account RBAC incomplete. Re-apply `ops/k8s-runner/build-namespace.yaml`; check `kubectl auth can-i create pods/exec -n vyncicd-builds --as system:serviceaccount:vyncicd-builds:vyncicd-runner`. |
| `ErrImagePull` / `ImagePullBackOff` | Stage `image` wrong or private: set `RUNNER_K8S_IMAGE_PULL_SECRET`. |
| Clone init container fails | Git server not reachable from the pod network (egress policy, DNS, internal hostname). |
| Exit code 125 `stage inputs were not delivered` | Restoring artifacts/cache into the pod failed or timed out (`kubectl exec` blocked, size limits). Check the runner log lines before it. |
| Pod `Pending` / quota exceeded | ResourceQuota or LimitRange in `vyncicd-builds`; lower `RUNNER_K8S_*_REQUEST` or raise the quota. |
| `outputs exceed the … MB limit` | Stage artifacts/cache are too large to copy out of the pod; shrink `artifacts.paths`/`cache.paths` or raise `RUNNER_ARTIFACT_MAX_MB` / `RUNNER_CACHE_MAX_MB`. |
| Validator: `sbom, sign and provenance are not supported with the kubernetes executor` | Use the shell executor for signing build stages. |

## Deploys, policies and supply chain

| Symptom | Cause / fix |
| --- | --- |
| Stage fails with `[policy] - …` lines (API `409 policy_denied`) | A deploy policy rule or OPA denied it. The reasons name the rule (branch, registry, window, scan, signature). Fix the input or adjust the policy on **Policies**; see the `policy.decision` audit entry. |
| `… requires signature, but no image digests are known for this deploy` | `require*` rules need digests: build with `sign`/`provenance`/`sbom`, or promote a recorded deployment. Tag-only manifests cannot pass. |
| `no security scan exists for this run or commit` | `maxSeverity` is set; add a `scan` stage before the deploy. |
| `Outside the deploy windows of …` | Times are in the Settings timezone; retry inside a window. |
| `OPA policy check timed out … (fail closed)` / `not defined (no result)` | OPA unreachable, wrong `packagePath`, or the rule is undefined for this input. Test with `curl -X POST <OPA_URL>/v1/data/<package>`. |
| `syft is required by this stage but was not found on the runner` / same for `cosign` | Install the tool on the runner host (PATH of the runner process). |
| `could not resolve the digest of …` | Push the image in the build command, write `repo@sha256:…` to `$VYNCICD_IMAGE_REFS_FILE`, or install `crane`. |
| Signing fails: no `COSIGN_KEY` | Add `COSIGN_KEY` (and `COSIGN_PASSWORD`) to the vault; they are only released to `build` stages with `sign`/`provenance`. |
| `cosign verify` fails before deploy | Wrong `cosignPublicKey` / `COSIGN_PUBLIC_KEY`, image not signed with the matching key, or Rekor setting mismatch (`RUNNER_COSIGN_TLOG` must match how it was signed). Plain-HTTP registry: `RUNNER_COSIGN_ALLOW_INSECURE_REGISTRY=true`. |
| `[analysis] … FAIL`, deployment `rolled_back` | Canary/blue-green/rolling analysis failed (readiness, restarts, HTTP success rate, Prometheus threshold). The previous version is restored automatically; read the `[analysis]` lines and the deployment record. |
| Deployment `failed` (not rolled back) | Nothing to roll back to (first deploy) or rollback itself failed — fix and redeploy. |
| Stage times out during canary | `timeoutMinutes` must cover all step pauses and analysis. |
| `helm binary not found on the runner host` | Install Helm 3 on the runner. |
| Kubernetes `401 Unauthorized` / `CrashLoopBackOff` / `exec format error` | Cluster kubeconfig expired (re-run the cluster **Check**), app crashing (`kubectl logs`), or image built for the wrong CPU architecture. |
| Approval button missing | You are not in the environment's `approvers`/`approverTeams` (when both are empty, only admins approve). |
