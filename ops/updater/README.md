# Client-approved updater

The **Settings > About** panel checks published GitHub releases,
shows the enrolled installed version/commit/date and added/changed/deleted
files, and records verification and installation history. Admins can check
releases; only the designated active **super-admin** can verify and approve
installations. Super-admin is a designation on an admin account, not a separate
role. Editors and viewers cannot use the updater APIs. The admin-only
**Settings > Audit Log** records authentication, account administration,
settings changes, pipeline configuration and execution, deployment records,
and updater activity.

**Installation is disabled by default. Nothing here deploys, enables a worker,
or enables production installation. Linux acceptance testing is pending until
a client-approved disposable Linux instance is available. Do not enable on a
client system until that acceptance run and operational review pass.**

## Release contract

The release is one bounded (64 MiB) JSON package, `vyncicd-release.json`, plus a
separate signed manifest asset. It contains base64 file contents and a manifest
with per-file SHA-256/size, version, full commit, UTC publication date and an
explicit publisher assertion of migration-free data compatibility. Ed25519
signs the exact serialized manifest bytes; file hashes authenticate the payload.
Clients never need Git, tar, a working tree or access to a source checkout.
Source packages require existing compatible Node/npm dependencies on the client.

The GitHub release workflow (`.github/workflows/release.yml`) runs when a
release is published. It checks out the release tag, packages and signs it, and
uploads `vyncicd-release.json` and `vyncicd-release.json.manifest.json` as
release assets. Before publishing:

- set the repository secret `VYNCICD_RELEASE_SIGNING_KEY` to the Ed25519
  publisher private key (PEM);
- include the line `VYNCICD_DATA_COMPATIBLE: true` in the release notes.

If either was missing, fix it and re-run the failed job. It does not publish on
push. Distribute the corresponding public key and its fingerprint to clients
through a separately trusted channel, **not solely alongside a downloaded
release**. Keep the signing private key off client machines.

Generate keys only on the publisher's secure machine, outside the checkout:

```sh
umask 077
openssl genpkey -algorithm ED25519 -out publisher-private.pem
openssl pkey -in publisher-private.pem -pubout -out publisher-public.pem
openssl pkey -pubin -in publisher-public.pem -outform DER | sha256sum
```

Clients verify that public-key fingerprint through the separate trusted channel
before configuring the key. Key rotation requires manual operator maintenance
(see **Key rotation** below).

### Key rotation

Releases up to and including `v1.12.2` were signed with the original key, which is
lost. From `v1.12.29` releases are signed with a new key; its SPKI SHA-256
fingerprint is
`2dc48a800ad67ab22777e8e601c0e855b762cfb60df715a9409aa48cfbd5ce6c`. Confirm it
with the publisher through a separate channel, not from this file alone.

Changing `publicKeyFile` on its own breaks an existing client: the enrolled
baseline in `<stateDir>/state.json` is re-verified with the configured key
before every install, and `enroll-baseline` refuses to replace a baseline. Each
client that trusted the old key must re-enrol once:

1. Make sure no install or manual recovery is pending, and stop the worker.
2. Bring the install to a release that is signed with the new key, normally
   by deploying that release's exact commit manually (for example `v1.12.29`).
   Releases signed only with the old key can no longer be verified.
3. Download that release's `vyncicd-release.json` and check the new public key's
   fingerprint: `openssl pkey -pubin -in publisher-public.pem -outform DER | sha256sum`.
4. Back up `<stateDir>/state.json`, then replace the file at `publicKeyFile`
   with the new `publisher-public.pem` (same owner and mode as before).
5. Remove the `baseline` property from `state.json` (keep the rest), then run
   `node <updater>/worker.mjs enroll-baseline /trusted/vyncicd-release.json`.
   It fails unless the installed files match the signed release exactly.
6. Start the worker again. Restore the `state.json` backup and the old key if
   any step fails.

For an offline/manual publisher:

```sh
export VYNCICD_RELEASE_KEY_FILE=/secure/publisher-private.pem
node ops/updater/release.mjs /publisher/checkout /output/vyncicd-release.json \
  v1.2.3 FULL_40_CHARACTER_COMMIT /secure/compatibility-statement.txt
```

The publisher must review the exact checkout, run application tests/build, and
confirm no data-format changes, migration requirements or dependency changes.
The commit argument is metadata, not proof of checkout cleanliness; the workflow
uses the checked-out GitHub SHA. Never package a checkout containing client code
customizations or embedded credentials.

## Initial operator setup (requires separate approval)

The initial updater installation and future updater-runtime upgrades are
**manual operator maintenance**, not self-updates. Keep a copy of the complete
`ops/updater` runtime outside the app directory. Run it as the app's OS user,
not root, under a separate supervisor/PM2 process. It must survive stopping the
`vyncicd` app. The worker has no third-party Node dependencies; the designation
command below uses the app's installed dependencies.

On a fresh installation, the bootstrap admin is the super-admin and must still
change its initial password. Existing installations are not automatically
promoted. To designate exactly one existing active admin, first stop the app and
the updater worker to prevent concurrent user-store writes or installations.
From the app directory, as the app's OS user, run:

```sh
node ops/updater/designate-super-admin.mjs <admin-email>
```

The command never creates accounts or promotes non-admins, refuses to replace
another designated super-admin, records the designation in the audit log and
invalidates the designated account's existing sessions. It preserves the
legacy first-login password restriction. Sign in again after the app is
restarted. A super-admin cannot be demoted, deactivated or deleted through the
app, and other admins cannot edit that account. Reassignment requires
authorized offline operator maintenance and a backup; manual changes to the
user store are not automatically audited. Multiple designations block
super-admin access until an operator resolves them. If designation reports an uncertain
result, inspect the user store and audit log before retrying.

These authorization changes and the updater runtime are part of initial manual
operator maintenance, not an automatic self-update of existing installations.

The super-admin check is an application/API permission, not an operating-system
security boundary. Native pipeline stages execute shell commands. If a runner
shares the app account or can write the app's user data, updater state or trust
files, an admin who configures pipelines can bypass this designation. Isolate
runner and other untrusted command execution from those files before relying on
the separation or enabling updates.

Create a mode-0700 state directory on the **same filesystem** as the app, and
place the public key and mode-0600 configuration outside the app. Example
configuration (substitute operator-owned paths and the actual local app port):

```json
{
  "root": "/srv/example-app",
  "stateDir": "/srv/example-updater-state",
  "publicKeyFile": "/etc/example-updater/publisher-public.pem",
  "healthUrl": "http://127.0.0.1:3050/api/health",
  "enabled": false
}
```

Set `VYNCICD_UPDATER_CONFIG` to the absolute configuration filename for both
the app and worker. Missing/malformed trust configuration, unreadable state,
missing baselines and GitHub failures are reported as unknown/failed, never
as "up to date." The public health endpoint exposes only product/status/commit.
Only public releases from `vynops/VynCICD` are supported; private repositories,
proxies/custom download hosts and offline **update discovery** are not supported.

An operator must install an exact signed release initially, including its
unchanged runtime/config/dependency files, and enroll that release package:

```sh
node /opt/example-updater/worker.mjs enroll-baseline /trusted/vyncicd-release.json
```

Enrollment verifies publisher signature, every packaged file and the absence
of unknown application files. It never trusts hashes generated from an
arbitrary existing installation. Existing custom/unreleased installations
require an operator-managed reconciliation and initial signed installation;
there is deliberately no "adopt current files" button or force override.
The release must include this updater and its health endpoint. A valid previous
production `.next/BUILD_ID` is required. Start the initial app with
`VYNCICD_RELEASE_COMMIT` equal to the enrolled full commit.

Run the independently supervised worker with:

```sh
node /opt/example-updater/worker.mjs run
```

After isolated Linux acceptance, backup/recovery rehearsal, and explicit client
permission, an operator may change only the external config's `enabled` to
`true`. There is no UI switch. Each install still needs a fresh read-only
verification and the super-admin's typed `INSTALL version commit-prefix` approval.
Verification and queued approval expire after 15 minutes. Approval binds the
exact signed package digest and baseline; the worker rechecks source hashes,
publisher signature, compatibility and the approving super-admin designation,
account and session version.
Worker config is reread before each queued installation.

## Installation, locking and recovery

- Durable state, audit and cached packages live outside the application.
  Directory locks serialize checks/approvals/installations and enforce one
  independent worker. Lock ownership is persisted; locks are **never stolen**
  based on age. Unknown source files, local edits, missing baseline files,
  symlinks, hardlinks and path traversal block the operation.
- Only `src`, `public`, and explicitly enumerated root build/dependency files
  are packaged, plus the updater runtime. Root build/config files, manifests,
  dependency lockfile, independently run `src/agent` scripts and `ops/updater`
  are **frozen**: changes to any require
  manual maintenance. Data, environment files, dotfiles, secrets, uploads,
  migration/schema paths and arbitrary root files cannot enter packages.
- The worker backs up and hash-checks affected files, stops only PM2
  `vyncicd`, revalidates, saves the previous `.next` directory, then journals
  and applies only added/changed/deleted application files. No `npm install`
  or dependency/migration command is run by the updater.
- It runs the existing `npm run build`, verifies source hashes again, restarts
  PM2 with the new release identity, requires a live loopback health response
  matching that identity, verifies PM2 is online for the exact configured app
  root, then runs `pm2 save` and advances the signed baseline.
  There is **planned downtime** during application/build. Source build scripts
  and publisher code are trusted; this is not a sandbox for malicious releases.
- Ordinary build/restart/health failures restore the changed source files and
  old production build and recheck old-release health. Client data are never
  restored from a stale snapshot. A process timeout/signal, ambiguous stop,
  concurrent edit, interrupted worker or failed rollback requires **manual
  recovery**. In these cases do not retry automatically.

On manual recovery: keep the app stopped if its integrity is uncertain; preserve
the state directory, job journal, `files/`, `previous-build/` and failed build.
Confirm the worker and any build descendants are dead by their specific PIDs.
Inspect every journaled path against signed old/new hashes, restore verified
backups and the prior build as appropriate, then verify data integrity and
old-release health. Only an authorized operator may archive/reset a terminal
manual-recovery job or remove a reviewed abandoned lock. Never discard an
active lock. Crash recovery intentionally has no one-click force/resume path.

Backups and cached packages are retained, not automatically deleted. Operators
must provision disk space and archive old artifacts under their retention
policy. Audit records are retained without automatic deletion. Search in the
Audit Log covers actor, action, result and details and displays at most the
latest 500 matches; updater history is read from the latest 1,000 updater
events. Settings and product events are in `data/audit.jsonl`; updater events
are in external updater state. The product log is durable and append-only
through the application, but neither log is tamper-proof against the app OS
account or root. Back up or forward them to a separately administered log
service for stronger retention and integrity guarantees.
Do not enable on multiple app hosts sharing one state directory. Prevent
concurrent manual deployments and untrusted writes while a worker runs.
Only one PM2 app instance named `vyncicd` is supported, not cluster mode.
Behind a reverse proxy, forward the public `Host` and a single public
`X-Forwarded-Proto` value (`http` or `https`). The trusted proxy must validate
the public `Host` and overwrite client-supplied forwarding headers. Ambiguous or
mismatched origins are rejected; never disable the check to work around a
misconfigured proxy.

Compatibility confirmation is a publisher assertion, not a semantic proof:
the updater rejects migration/schema paths but cannot infer all possible data
migrations hidden in arbitrary source code. Review and trusted publication
remain mandatory. The health probe proves HTTP service and release identity,
not external integrations or every user workflow.

## Verification

Local cross-platform tests (real package/signature/hash creation; worker command
and health adapters simulate Linux process execution):

```sh
node --test tests/updater.test.mjs tests/updater-api.test.mjs
```

Real target-platform acceptance, **only on a disposable Linux host**, with
Node 22, npm, PM2 on PATH, network access for npm dependencies, sufficient disk,
and no production credentials:

```sh
VYNCICD_UPDATER_LINUX_ACCEPTANCE=1 node --test tests/updater-linux.test.mjs
```

The acceptance harness uses a private PM2 home, a random loopback port and
temporary app/state/trust directories. It builds this actual Next.js product,
packages signed releases, installs without Git, and tests real build failure,
health failure, source conflicts and rollback. It must pass before enablement;
skipped/pending is not a pass. Also rehearse disk exhaustion, host reboot during
each journal phase, worker termination and manual recovery under client
operations procedures. No test may target an existing client app directory.
