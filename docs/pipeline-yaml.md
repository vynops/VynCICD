# Pipeline YAML (`.vyncicd.yml`)

Native pipelines can keep their stage list in the repository instead of the UI. To switch a pipeline:

1. Open **Pipelines → Edit** and set **Definition source** to *Repository file*.
2. Change the path if needed (default `.vyncicd.yml`).
3. Use **Preview from repo** to see exactly what the server will parse.

## How it is resolved

- **When it is read:** the server reads the file when a run is created by a push or PR webhook, a
  schedule, or a manual trigger.
- **Which commit:** it reads the run's exact commit when one is known, otherwise the head of the branch.
  The commit that was read is pinned on the run (`checkoutSha`), so the runner builds that same commit.
- **Where from:** the file is fetched with `git` from the configured Gitea source (Settings →
  Repositories → Gitea URL and token). This is the same source the runner clones from.
  - The fetch is shallow and limited by `VYNCICD_DEFINITION_TIMEOUT_MS` (default 30 s).
  - The temporary checkout is always removed.
- **Missing or invalid file:** the run is created as **failed**, with an error that names the file and
  line, e.g. `.vyncicd.yml:12: Stage "test" needs unknown stage "unit"`. There is no silent fallback to
  the UI stages.
- **Stored per run:** the resolved stages are stored on the run, so later edits to the file do not change
  existing runs.

Approval gates **cannot** be influenced from YAML. A stage is gated when it:

- deploys to a protected environment, or
- deploys to an environment that requires approval, or
- is a `manual` stage.

Manual triggers of a repository pipeline that deploys to a protected environment still require an admin.

## Format

```yaml
version: 1                  # optional, must be 1
runsOn: [linux]             # optional: runner labels required by every stage
executor: shell             # optional default for run/test/build stages: shell | kubernetes
stages:
  - name: install           # required, unique
    type: build             # run (default) | test | build | scan | deploy | notify | manual
    run: npm ci             # required for run/test/build
    timeoutMinutes: 15      # 1-1440 (default: Settings → default timeout)
    retryCount: 1           # 0-10
    allowFailure: false     # a failure is reported as "skipped" and does not stop the pipeline
    cache:
      key: npm-{{hashFiles('package-lock.json')}}
      paths: [node_modules]
  - name: lint
    run: npm run lint
    needs: [install]        # alias of dependsOn; a single name or a list
  - name: test
    type: test
    run: npm test
    needs: install
    reports:
      junit: reports/*.xml
  - name: build
    type: build
    run: npm run build
    needs: [lint, test]
    artifacts:
      paths: [dist/**]
      expireDays: 14        # 1-365, default 30
  - name: deploy-dev
    type: deploy
    environment: dev        # must be an existing environment
    needs: [build]
    manifest: |
      apiVersion: apps/v1
      kind: Deployment
      ...
```

Each error message includes the line number. The validator rejects:

- unknown keys;
- duplicate stage names;
- `needs` that point to unknown stages or to the stage itself, or that form a cycle;
- deploy stages without `environment` or `manifest`;
- deploy stages that target an environment that does not exist;
- `environment` on a stage that is not a deploy stage.

`${IMAGE}`, `${COMMIT}`, `${BRANCH}`, `${REPO_FULL}` and `${REGISTRY}` are available as environment
variables in commands and as template tokens in deploy manifests.

## Parallel stages (`needs`)

When **no** stage uses `needs`, stages run one after another in file order, exactly like UI pipelines.

As soon as **any** stage uses `needs`, the run becomes a graph:

- **Start order:**
  - Stages without `needs` start immediately.
  - Every other stage starts once all its `needs` have finished with `success` or `skipped`.
- **Concurrency:** the runner executes up to `RUNNER_STAGE_CONCURRENCY` stages of a run at once
  (default 4). They share one workspace.
- **Failures:**
  - When a stage fails, no new stages start.
  - Stages that are already running finish.
  - All remaining stages are reported as `skipped`.
- **Approval gates:**
  - A gate blocks only the stages that depend on it, directly or transitively. Independent branches keep
    running.
  - A stage never starts, and never receives vault secrets, while any transitive dependency is
    unapproved.
  - The run shows *awaiting approval* while any gate is pending.

The run page shows a graph view with stages grouped into columns by dependency depth.

## Artifacts

`artifacts.paths` lists workspace-relative files, directories or globs (`*`, `?`, `**`).

- **Upload:** after a stage succeeds, the runner packs the matches into `artifacts.tar.gz`. The archive is
  capped at `RUNNER_ARTIFACT_MAX_MB` (default 200). It is uploaded in chunks, and the server verifies its
  size and SHA-256.
- **Storage:** artifacts are kept outside the data directory, in `VYNCICD_ARTIFACT_DIR` (default
  `../vyncicd-artifacts` next to the app). The server-side limit is `VYNCICD_ARTIFACT_MAX_MB` (default
  500).
- **Expiry:** artifacts are deleted after `expireDays`. A pruner runs hourly and also removes artifacts of
  deleted runs.
- **Download:** logged-in users can download artifacts from the run page.

Before a stage starts, the runner restores into the workspace the artifacts of earlier stages that ran in
a **different** runner session:

- for sequential pipelines, all earlier stages;
- for graphs, the transitive `needs`.

So a stage resumed after an approval gate sees the build output of the stages before the gate.

## Test reports

`reports.junit` is a path or glob of JUnit XML files.

- The files are uploaded after the stage, even when it failed. The limit is 50 files of up to 20 MB each.
- The server totals the tests, failures and skips, and keeps up to 50 failed test names.
- The results are shown on the stage in the run page.

## Cache

`cache.key` may contain `{{hashFiles('glob', ...)}}`, which is a hash of the matching files, and `${VAR}`
for CI or stage variables.

Caches stay on the runner in `RUNNER_CACHE_DIR` (default `<RUNNER_WORKSPACE>/../runner-cache`) and are
scoped to pipeline and branch.

- **Restore:** before the stage.
- **Save:** after a successful stage, and only when the key was not already present.
- **Pruning:** least-recently-used entries are removed once the total exceeds `RUNNER_CACHE_MAX_MB`
  (default 2048).

## Runner labels (`runsOn`)

`runsOn` can be set in three places:

- on the pipeline (UI);
- at the top level of the YAML;
- on individual stages.

A run requires the union of all of them. Only a runner whose `RUNNER_LABELS` include every required label
claims it. A runner with `RUNNER_K8S_ENABLED=true` also has the `kubernetes` label. Claiming is atomic, so
two runners never execute the same run.

## Kubernetes executor

With `executor: kubernetes`, set on a stage or as the pipeline default, a `run`/`test`/`build` stage runs as
an ephemeral pod in `RUNNER_K8S_NAMESPACE`:

- **Image:** the stage `image`, or `node:20-bookworm` when none is set.
- **Checkout:** an init container clones the repository at the pinned commit.
- **Variables:** stage variables and vault secrets are passed through a per-stage Secret.
- **Logs:** streamed back with secret masking.
- **Cleanup:** the pod and the Secret are always deleted afterwards.

See [ops/k8s-runner/README.md](../ops/k8s-runner/README.md) for setup. Artifacts, cache and reports are not
supported on this executor yet; the validator rejects them.

## API

| Method & path | Role | Purpose |
| --- | --- | --- |
| `POST /api/pipelines/validate` `{ "yaml": "..." }` | editor | Parse YAML → `{ ok, stages, runsOn, executor }` or `{ ok: false, errors: [{ line, message }] }` |
| `POST /api/pipelines/validate` `{ "repoId", "branch", "path" }` | editor | Same, for the file in a repository branch |
| `GET /api/pipelines/:id/definition?branch=&path=` | viewer | Preview the repository file of a pipeline |
| `GET /api/runs/:id/artifacts` | viewer | List artifacts and test report files of a run |
| `GET /api/runs/:id/artifacts/:artifactId` | viewer | Download an artifact |
| `GET /api/runners` | viewer | Registered runners with online state |
