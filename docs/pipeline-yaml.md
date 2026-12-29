# Pipeline YAML reference (`.vyncicd.yml`)

Native pipelines define their stages either in the UI or in a repository file. This page is the full reference for
the file format. The same rules apply to stages edited in the UI.

**Contents:** [Using a repository file](#using-a-repository-file) · [Top-level keys](#top-level-keys) ·
[Stage keys](#stage-keys) · [Stage types](#stage-types) · [Variables](#variables) · [needs / DAG](#needs-and-parallel-stages) ·
[Executors](#executors) · [Artifacts](#artifacts) · [Cache](#cache) · [Test reports](#test-reports) ·
[Retries, timeouts, allowFailure](#retries-timeouts-and-allowfailure) · [runsOn](#runner-labels-runson) ·
[Deploy stages](#deploy-stages) · [Strategies](#deployment-strategies) · [Supply chain](#supply-chain-keys) ·
[Templates](#templates) · [Examples](#worked-examples) · [API](#api)

## Using a repository file

1. Open **Pipelines → Edit** and set **Definition source** to *Repository file*.
2. Change the path if needed (default `.vyncicd.yml`; max file size 256 KB).
3. Use **Preview from repo** to see exactly what the server will parse.

How the file is resolved:

- **When:** when a run is created (push/PR webhook, schedule, manual trigger).
- **Which commit:** the run's exact commit when known, otherwise the branch head. The commit read is pinned on the run
  (`checkoutSha`), so the runner builds the same commit.
- **Where from:** a shallow `git` fetch from the configured Gitea source (Settings → Repositories → Gitea URL and
  token), limited by `VYNCICD_DEFINITION_TIMEOUT_MS` (default 30 s).
- **Missing or invalid file:** the run is created as **failed** with an error naming file and line, e.g.
  `.vyncicd.yml:12: Stage "test" needs unknown stage "unit"`. There is no fallback to the UI stages.
- **Stored per run:** resolved stages (and resolved template versions) are stored on the run; later edits to the file
  do not change existing runs.

Approval gates **cannot** be influenced from YAML (see [admin.md](admin.md#approvals-and-protected-environments)).

## Top-level keys

| Key | Type | Meaning |
| --- | --- | --- |
| `version` | `1` | Optional; must be `1`. |
| `runsOn` | label or list | Runner labels required by every stage. |
| `executor` | `shell` \| `kubernetes` | Default executor for `run`/`test`/`build` stages (default `shell`). |
| `stages` | list | The stages (required unless `extends` is used). Entries are stage mappings or [`uses:` entries](#using-a-stages-template-uses). |
| `extends` | string | Pipeline template reference (`name@range`) — see [extends](#extending-a-pipeline-template-extends). |
| `with` | map | Inputs for `extends`; only valid together with `extends`. |

Unknown keys are errors.

## Stage keys

| Key | Type | Valid on | Meaning |
| --- | --- | --- | --- |
| `name` | string | all | **Required**, unique. `^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`. |
| `type` | string | all | `run` (default), `test`, `build`, `scan`, `deploy`, `notify`, `manual`. |
| `run` | string | all | Shell command(s), run with `bash -c`. **Required** for `run`/`test`/`build`. |
| `image` | string | all | Container image; used by the Kubernetes executor. |
| `needs` | string or list | all | Stages that must finish first (alias of `dependsOn`). |
| `allowFailure` | bool | all | A failure is reported as `skipped` and does not stop the pipeline. |
| `timeoutMinutes` | int 1–1440 | all | Stage timeout (default: Settings → default timeout). |
| `retryCount` | int 0–10 | all | Extra attempts after a failure (default: Settings). |
| `runsOn` | label or list | all | Extra runner labels for the run. |
| `executor` | `shell` \| `kubernetes` | run/test/build | Overrides the top-level `executor`. |
| `artifacts` | `{paths, expireDays}` | all | Files to keep after the stage. |
| `cache` | `{key, paths}` | all | Dependency cache. |
| `reports` | `{junit}` | all | JUnit XML test reports. |
| `environment` | string | deploy | **Required** on deploy stages; must be an existing environment. |
| `manifest` | string | deploy | Inline Kubernetes YAML (`deployTool: kubectl`). |
| `deployTool` | `kubectl` \| `helm` \| `kustomize` | deploy | Default `kubectl`. |
| `chart`, `chartVersion`, `release`, `namespace`, `valuesFiles`, `set`, `helmTimeout` | — | deploy (helm) | See [Helm](#helm). |
| `overlay` | string | deploy (kustomize) | Overlay directory. |
| `strategy`, `blueGreen`, `canary`, `analysis` | — | deploy | See [strategies](#deployment-strategies). |
| `sbom`, `sign`, `provenance`, `images` | — | build | See [supply chain](#supply-chain-keys). |

The validator reports every problem with its line number. It rejects unknown keys, duplicate stage names, `needs`
pointing to unknown stages or to the stage itself, cycles, deploy stages without `environment`, unknown environments,
`environment` or deploy keys on non-deploy stages, and supply-chain keys on non-build stages.

## Stage types

| Type | Runs | Notes |
| --- | --- | --- |
| `run` | `run` command | Default type. |
| `test` | `run` command | Use with `reports.junit`. |
| `build` | `run` command, then optional SBOM/sign/provenance | Gets `VYNCICD_IMAGE_REFS_FILE`. |
| `scan` | Security scan with Trivy (`aquasec/trivy` via Docker) as configured in Settings → Security | Results go to the Security page and feed `maxSeverity` policies. |
| `deploy` | Deploy to the environment's cluster | kubectl / helm / kustomize. |
| `notify` | Placeholder (logs only) | Use pipeline **Notifications** for Slack/Teams/email. |
| `manual` | Nothing; always needs approval | An explicit approval gate. |

## Variables

Every stage gets these environment variables, also usable as `${VAR}` tokens in manifests, Helm `set` values,
`analysis` URLs and cache keys:

| Variable | Value |
| --- | --- |
| `CI` | `true` |
| `COMMIT`, `BRANCH`, `REPO_FULL`, `REPO_SLUG` | Run commit, branch, `owner/repo`, `owner-repo` |
| `REGISTRY` | Runner `REGISTRY_URL` |
| `IMAGE` | `${REGISTRY}/${REPO_FULL}:${COMMIT}` |
| `K8S_IMAGE` | Same image via `K8S_REGISTRY_URL` (registry name as seen from the cluster) |
| `VYNCICD_IMAGE_REFS_FILE` | File where a build may write `repo@sha256:…` lines (one per image) |
| `DEPLOY_ENV`, `DEPLOY_CLUSTER` | Deploy stages: target environment and cluster |
| `VYNCICD_IMAGE`, `VYNCICD_IMAGE_REPOSITORY`, `VYNCICD_IMAGE_TAG`, `VYNCICD_IMAGE_DIGEST`, `VYNCICD_IMAGES` | Deploy stages: the image being deployed (pinned digest for promotions/rollbacks) |
| `VYNCICD_ANALYSIS_PHASE`, `VYNCICD_ANALYSIS_TARGET`, `VYNCICD_ANALYSIS_NAMESPACE`, `VYNCICD_STRATEGY` | Analysis URLs/queries |

Plus pipeline and environment vault secrets released for that stage (masked in logs).
`{{env}}` in `chart`, `release`, `namespace`, `valuesFiles`, `set` values, `overlay`, strategy object names and
analysis URLs is replaced by the target environment name.

## needs and parallel stages

When **no** stage uses `needs`, stages run one after another in file order.

As soon as **any** stage uses `needs`, the run becomes a graph (DAG):

- Stages without `needs` start immediately; others start when all their `needs` finished with `success` or `skipped`.
- The runner executes up to `RUNNER_STAGE_CONCURRENCY` stages at once (default 4). On the shell executor they share
  one workspace.
- When a stage fails, no new stages start, running stages finish, and the rest are `skipped`.
- An approval gate blocks only stages that depend on it (directly or transitively); independent branches keep running.
  A stage never starts, and never receives secrets, while any dependency is unapproved.

The run page shows a graph view grouped by dependency depth.

## Executors

| Executor | Where it runs | Requirements |
| --- | --- | --- |
| `shell` (default) | `bash -c` on the runner host, in the run workspace | Tools on the runner host |
| `kubernetes` | One ephemeral pod per stage in `RUNNER_K8S_NAMESPACE` | Runner with `RUNNER_K8S_ENABLED=true` ([setup](admin.md#kubernetes-build-pods)) |

Kubernetes executor details:

- Only `run`, `test` and `build` stages; the run requires the runner label `kubernetes` automatically.
- Image: the stage `image`, else `RUNNER_K8S_DEFAULT_IMAGE` (`node:20-bookworm`).
- An init container clones the repository at the pinned commit; variables and secrets come from a per-stage Secret.
- Each pod starts from a fresh clone; artifacts of the stages it depends on are restored into it.
- `artifacts`, `cache` and `reports.junit` are supported (collected with `kubectl exec … tar`).
- **Not supported:** `sbom`, `sign`, `provenance` (the validator rejects them).
- Pod and Secret are always deleted afterwards; cancelling a run force-deletes the pod.

## Artifacts

```yaml
artifacts:
  paths: [dist/**, coverage/lcov.info]   # 1-50 workspace-relative paths/globs (*, ?, **); no "..", no absolute paths
  expireDays: 14                         # 1-365, default 30
```

- Uploaded after a **successful** stage as `artifacts.tar.gz`, capped by `RUNNER_ARTIFACT_MAX_MB` (default 200) on the
  runner and `VYNCICD_ARTIFACT_MAX_MB` (default 500) on the server, checked by size and SHA-256.
- Stored in `VYNCICD_ARTIFACT_DIR`; an hourly pruner deletes expired artifacts and those of deleted runs.
- Downloadable from the run page.
- Before a stage starts, artifacts of earlier stages that ran in a different runner session (e.g. before an approval
  gate) or in a pod are restored: all earlier stages for sequential pipelines, the transitive `needs` for graphs.

## Cache

```yaml
cache:
  key: npm-{{hashFiles('package-lock.json')}}-${BRANCH}   # max 200 chars
  paths: [node_modules]
```

- `{{hashFiles('glob', ...)}}` hashes matching files; `${VAR}` expands CI/stage variables.
- Stored on the runner in `RUNNER_CACHE_DIR`, scoped to pipeline and branch.
- Restored before the stage; saved after a successful stage only when the key was a miss; LRU-pruned above
  `RUNNER_CACHE_MAX_MB` (default 2048).
- Fork-PR runs read the cache but never write it.

## Test reports

```yaml
reports:
  junit: reports/**/*.xml
```

Uploaded after the stage even when it failed (up to 50 files of 20 MB). The server totals tests, failures and skips,
keeps up to 50 failed test names and shows them on the stage.

## Retries, timeouts and allowFailure

| Key | Effect |
| --- | --- |
| `timeoutMinutes` | Kills the stage after N minutes (1–1440). For progressive deploys it must cover all pauses and analysis. |
| `retryCount` | Re-runs a failed stage up to N more times (0–10). |
| `allowFailure: true` | A failure is shown as `skipped`; dependent stages and the pipeline continue. |

Defaults for timeout and retries come from **Settings** (default timeout / retry count).

## Runner labels (runsOn)

`runsOn` may be set on the pipeline (UI), at the top of the file and on stages. A run requires the union. Only a runner
whose `RUNNER_LABELS` include every label claims it; a `kubernetes` executor stage adds `kubernetes`. Claiming is atomic.
Labels use the same pattern as stage names.

## Deploy stages

A deploy stage targets an **environment**; the environment selects the registered cluster, and the manifest/chart
decides the namespace. The runner resolves the target from the server at run time.

### kubectl (default)

```yaml
- name: deploy-dev
  type: deploy
  environment: dev
  manifest: |
    apiVersion: apps/v1
    kind: Deployment
    metadata: { name: web, namespace: web-dev }
    spec:
      replicas: 2
      selector: { matchLabels: { app: web } }
      template:
        metadata: { labels: { app: web } }
        spec:
          containers:
            - name: web
              image: ${K8S_IMAGE}
```

### Helm

| Key | Meaning |
| --- | --- |
| `deployTool: helm` | Runs `helm upgrade --install --atomic --wait`. Helm 3 must be on the runner. |
| `chart` | **Required.** Repository path, `repo/chart`, or `oci://` reference. |
| `chartVersion` | `--version` for repo/OCI charts. |
| `release` | **Required.** Lowercase DNS name; may use `{{env}}`. |
| `namespace` | `--namespace`; may use `{{env}}`. |
| `valuesFiles` | Up to 20 repository paths, e.g. `values-{{env}}.yaml`. |
| `set` | Map of up to 50 `key: "value"` single-line strings; supports `${VAR}`. |
| `helmTimeout` | e.g. `300s`, `5m`, `1h` (default: stage timeout − 30 s, min 60 s). |

Reference `${VYNCICD_IMAGE_REPOSITORY}` / `${VYNCICD_IMAGE_DIGEST}` (or `${VYNCICD_IMAGE}`) in `set` so promotions and
rollbacks deploy the pinned digest; the runner warns otherwise.

### Kustomize

`deployTool: kustomize` with `overlay: k8s/overlays/{{env}}` runs `kubectl apply -k <overlay>`.

Paths may not leave the repository checkout. After a successful apply, workload images are resolved to digests and
recorded on the deployment, so **Promote** and **Rollback** redeploy exactly that digest.

## Deployment strategies

| `strategy` | Tools | Behavior |
| --- | --- | --- |
| `rolling` (default) | kubectl, helm, kustomize | Normal apply; with `analysis`, checks after rollout and rolls back automatically on failure. |
| `blue-green` | kubectl only | Deploys the inactive color, analyses it, switches the Service selector, keeps the old color for `scaleDownDelay`, then scales it to 0. |
| `canary` | kubectl only | Shifts traffic step by step to a canary Deployment, analysing after each step; rolls back on failure, promotes at the end. |

```yaml
blueGreen:
  deployment: web          # optional: Deployment in the manifest (default: the only one)
  service: web             # optional: Service whose selector is switched
  scaleDownDelay: 60s      # default 60s, max 1h

canary:
  deployment: web
  service: web
  ingress: web             # optional NGINX ingress: route by canary-weight annotation (needs service)
  steps:                   # 1-10 steps; weight 1-90, strictly increasing
    - { weight: 10, pause: 60s }
    - { weight: 50, pause: 2m }
```

Without `ingress`, canary weights are approximated by the replica ratio (precision depends on replica count); the
achieved weight is recorded per step.

### analysis

```yaml
analysis:
  readinessTimeout: 5m       # wait for rollout/pod readiness (default 5m)
  maxRestarts: 1             # container restarts tolerated (0-100, default 1)
  http:
    url: https://web-${DEPLOY_ENV}.<DOMAIN>/healthz   # http(s) URL or ${VAR}
    expectedStatus: 200      # default 200
    probes: 10               # 1-100, default 10
    interval: 2s             # max 60s, default 2s
    minSuccessRate: 95       # percent, default 95
  prometheus:
    url: http://<PROMETHEUS>:9090
    query: sum(rate(http_requests_total{app="web",code=~"5.."}[1m]))
    comparison: "<"          # < <= > >= ==
    threshold: 1
    allowNoData: false       # no data = fail unless true
```

Durations are seconds (number) or `Ns`/`Nm`/`Nh`, max 1 h. Every check is logged as
`[analysis] <phase> · <check>: PASS|FAIL` and recorded on the deployment. A failed check rolls back
(`rolled_back`) or, when nothing can be rolled back, marks the deployment `failed`; both count as failures in DORA
metrics.

## Supply-chain keys

Only on `build` stages, only with the `shell` executor. Details and verification: [policies.md](policies.md#supply-chain).

| Key | Values | Effect |
| --- | --- | --- |
| `sbom` | `true`, `false`, `"spdx"`, `"cyclonedx"` | Generate an SBOM with `syft` per image digest (`true` = SPDX), stored as an artifact. |
| `sign` | bool | `cosign sign` each digest with vault key `COSIGN_KEY` (`COSIGN_PASSWORD` optional). |
| `provenance` | bool | Attach an SLSA v1 provenance attestation (`cosign attest`). |
| `images` | list of 1–20 refs | Images the stage builds (default `${IMAGE}`); `${VAR}` allowed. |

Digests come from `$VYNCICD_IMAGE_REFS_FILE`, else the `images` list / `${IMAGE}` via `docker inspect` or `crane`.
**Push the image in the build command** before signing.

## Templates

Templates are versioned, reusable stage lists or whole pipelines, published under **Templates** (editor;
`POST /api/templates`; further versions only by the template's owner teams, its creator or an admin). A template has a name (`^[a-z0-9][a-z0-9._-]{0,62}$`), a kind (`stages` or `pipeline`), and
immutable semver versions, each with a YAML body (max 128 KB) and typed inputs (max 50):

| Input field | Meaning |
| --- | --- |
| `name` | `^[A-Za-z_][A-Za-z0-9_-]{0,62}$` |
| `type` | `string`, `number` or `boolean` |
| `required`, `default`, `description` | Usual meaning |

Inside a body, `${{ inputs.<name> }}` is the **only** expression; it is substituted in string values only (never in
keys), so inputs cannot inject YAML structure. `${VAR}` tokens are left for the runner.

**References:** `name@1.2.3` (exact), `name@^1.2`, `name@~1.2.3`, `name@1`, `name@1.2`, `name@latest`. Ranges skip
deprecated versions; an exact pin to a deprecated version still resolves with a warning. Templates may nest up to 3
levels. Each run records the versions it used (`templates`, e.g. `go-ci@1.4.0`).

### Using a stages template (`uses`)

```yaml
stages:
  - uses: go-ci@^1.2       # allowed keys: uses, with, name, needs
    name: ci               # prefix for expanded stages (default: template name)
    with: { goVersion: "1.22", lint: true }
  - name: package
    type: build
    run: make package
    needs: ci              # = after every stage of the "ci" group
```

Expanded stages are named `<name>-<stage>` (e.g. `ci-test`). A `stages` template body may only contain `stages`,
`runsOn` and `executor`.

### Extending a pipeline template (`extends`)

```yaml
version: 1
extends: org-standard@^2
with: { service: web }
stages:                    # optional: same name replaces the template stage, new names are appended
  - name: test
    type: test
    run: make test-integration
```

Deprecate a version or template with `PATCH /api/templates/<id>` `{ "deprecated": true, "version": "1.2.0", "message": "…" }`
(editor; template owner teams apply).

## Worked examples

### 1. Simple CI

```yaml
version: 1
stages:
  - name: install
    run: npm ci
  - name: lint
    run: npm run lint
  - name: test
    type: test
    run: npm test -- --reporter=junit --outputFile=reports/junit.xml
    reports: { junit: reports/junit.xml }
  - name: build
    type: build
    run: npm run build
```

### 2. DAG with artifacts and cache

```yaml
version: 1
runsOn: [linux]
stages:
  - name: install
    run: npm ci
    cache:
      key: npm-{{hashFiles('package-lock.json')}}
      paths: [node_modules]
  - name: lint
    run: npm run lint
    needs: install
  - name: unit
    type: test
    run: npm test
    needs: install
    retryCount: 1
    reports: { junit: reports/*.xml }
  - name: e2e
    type: test
    run: npm run e2e
    needs: install
    allowFailure: true
    timeoutMinutes: 30
  - name: build
    type: build
    run: npm run build
    needs: [lint, unit]
    artifacts: { paths: [dist/**], expireDays: 7 }
  - name: image
    type: build
    executor: kubernetes
    image: gcr.io/kaniko-project/executor:debug   # example builder image
    run: /kaniko/executor --context "$PWD" --destination "${IMAGE}"
    needs: build                                  # dist/ is restored into the pod
```

### 3. Canary deploy with analysis

```yaml
version: 1
stages:
  - name: build
    type: build
    run: docker build -t "$IMAGE" . && docker push "$IMAGE"
  - name: deploy-prod
    type: deploy
    environment: production
    needs: build
    timeoutMinutes: 30                   # covers 3 pauses + analysis
    strategy: canary
    canary:
      deployment: web
      service: web
      steps:
        - { weight: 10, pause: 2m }
        - { weight: 30, pause: 5m }
        - { weight: 60, pause: 5m }
    analysis:
      maxRestarts: 0
      http: { url: "https://<APP_HOST>/healthz", probes: 20, interval: 3s, minSuccessRate: 99 }
      prometheus:
        url: http://<PROMETHEUS>:9090
        query: sum(rate(http_requests_total{app="web",code=~"5.."}[2m])) / sum(rate(http_requests_total{app="web"}[2m]))
        comparison: "<"
        threshold: 0.01
    manifest: |
      apiVersion: apps/v1
      kind: Deployment
      metadata: { name: web, namespace: web }
      spec:
        replicas: 10
        selector: { matchLabels: { app: web } }
        template:
          metadata: { labels: { app: web } }
          spec:
            containers: [{ name: web, image: "${K8S_IMAGE}", ports: [{ containerPort: 8080 }] }]
      ---
      apiVersion: v1
      kind: Service
      metadata: { name: web, namespace: web }
      spec:
        selector: { app: web }
        ports: [{ port: 80, targetPort: 8080 }]
```

### 4. Build, sign and deploy to a policy-protected environment

Environment `production` has `requireSignedImages` and `requireProvenance` enabled and a cosign public key; its deploy
policy allows only `registry.<DOMAIN>` and branch `main` ([policies.md](policies.md)). Vault (pipeline scope):
`COSIGN_KEY`, `COSIGN_PASSWORD`.

```yaml
version: 1
stages:
  - name: build
    type: build
    run: |
      docker build -t registry.<DOMAIN>/shop/api:${COMMIT} .
      docker push registry.<DOMAIN>/shop/api:${COMMIT}
      docker inspect --format '{{index .RepoDigests 0}}' registry.<DOMAIN>/shop/api:${COMMIT} >> "$VYNCICD_IMAGE_REFS_FILE"
    images: ["registry.<DOMAIN>/shop/api:${COMMIT}"]
    sbom: spdx
    sign: true
    provenance: true
  - name: scan
    type: scan
    needs: build
  - name: deploy-prod
    type: deploy
    environment: production       # gated: approval + policy + cosign verify
    needs: scan
    deployTool: helm
    chart: charts/api
    release: api-{{env}}
    namespace: shop
    valuesFiles: ["charts/api/values-{{env}}.yaml"]
    set:
      image.repository: ${VYNCICD_IMAGE_REPOSITORY}
      image.digest: ${VYNCICD_IMAGE_DIGEST}
    analysis:
      http: { url: "https://<APP_HOST>/healthz" }
```

### 5. Template use

```yaml
version: 1
stages:
  - uses: node-ci@^1
    name: ci
    with: { nodeVersion: "20", runE2e: false }
  - uses: k8s-deploy@1.3.0
    name: dev
    needs: ci
    with: { environment: dev, app: web }
```

## API

| Method & path | Role | Purpose |
| --- | --- | --- |
| `POST /api/pipelines/validate` `{ "yaml": "..." }` | editor | Parse YAML → `{ ok, stages, runsOn, executor }` or `{ ok: false, errors: [{ line, message }] }` |
| `POST /api/pipelines/validate` `{ "repoId", "branch", "path" }` | editor | Same, for the file in a repository branch |
| `GET /api/pipelines/:id/definition?branch=&path=` | viewer | Preview the repository file of a pipeline |
| `GET /api/templates`, `POST /api/templates`, `PATCH /api/templates/:id` | viewer / editor / editor | List, publish, deprecate templates |
| `GET /api/runs/:id/artifacts` | viewer | List artifacts and test report files of a run |
| `GET /api/runs/:id/artifacts/:artifactId` | viewer | Download an artifact |
| `GET /api/runners` | viewer | Registered runners with online state |

See [api.md](api.md) for the full endpoint list.
