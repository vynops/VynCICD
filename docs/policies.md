# Supply chain and deploy policies

VynCICD can prove what was built (SBOM, signature, provenance), verify it before a deploy, and refuse deploys that
break per-environment rules or an OPA policy. All checks are enforced by the server and the runner; pipeline YAML
cannot switch them off.

| Layer | Where configured | Enforced by |
| --- | --- | --- |
| SBOM / sign / provenance | Build stage keys (`sbom`, `sign`, `provenance`, `images`) | Runner after the build command |
| Verify-before-deploy | Environment (`requireSignedImages`, `requireProvenance`, `cosignPublicKey`) | Runner (`cosign verify`) before applying |
| Deploy policy rules + OPA | **Policies** page (`PUT /api/policies`, admin) | Server, when a deploy stage starts |

## Supply chain

### What a build stage does

```yaml
- name: build
  type: build
  run: |
    docker build -t "$IMAGE" . && docker push "$IMAGE"
  sbom: true          # or "spdx" / "cyclonedx"
  sign: true
  provenance: true
  images: ["${IMAGE}"]  # optional, default ${IMAGE}; up to 20
```

After the `run` command succeeds, for each image:

1. **Resolve the digest** — from `repo@sha256:…` lines written to `$VYNCICD_IMAGE_REFS_FILE`, else from `images`
   (or `${IMAGE}`) via `docker inspect` (RepoDigests) or `crane`. Push the image in the build command.
2. **SBOM** — `syft` generates an SBOM (SPDX JSON by default, CycloneDX with `sbom: cyclonedx`), uploaded as a run
   artifact named `sbom-<short-digest>.<ext>`.
3. **Sign** — `cosign sign --key env://COSIGN_KEY <repo@digest>`.
4. **Provenance** — `cosign attest --type slsaprovenance1` with a VynCICD SLSA v1 predicate built by the server for
   the run.
5. **Record** — digest, SBOM, signature and attestation facts are stored and shown on the run and on
   **Supply chain** (`GET /api/supply-chain?runId=<id>`, viewer).

Requirements and limits:

| Item | Detail |
| --- | --- |
| Tools on the runner | `syft` (SBOM), `cosign` (sign/provenance/verify), optionally `crane`. A missing tool fails the stage with an install hint. |
| Vault secrets | `COSIGN_KEY` (private key PEM), `COSIGN_PASSWORD` (if the key is encrypted). Released **only** to build stages with `sign` or `provenance`, never put in the build command's environment. |
| Executor | Shell only; not with `executor: kubernetes`. |
| Fork PRs | SBOM only; no signing or attestation. |
| Runner options | `RUNNER_COSIGN_TLOG=true` uploads to / verifies against the Rekor transparency log (default off: `--tlog-upload=false` / `--insecure-ignore-tlog=true`); `RUNNER_COSIGN_ALLOW_INSECURE_REGISTRY=true` for plain-HTTP registries. |

Generate a key pair once (`cosign generate-key-pair`), store the private key and password in the vault, and the
public key in the target environments.

### Verify-before-deploy

Set on the environment (admin):

| Field | Effect |
| --- | --- |
| `requireSignedImages` | Before applying, the runner runs `cosign verify` for every image digest the stage deploys. |
| `requireProvenance` | The runner runs `cosign verify-attestation --type slsaprovenance1`. |
| `cosignPublicKey` | PEM public key; when empty, the environment vault secret `COSIGN_PUBLIC_KEY` is used. |

Verified images are pinned by digest for the apply. Verification **fails closed**: no key, no digest, or a failed
verification fails the stage before anything is applied. The same flags are also enforced as policy rules (below).

## Deploy policies

Configured per environment on the **Policies** page. Evaluated by the server when a native **deploy stage** asks to
start (`POST /api/runs/<id>/stage` with status `running`), **after** the approval gate.

### Rules

| Rule | Type | Denies when |
| --- | --- | --- |
| `requireSignedImages` | bool | an image digest has no recorded signature (also on if the environment requires it) |
| `requireProvenance` | bool | an image digest has no provenance attestation (also on if the environment requires it) |
| `requireSbom` | bool | an image digest has no SBOM |
| `maxSeverity` | `none` \| `low` \| `medium` \| `high` \| `critical` | the run's (or promoted source run's) scans found a higher severity, **or no scan exists** |
| `allowedRegistries` | list (max 50) | an image is not from a listed registry/repository prefix (`*` globs allowed) |
| `allowedBranches` | list of globs, `!pattern` negates | the run's branch does not match |
| `deployWindows` | list (max 20) of `{days, start, end}` | the current time is outside every window |

For the three `require*` rules, a deploy with no known image digests is denied — build with sign/provenance/sbom or
promote a recorded deployment.

### Deploy windows

Times are `HH:MM` in the **Settings timezone** (default UTC); `end` is exclusive; an `end` before `start` wraps past
midnight (`fri 22:00-02:00` also allows Saturday 00:00–02:00); `start == end` allows the whole day. In the UI, write one
window per line:

```text
mon-fri 09:00-17:00
sat,sun 10:00-12:00
```

### Example configuration (`PUT /api/policies`)

```json
{
  "environments": {
    "production": {
      "requireSignedImages": true,
      "requireProvenance": true,
      "requireSbom": true,
      "maxSeverity": "medium",
      "allowedRegistries": ["registry.<DOMAIN>/shop"],
      "allowedBranches": ["main", "release/*"],
      "deployWindows": [{ "days": ["mon", "tue", "wed", "thu"], "start": "09:00", "end": "16:00" }]
    },
    "staging": { "allowedBranches": ["!experimental/*"] }
  },
  "opa": { "url": "https://<OPA_HOST>:8181", "packagePath": "vyncicd/deploy", "timeoutMs": 3000 }
}
```

`GET /api/policies` (viewer) returns the configuration plus `opaTokenConfigured`. `PUT` requires admin.

## OPA integration

When `opa.url` is set, every deploy stage is also sent to Open Policy Agent:

- Request: `POST <url>/v1/data/<packagePath>` with body `{"input": {…}}`; `packagePath` defaults to `vyncicd/deploy`
  (dots or slashes). `timeoutMs` 100–30000, default 3000.
- Authentication: `Authorization: Bearer <VYNCICD_OPA_TOKEN>` when that env var is set (never put credentials in the
  URL).
- **Allowed** only if the result is `true`, or an object with `allow: true` and an empty `deny`. HTTP errors, timeouts
  and an undefined result **deny** (fail closed). `deny` entries become denial reasons.

### Input document

| Field | Content |
| --- | --- |
| `run` | `id`, `pipelineId`, `pipelineName`, `repoFullName`, `branch`, `commit`, `trigger`, `untrusted`, `promotion?` (`kind`, `sourceDeploymentId`, `sourceEnvironment`, `requestedBy`) |
| `stage` | `name`, `type`, `deployTool` |
| `environment` | `name`, `type`, `protected`, `requiresApproval`, `requireSignedImages`, `requireProvenance` |
| `pipeline` | `id`, `name`, `definitionSource` (or `null`) |
| `images[]` | `image`, `registry`, `digest?`, `recorded`, `signed`, `provenance`, `sbom`, `keyIds` |
| `scans` | `scans` (count), `critical`, `high`, `medium`, `low`, `highest` |
| `trigger`, `user` | Trigger and the requesting user (promoter, approver or commit author) |
| `approval` | `status`, `decidedBy`, `decidedAt` (or `null`) |
| `time`, `timezone` | ISO time of the decision and the Settings timezone |

### Rego example

```rego
package vyncicd.deploy

import rego.v1

default allow := false

allow if count(deny) == 0

deny contains msg if {
  input.environment.type == "production"
  input.run.trigger == "push"
  input.approval == null
  msg := "production deploys from push need an approval"
}

deny contains msg if {
  some img in input.images
  not startswith(img.registry, "registry.<DOMAIN>")
  msg := sprintf("image %s is from an untrusted registry", [img.image])
}

deny contains msg if {
  input.environment.type == "production"
  input.scans.critical > 0
  msg := "critical vulnerabilities found"
}
```

Test it: `curl -s -X POST https://<OPA_HOST>:8181/v1/data/vyncicd/deploy -d '{"input": {...}}'`.

## Decisions, audit and errors

- Every decision is written to the audit log as `policy.decision` (`allowed` / `denied`) with the reasons.
- A denied deploy makes the stage API answer **409**:

  ```json
  { "error": "Deploy denied by policy.", "code": "policy_denied", "reasons": ["Branch \"feature/x\" may not deploy to \"production\" (allowed: main, release/*)."] }
  ```

  The stage fails with log lines `[policy] - <reason>` and nothing is applied.
- If the policy evaluation itself throws, the deploy is denied (fail closed).

## Limitations

- Applies to native deploy stages only (not Jenkins or Argo CD runs, not shell commands that deploy by themselves).
- No "number of approvals" rule; use environment approvers.
- Signature/provenance/SBOM facts are checked for **digest** references only; tag-only images in a manifest cannot
  satisfy `require*` rules.
