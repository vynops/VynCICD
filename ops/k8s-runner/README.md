# Kubernetes build pods for the VynCICD runner

Stages with `executor: kubernetes` run as short-lived pods instead of shell processes on the runner host. The
executor lives in `src/agent/k8s-executor.mjs`.

## What happens per stage

1. **Secret.** The runner creates a Secret named `vyncicd-<run>-<stage>-<rand>-env`. It holds the stage's
   CI variables, the vault secrets released for that stage, and the authenticated clone URL. The pod spec
   only references these values through `secretKeyRef`; it never contains them in plain text.
2. **Pod.** The runner creates a Pod with:
   - `restartPolicy: Never`, `automountServiceAccountToken: false` and `enableServiceLinks: false`;
   - an `activeDeadlineSeconds` of the stage timeout plus 2 minutes;
   - `allowPrivilegeEscalation: false`, the `RuntimeDefault` seccomp profile, and dropped capabilities;
   - an init container `clone` (`RUNNER_K8S_GIT_IMAGE`) that fetches exactly the run's pinned commit
     into an `emptyDir` mounted at `/workspace`. Only this container gets the clone URL;
   - a container `build` that runs the stage image with `sh -c "<run>"` in `/workspace`.
3. **Logs.** The runner streams `kubectl logs -f` into the run log, masking secret values.
4. **Result.** It reads the container exit code and enforces the stage timeout.
5. **Cleanup.** The Pod and the Secret are **always deleted**: on success, failure, timeout and errors.
   Every resource is labelled `app.kubernetes.io/managed-by=vyncicd`, `vyncicd.io/run-id`,
   `vyncicd.io/stage` and `vyncicd.io/runner`. When the runner starts, and on SIGTERM/SIGINT, it deletes
   any leftovers that carry its own runner label, for example after a crash.

Artifacts, cache and JUnit reports are not supported on this executor yet; the pipeline validator rejects
them.

## Setup

1. Apply the namespace, RBAC and limits:

   ```sh
   kubectl apply -f ops/k8s-runner/build-namespace.yaml
   ```

   This creates the following in `vyncicd-builds`:
   - the `vyncicd-runner` ServiceAccount, with a Role limited to `pods`, `pods/log` and `secrets`
     (create/get/list/watch/delete; `pods/log` is read-only);
   - a ResourceQuota and a LimitRange;
   - a NetworkPolicy that blocks ingress to build pods;
   - the `baseline` Pod Security level, enforced on the namespace.

   Adjust the quota to your cluster. If your git server and registries have fixed addresses, consider
   also restricting egress.

2. Build a kubeconfig for the ServiceAccount, on a machine with cluster-admin access:

   ```sh
   NS=vyncicd-builds
   SERVER=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
   CA=$(kubectl -n $NS get secret vyncicd-runner-token -o jsonpath='{.data.ca\.crt}')
   TOKEN=$(kubectl -n $NS get secret vyncicd-runner-token -o jsonpath='{.data.token}' | base64 -d)
   cat > vyncicd-builds.kubeconfig <<EOF
   apiVersion: v1
   kind: Config
   clusters: [{ name: builds, cluster: { server: "$SERVER", certificate-authority-data: "$CA" } }]
   users: [{ name: vyncicd-runner, user: { token: "$TOKEN" } }]
   contexts: [{ name: builds, context: { cluster: builds, user: vyncicd-runner, namespace: $NS } }]
   current-context: builds
   EOF
   ```

   Copy the file to the runner host, readable only by the runner user, e.g.
   `/home/vyncicd/kubeconfig/vyncicd-builds.yaml` with mode `0600`.

3. Configure the runner in `/home/vyncicd/vyncicd-runner.config.cjs` (pm2 `env`), then restart it:

   | Variable | Value |
   | --- | --- |
   | `RUNNER_K8S_ENABLED` | `true`. Also adds the `kubernetes` runner label. |
   | `RUNNER_K8S_KUBECONFIG` | Path from step 2. Falls back to `KUBECONFIG`. |
   | `RUNNER_K8S_NAMESPACE` | `vyncicd-builds` (default). |
   | `RUNNER_K8S_GIT_IMAGE` | Image for the clone init container (default `alpine/git:2.47.2`). |
   | `RUNNER_K8S_DEFAULT_IMAGE` | Stage image when the stage sets none (default `node:20-bookworm`). |
   | `RUNNER_K8S_CPU_REQUEST` / `_CPU_LIMIT` / `_MEMORY_REQUEST` / `_MEMORY_LIMIT` | Build container resources (defaults `250m` / `2` / `512Mi` / `4Gi`). |
   | `RUNNER_K8S_IMAGE_PULL_SECRET` | Optional pull secret name, created in the namespace. |
   | `RUNNER_ID`, `RUNNER_LABELS` | Stable runner id and labels, e.g. `linux,docker`. |

   `kubectl` must be installed on the runner host and on its `PATH`.

4. **Git access from the cluster.** The init container clones from the Gitea URL configured in
   Settings → Repositories. That URL must be reachable from the pods, so use a real hostname or IP, not
   `localhost`.

5. **Use it.** Set `executor: kubernetes` on a stage, or as the pipeline default in `.vyncicd.yml` or in the
   pipeline form. Runs with such stages require the `kubernetes` label, so only runners that have the
   executor enabled claim them.

## Verifying

```sh
kubectl auth can-i create pods -n vyncicd-builds --as=system:serviceaccount:vyncicd-builds:vyncicd-runner   # yes
kubectl auth can-i create deployments -n vyncicd-builds --as=system:serviceaccount:vyncicd-builds:vyncicd-runner  # no
kubectl auth can-i get secrets -n default --as=system:serviceaccount:vyncicd-builds:vyncicd-runner  # no
kubectl -n vyncicd-builds get pods,secrets -l app.kubernetes.io/managed-by=vyncicd   # empty when idle
```

The manifest generation is unit-tested (`tests/pipeline-engine.test.mjs`). Execution against a real cluster
has not been tested in CI; trigger a small pipeline first (for example `run: node --version`) and check the
run log.
