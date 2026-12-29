<div align="center">

# VynCICD

### AI-Powered CI/CD Pipeline Platform

**Self-hosted · Open Source · Native, Jenkins, and Kubernetes Workflows**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-20.9%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=next.js&logoColor=white)](https://nextjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind-4-38B2AC?logo=tailwind-css&logoColor=white)](https://tailwindcss.com)
[![Live Demo](https://img.shields.io/badge/Live_Demo-cicd.vynops.online-10b981)](https://cicd.vynops.online)
[![Part of VynOps](https://img.shields.io/badge/Part_of-VynOps_Suite-6366f1)](https://vynops.com)

*Build. Scan. Deploy. Operate. Your pipelines, your infrastructure.*

[**Live Demo**](https://cicd.vynops.online) · [**Product Page**](https://vynops.com/product/vyncicd) · [**VynOps Suite**](https://vynops.com)

</div>

---

## Overview

Client-approved application updates are available under
**Settings → About**; authentication, account, pipeline, deployment, settings
and updater events are searchable in the admin-only **Settings → Audit Log**.
Each event shows the actor's name and email (resolved from the user ID) and the
client IP address. The IP is taken from `X-Real-IP`, then the rightmost
`X-Forwarded-For` entry, so the reverse proxy must overwrite `X-Real-IP` with
`$remote_addr`; if the app is reachable without that proxy, clients can spoof it.
Installation stays disabled until separate operator/client approval. See
[updater setup, trust, testing and recovery](ops/updater/README.md).

**Settings → About → Version** shows every signed-in user the installed build
and the latest GitHub release of `vynops/VynCICD`, with no updater setup. The
installed commit is stamped from Git (`git describe --tags`) when
`npm run build` runs, so build from a Git checkout with tags fetched. The page
reports up to date, update available (with changed files), newer than the
release, or unknown. Results are cached for 10 minutes; admins can use **Check
GitHub now**. If the server is rate-limited, set `VYNCICD_GITHUB_TOKEN` to a
read-only GitHub token.

VynCICD is a **self-hosted CI/CD control plane** for native pipelines, Jenkinsfile
execution, Kubernetes delivery, security scanning, notifications, AI triage, and
DORA metrics.

VynCICD gives teams one place to connect repositories, define or trigger pipelines, inspect runs, track deployments, manage incidents, and compare engineering performance.

```text
Native pipeline:
  VynCICD -> VynCICD runner -> stages execute

Jenkinsfile pipeline:
  VynCICD -> Jenkins -> Jenkinsfile executes -> VynCICD tracks the result
```

VynCICD is the control plane and dashboard. The selected execution engine owns the actual work.

---

## Screenshots

| Screenshot | Screenshot |
|---|---|
| [![Login and first-time setup](screenshots/Screenshot%202026-09-01%20133059.png)](screenshots/Screenshot%202026-09-01%20133059.png)<br>Login and first-time admin setup. | [![Overview dashboard](screenshots/Screenshot%202026-09-01%20133243.png)](screenshots/Screenshot%202026-09-01%20133243.png)<br>Overview dashboard with run health, DORA metrics, recent deployments, and incident load. |
| [![Pipeline catalog](screenshots/Screenshot%202026-09-01%20133312.png)](screenshots/Screenshot%202026-09-01%20133312.png)<br>Pipeline catalog showing pending, idle, successful, and failed pipeline definitions with trigger controls. | [![Jenkins pipeline creation](screenshots/Screenshot%202026-09-01%20133940.png)](screenshots/Screenshot%202026-09-01%20133940.png)<br>New pipeline flow for Jenkinsfile execution through Jenkins. |
| [![Argo CD pipeline creation](screenshots/Screenshot%202026-09-01%20134002.png)](screenshots/Screenshot%202026-09-01%20134002.png)<br>New pipeline flow for Argo CD GitOps deployment. | [![Pipeline runs](screenshots/Screenshot%202026-09-01%20134159.png)](screenshots/Screenshot%202026-09-01%20134159.png)<br>Run history with success, failed, pending, filter, search, and export states. |
| [![Argo CD run detail](screenshots/Screenshot%202026-09-01%20134242.png)](screenshots/Screenshot%202026-09-01%20134242.png)<br>Expanded Argo CD run detail with manual trigger metadata, sync state, health state, and external Argo CD link. | [![Jenkins run detail](screenshots/Screenshot%202026-09-01%20134313.png)](screenshots/Screenshot%202026-09-01%20134313.png)<br>Expanded Jenkins run detail with build duration and Jenkins build artifact link. |
| [![Repositories](screenshots/Screenshot%202026-09-01%20134334.png)](screenshots/Screenshot%202026-09-01%20134334.png)<br>Repository cards with provider metadata and webhook-active status. | [![Environments](screenshots/Screenshot%202026-09-01%20134402.png)](screenshots/Screenshot%202026-09-01%20134402.png)<br>Deployment environment targets for development, production, and lab clusters. |
| [![Deployments](screenshots/Screenshot%202026-09-01%20134441.png)](screenshots/Screenshot%202026-09-01%20134441.png)<br>Deployment ledger with staging releases, versions, passed health gates, and rollback actions. | [![Security scans](screenshots/Screenshot%202026-09-01%20134621.png)](screenshots/Screenshot%202026-09-01%20134621.png)<br>Security and compliance scan artifacts with CVE counts, secret detection, build-block counters, and passed scan results. |
| [![Analytics and DORA](screenshots/Screenshot%202026-09-01%20134646.png)](screenshots/Screenshot%202026-09-01%20134646.png)<br>DORA analytics with deployment frequency, lead time, MTTR, change failure rate, build activity, and failing-pipeline trends. | [![Incidents](screenshots/Screenshot%202026-09-01%20134715.png)](screenshots/Screenshot%202026-09-01%20134715.png)<br>Incident queue with severity, acknowledgement breach timers, assignment, acknowledgement, and resolution actions. |
| [![On-call](screenshots/Screenshot%202026-09-01%20134754.png)](screenshots/Screenshot%202026-09-01%20134754.png)<br>On-call schedule history and shift management. | [![Routing and escalations](screenshots/Screenshot%202026-09-01%20134814.png)](screenshots/Screenshot%202026-09-01%20134814.png)<br>Routing rules and escalation policies for alert delivery to Slack and on-call responders. |
| [![AI Copilot](screenshots/Screenshot%202026-09-01%20134834.png)](screenshots/Screenshot%202026-09-01%20134834.png)<br>AI Copilot workspace with usage counters, prompt shortcuts, and pipeline triage prompts. | [![Settings and integrations](screenshots/Screenshot%202026-09-01%20134859.png)](screenshots/Screenshot%202026-09-01%20134859.png)<br>Settings for Kubernetes, registry, credentials, notifications, AI, DORA targets, and token usage. |
| [![Team and roles](screenshots/Screenshot%202026-09-01%20134915.png)](screenshots/Screenshot%202026-09-01%20134915.png)<br>Team management with admin/viewer roles and role reference. | [![Native pipeline stages](screenshots/Screenshot%202026-09-01%20154833.png)](screenshots/Screenshot%202026-09-01%20154833.png)<br>Native VynCICD stage editor with lint, test, build, and scan steps. |
| [![Execution mode selector](screenshots/Screenshot%202026-09-01%20154954.png)](screenshots/Screenshot%202026-09-01%20154954.png)<br>Execution-mode selector for native stages, Jenkinsfile via Jenkins, and Argo CD GitOps deployment. |  |

---

## Contents

1. [Overview](#overview)
2. [Screenshots](#screenshots)
3. [Understand The System](#understand-the-system)
4. [Accounts And Permissions](#accounts-and-permissions)
5. [Architecture](#architecture)
6. [Server Reference](#server-reference)
7. [Install Locally](#install-locally)
8. [Configure Environment](#configure-environment)
9. [Run VynCICD](#run-vyncicd)
10. [Connect A Repository](#connect-a-repository)
11. [Native Pipelines](#native-pipelines)
12. [Jenkins CI](#jenkins-ci)
13. [Jenkins Kubernetes CD](#jenkins-kubernetes-cd)
14. [Gitea](#gitea)
15. [Argo CD GitOps Lab Setup](#argo-cd-gitops-lab-setup)
16. [Kubernetes And k3d](#kubernetes-and-k3d)
17. [Container Registry](#container-registry)
18. [Resource Limits](#resource-limits)
19. [Dashboard Workflows](#dashboard-workflows)
20. [Settings Guide](#settings-guide)
21. [Security And Secrets](#security-and-secrets)
22. [Troubleshooting](#troubleshooting)
23. [Checklists](#checklists)
24. [Repository Reference](#repository-reference)
25. [Final Mental Model](#final-mental-model)
26. [Part of the VynOps Suite](#part-of-the-vynops-suite)
27. [License](#license)

---

## Understand The System

### What VynCICD does

- Connects Gitea, GitHub, GitLab, and Bitbucket repositories.
- Runs native stages: `run`, `test`, `build`, `scan`, `deploy`, and `notify`.
- Builds images and pushes them to a Docker registry for Kubernetes to pull.
- Triggers and tracks Jenkinsfile jobs.
- Triggers Argo CD application syncs and tracks sync and health status.
- Tracks Kubernetes deployments and rollbacks.
- Runs Trivy image scans, secret scans, and SBOM generation.
- Sends Slack, Microsoft Teams, custom webhook, and email notifications.
- Provides AI Copilot with configurable providers.
- Manages incidents, on-call, routing, escalation, and SLAs.
- Calculates deployment frequency, lead time, MTTR, and change failure rate.
- Provides `admin`, `editor`, and `viewer` team roles, with one designated
  super-admin for application update verification and approval.

### Native, Jenkinsfile, and Argo CD modes

Choose **Native VynCICD stages** when VynCICD should execute the complete run.

Choose **Jenkinsfile via Jenkins** when Jenkins should execute the complete run. VynCICD triggers the Jenkins job and displays its result; it does not interpret Jenkins Groovy.

Choose **Argo CD GitOps deployment** when the desired Kubernetes state lives in
a Git repository. VynCICD asks Argo CD to sync an application and polls until
it is `Synced` and `Healthy`; Argo CD applies the manifests.

| Concern | Native mode | Jenkinsfile mode | Argo CD mode |
|---|---|---|---|
| Pipeline definition | VynCICD UI stages | Jenkinsfile or Jenkins job | Argo CD Application + GitOps repo |
| Execution engine | VynCICD runner | Jenkins | Argo CD controller |
| Build/test/scan commands | VynCICD runner | Jenkins agent | Not performed (deploy only) |
| Kubernetes deployment | VynCICD runner | Jenkins agent and `kubectl` | Argo CD sync from Git |
| Run visibility | VynCICD | VynCICD plus Jenkins link | VynCICD plus Argo sync/health |
| Retry/timeout owner | VynCICD | Jenkins | Argo CD |
| Credentials used during work | VynCICD runner | Jenkins Credentials | Argo CD repository/cluster secrets |
| Started by | Play or Git push webhook | Play or Git push webhook | Play or Git push webhook |

Do not configure more than one engine to execute the same pipeline. Pick one
owner per pipeline.

---

## Accounts And Permissions

### First application login

A fresh installation creates `admin@vyncicd.local` with initial password `changeme`
on the first sign-in attempt. `VYNCICD_ADMIN_EMAIL` and `VYNCICD_ADMIN_PASSWORD`
can override these initial credentials. The initial administrator must choose a
different password of 8 to 128 characters before using the dashboard or protected
APIs. Keep a new installation local or access-restricted until this is complete.

Existing accounts keep their passwords. Legacy default administrators still using
`changeme` must also change it. Existing sessions require signing in again after
this update; completing the password change invalidates earlier sessions.
Runner requests must supply a nonempty configured `RUNNER_SECRET` (or
`VYNCICD_SECRET`); an arbitrary runner header cannot bypass the password-change gate.

On a fresh installation the bootstrap admin is also the designated super-admin.
Existing installations require an operator to designate an active admin; see
the [updater setup](ops/updater/README.md#initial-operator-setup-requires-separate-approval).
Only that account can verify and approve application updates.

Run the isolated first-login regression checks with `node --test tests/first-login.test.mjs`.
They use synthetic temporary storage and do not access application data or integrations.

Keep host, application, Jenkins, and Kubernetes identities separate.

### `<SSH_USER>`

Deployment operator account. It may use `sudo` for controlled host administration:

- Copy changed files to the server.
- Install files into `<APP_DIRECTORY>`.
- Run the VynCICD build as `vyncicd`.
- Restart and save PM2 as `vyncicd`.
- Inspect Docker and Kubernetes when required.

### `vyncicd`

Owns and runs VynCICD:

```text
<APP_DIRECTORY>
```

Run application commands as:

```bash
sudo -u vyncicd -H bash
cd <APP_DIRECTORY>
```

### `labcicd`

Owns the Jenkins test environment and the lab Gitea data:

```text
<JENKINS_DIRECTORY>
<LABCICD_HOME>/gitea/data
```

Jenkins itself runs inside its container as the image-native `jenkins` user. The host Compose project and Jenkins data remain under `labcicd`.

### `root` or `sudo`

Use root-level access only for host and cluster administration:

- Docker networks and containers.
- k3d cluster operations.
- Kubernetes namespaces, RBAC, quotas, and rollout repair.
- Reading protected service-account token files when necessary.

Never give Jenkins `cluster-admin` for the test setup.

---

## Architecture

```text
Developer --git push--> Gitea (3300) --push webhook--> VynCICD (3050)
                                                          |
        +-------------------------------------------------+------------------------------+
        |                                                 |                              |
  Native mode                                     Jenkinsfile mode               Argo CD mode
  VynCICD runner                                  Jenkins (8080)                 Argo CD (127.0.0.1:8081)
        | docker build/push                               | build/push, kubectl          | reads desired state
        v                                                 v                              v
  Registry (5050) <---------------- images --------------+                     Gitea GitOps repo
        | pull (cicd-registry:5000)                       |                              | sync
        v                                                 v                              v
  +----------------------------- k3d-cicd Kubernetes cluster ------------------------------+
```

VynCICD is the control plane: it starts work, records runs, and shows status.
Gitea holds source and GitOps state, the runner or Jenkins builds and deploys,
the registry stores images, Argo CD reconciles Git to Kubernetes, and k3d runs
the workloads.

### Integration map

| Component | Role | VynCICD reaches it at | Configure in VynCICD | Verify |
|---|---|---|---|---|
| Gitea | Source repositories, push webhooks, GitOps repository | `http://127.0.0.1:3300` | **Repositories -> Add Repository** (Gitea) | Repository **Test**; webhook **Test Delivery** in Gitea |
| VynCICD runner | Executes native stages | Local process | `.env` (`REGISTRY_URL`, `K8S_REGISTRY_URL`) | Native run logs in **Runs** |
| Docker Registry | Stores built images | `http://localhost:5050` (host), `cicd-registry:5000` (pods) | **Settings -> Kubernetes -> Container Registry** | Registry **Test connection** |
| Jenkins | Executes Jenkinsfile pipelines | `http://127.0.0.1:8080` | **Settings -> Pipeline -> Jenkins** | Jenkins **Test connection** |
| Argo CD | Syncs GitOps applications | `https://127.0.0.1:8081` | **Settings -> Pipeline -> Argo CD** | Argo CD **Test connection** |
| Kubernetes (k3d-cicd) | Runs deployed workloads | API `https://127.0.0.1:41815` | **Settings -> Kubernetes** | Kubernetes **Test connection** |

VynCICD runs on the same host, so it uses loopback addresses. Public ports and
SSH tunnels are only for people using a browser.

### End-to-end flows

**Native: push to deploy**

1. Connect the Gitea repository and add its webhook ([Gitea repository and webhook](#gitea-repository-and-webhook)).
2. Create a native pipeline on that repository and branch with `push` enabled.
3. Add stages, for example `build` (`docker build -t ${IMAGE} . && docker push ${IMAGE}`),
   `scan` (`${IMAGE}`), and `deploy` (manifest using `${K8S_IMAGE}`).
4. Push to Gitea. Gitea calls `/api/webhooks/gitea`; VynCICD creates a run.
5. The runner builds, pushes to `localhost:5050`, and applies the manifest;
   k3d pulls `cicd-registry:5000/...`.
6. Watch **Runs**, **Deployments**, and **Security**.

**Jenkinsfile: Jenkins builds and deploys**

1. Configure Jenkins ([Configure Jenkins in VynCICD](#configure-jenkins-in-vyncicd)).
2. Create the Jenkins job and its Kubernetes credential ([Jenkins Kubernetes CD](#jenkins-kubernetes-cd)).
3. Create a **Jenkinsfile via Jenkins** pipeline with the exact job name.
4. Click **Play**. VynCICD queues the Jenkins build and polls it until it finishes.

**Argo CD: GitOps deploy**

1. Commit manifests to the Gitea GitOps repository (`labadmin/argocd-gitops`).
2. Configure Argo CD in VynCICD ([VynCICD Argo CD settings](#vyncicd-argo-cd-settings)).
3. Create an **Argo CD GitOps deployment** pipeline with the application and project.
4. Click **Play**. VynCICD triggers a sync and polls until `Synced` and `Healthy`.

Git push webhooks start all three modes: native runs are queued for the runner,
Jenkinsfile pipelines queue their Jenkins job, and Argo CD pipelines request a
sync. Argo CD pipelines without an application are skipped and audited.

### Important ports

| Service | Port | Host binding | Purpose |
|---|---:|---|---|
| VynCICD | `3050` | via Nginx `80`/`443` | Dashboard and API |
| Jenkins | `8080` | `0.0.0.0` | Jenkins web/API |
| Docker Registry | `5050` | `127.0.0.1` only | Registry API on host (pods use `cicd-registry:5000`) |
| Registry UI | `5051` | `127.0.0.1` only | Read-only image browser (`registry-ui`); open via SSH tunnel |
| k3d-cicd API | `41815` host / `6443` cluster | `0.0.0.0` | Kubernetes API |
| Gitea web | `3300` | `0.0.0.0` | Repository web/API |
| Gitea SSH | `10022` | `0.0.0.0` | Git over SSH |
| Argo CD | `8081` host / `30443` NodePort | `127.0.0.1` only | Argo CD UI and API |

Docker-published ports bypass the host `iptables` `INPUT` chain, so the host
firewall does not decide whether they are public. Internet reachability is set
by the cloud network rules (for example, an OCI Security List or NSG). Verify
from outside the server before assuming a port is reachable:

```powershell
curl.exe -s -o NUL -m 8 -w "%{http_code}" http://<SERVER_HOST>:8080/login
```

For a port that is not publicly reachable, use an SSH tunnel or an HTTPS
virtual host in Nginx. Do not open cloud rules for Argo CD.

### Application components

| Path | Purpose |
|---|---|
| `src/app/**` | Next.js pages and API routes |
| `src/lib/settings-store.ts` | Typed settings and JSON persistence |
| `src/lib/data-store.ts` | Repositories, pipelines, runs, deployments, scans |
| `src/lib/jenkins.ts` | Jenkins REST client, CSRF, queue/build polling |
| `src/agent/runner.mjs` | Native pipeline runner |
| `data/*.json` | Runtime state; treat as production data |
| `ops/jenkins-cd/` | Jenkins Kubernetes CD setup |

---

## Server Reference

Use your own installation values in place of these placeholders:

| Setting | Placeholder or example |
|---|---|
| SSH host | `<SSH_USER>@<SERVER_HOST>` |
| Application user | `<APP_USER>` |
| Application directory | `<APP_DIRECTORY>` |
| PM2 process name | `<PM2_PROCESS_NAME>` |
| Jenkins user | `<JENKINS_USER>` |
| Jenkins directory | `<JENKINS_DIRECTORY>` |
| Jenkins URL | `https://<JENKINS_HOST>` |
| VynCICD URL | `https://<VYNCICD_HOST>` |
| Local registry example | `http://localhost:5050` |
| Kubernetes context | `<KUBECONFIG_CONTEXT>` |

Connect from Windows PowerShell:

```powershell
ssh -i "<SSH_KEY_PATH>" <SSH_USER>@<SERVER_HOST>
```

Replace placeholders before running commands. Keep actual host addresses,
operator identities, private-key paths, passwords, and tokens out of this README.

---

## Install Locally

Prerequisites:

- Node.js 18 or newer.
- npm and Git.
- A repository provider or local Gitea.
- Optional Docker, kubectl, and Kubernetes for pipeline execution.

```bash
git clone <repository-url> vyncicd
cd vyncicd
npm install
```

Create `.env.local` from your environment template:

```bash
cp .env.local.example .env.local
```

On Windows PowerShell:

```powershell
Copy-Item .env.local.example .env.local
```

Start development:

```bash
npm run dev
```

Open:

```text
http://localhost:3050
```

Build and run production locally:

```bash
npm run build
npm run start
```

### Architecture check

The reference server is ARM64. Always check before using container images:

```bash
uname -m
docker info --format '{{.Architecture}}'
```

An AMD64-only image on an ARM64 node causes:

```text
exec format error
```

Build `linux/arm64` on an ARM64 host or publish a multi-architecture image.

---

## Configure Environment

Use strong values. These are placeholders only:

```env
VYNCICD_SECRET=<long-random-signing-secret>
VYNCICD_ADMIN_EMAIL=admin@example.com
VYNCICD_ADMIN_PASSWORD=<unique-admin-password>

GITEA_URL=http://gitea:3000
GITEA_TOKEN=<gitea-api-token>
GITEA_WEBHOOK_SECRET=<webhook-secret>

K8S_API_URL=https://127.0.0.1:<live-port>
K8S_KUBECONFIG=/home/vyncicd/.kube/vyncicd-deployer.yaml

REGISTRY_URL=http://localhost:5050
K8S_REGISTRY_URL=cicd-registry:5000

SLACK_WEBHOOK_URL=<slack-webhook>
TEAMS_WEBHOOK_URL=<teams-webhook>
CUSTOM_WEBHOOK_URL=<custom-webhook>
SMTP_HOST=<smtp-host>
SMTP_PORT=587
SMTP_USER=<smtp-user>
SMTP_PASSWORD=<smtp-password>
SMTP_FROM=<from-address>

GROQ_API_KEY=<groq-key>
RUNNER_SECRET=<runner-secret>
```

Generate a signing secret:

```bash
openssl rand -base64 32
```

Never commit `.env.local`, `data/settings.json`, tokens, API keys, Jenkins passwords, or Kubernetes ServiceAccount tokens.

---

## Run VynCICD

### Development

```bash
npm run dev
```

### Production with PM2

Run as `vyncicd`:

```bash
cd <APP_DIRECTORY>
npm install
npm run build
pm2 start npm --name vyncicd -- start
pm2 save
pm2 list
```

If it already exists:

```bash
pm2 restart vyncicd
pm2 save
```

Inspect logs and health:

```bash
pm2 logs vyncicd --lines 100
curl -I http://127.0.0.1:3050
```

### Native runner

Native pipelines require the separate runner:

```bash
cd <APP_DIRECTORY>
node src/agent/runner.mjs
```

Under PM2:

```bash
pm2 start src/agent/runner.mjs --name vyncicd-runner
pm2 save
pm2 logs vyncicd-runner --lines 100
```

The runner is not required for Jenkinsfile pipelines. Jenkins executes those runs.

The runner clones Gitea repositories using the URL and token saved in
**Repositories > Gitea**, fetched from `/api/runner/settings` with its
`RUNNER_SECRET`. `GITEA_URL` / `GITEA_TOKEN` in the runner's environment are
used only when those settings are empty. The token is masked in clone error logs.

Stages with `executor: kubernetes` run as pods (see
[ops/k8s-runner/README.md](ops/k8s-runner/README.md)). Artifacts, cache and
JUnit reports work there too: inputs are copied into the pod before the command
starts and declared outputs are copied out before the pod is deleted (this
needs `pods/exec` in the build namespace Role). Untrusted fork runs never write
the cache.

**Cancel** on a run page (editors; `POST /api/runs/<id>/cancel`) marks an active
native run cancelled. The runner stops before the next stage and deletes a
running build pod within a few seconds; a host stage finishes its current
command first.

### High availability

Set `VYNCICD_HA=1` together with `VYNCICD_DATABASE_URL` to run two or more
instances active/passive. The instance holding a PostgreSQL advisory lock is
the leader: it hydrates from the database, serves traffic and runs the
background workers. Standbys answer every request, including `/api/health`,
with `503 {"role":"standby"}`, so a load balancer health check sends traffic
to the leader only. If the leader loses its lock connection it stops writing
and exits, and a standby takes over. HA is off by default.

PM2, nginx and HAProxy setups are in [ops/ha/README.md](ops/ha/README.md). For
Helm, see [deploy/helm/README.md](deploy/helm/README.md) (`ha.enabled`,
`app.replicas`). [ops/loadtest/README.md](ops/loadtest/README.md) describes a
dependency-free load test that reports p50/p95/p99 latency and errors.

---

## Connect A Repository

1. Open **Repositories**.
2. Click **Add repository**.
3. Select Gitea, GitHub, GitLab, or Bitbucket.
4. Enter URL and credentials.
5. Click **Test connection**.
6. Save.
7. Configure the provider webhook using the URL shown by VynCICD.
8. Push a small commit or manually trigger a pipeline.

For webhook failures:

```bash
pm2 logs vyncicd --lines 200 | grep -i webhook
```

External providers need a publicly reachable webhook URL. A localhost URL is only suitable for server-side tests.

### Gitea repository and webhook

Create a Gitea access token (**Gitea -> Settings -> Applications -> Generate
New Token**) with repository read access. In VynCICD, **Repositories -> Add
Repository -> Gitea**, enter the provider credentials and click **Test**:

```text
URL:            http://127.0.0.1:3300
Token:          <gitea-access-token>
Webhook Secret: <webhook-secret>
Owner / Name:   <owner> / <repo>
```

After adding, edit the repository to set **Clone URL**
(`http://127.0.0.1:3300/<owner>/<repo>.git`) and the default branch. The
dialog shows a webhook URL built from the browser origin; for Gitea on this
host, use the address below instead.

In Gitea, open the repository **Settings -> Webhooks -> Add Webhook -> Gitea**:

```text
Target URL:    http://172.17.0.1:3050/api/webhooks/gitea
HTTP method:   POST
Content type:  application/json
Secret:        <webhook-secret>
Trigger on:    Push events
Branch filter: * (VynCICD also filters by pipeline branch)
```

Gitea runs in Docker, so `127.0.0.1` inside Gitea is the Gitea container, not
the host. `172.17.0.1` is the host's `docker0` gateway; confirm it with
`ip -4 addr show docker0`. A public VynCICD URL also works.

Gitea blocks webhooks to private and loopback addresses by default. Allow the
VynCICD target in `app.ini`, then restart Gitea:

```ini
[webhook]
ALLOWED_HOST_LIST = private
```

How webhook verification and matching work:

- The signature is checked against the Gitea **Webhook Secret** saved in
  VynCICD (repository form or Settings). If none is saved, `GITEA_WEBHOOK_SECRET`
  from the environment is used. If both are empty, every request is accepted;
  always set a secret in production. Changes apply without a restart.
- Only `push` events start runs; other events return `skipped`.
- A pipeline runs when it is enabled, has `push` in its triggers, belongs to the
  repository (`owner/repo`), and its branch is the pushed branch, `*`, or `**`.
- Push webhooks start native, Jenkinsfile, and Argo CD pipelines. The runner
  only claims native runs; Jenkins and Argo CD runs are tracked from their
  engines.
- A response of `no matching pipelines` means the repository or branch did not
  match any enabled pipeline.

Use **Test Delivery** on the Gitea webhook page and check the response there
and in `pm2 logs vyncicd`.

---

## Native Pipelines

### Create a native pipeline

1. Open **Pipelines -> New Pipeline**.
2. Enter name, repository, and branch.
3. Select **Native VynCICD stages**.
4. Add at least one stage.
5. Save.
6. Click the play button.
7. Open **Runs** to watch status and logs.

Native pipelines require at least one stage.

### Stage types

| Type | Purpose | Typical fields |
|---|---|---|
| `run` | Shell command | `run` |
| `test` | Test command | `run` |
| `build` | Build and push | `run` |
| `scan` | Trivy image scan | `image` |
| `deploy` | Apply Kubernetes manifest | `environment`, `manifest` |
| `notify` | Notification step | channel configuration |

### Deploy targets: clusters and environments

Deploy stages never choose a cluster or namespace directly:

1. **Register the cluster** under **Environments -> Clusters** with a kubeconfig
   path on the VynCICD server (and optional context). VynCICD runs a check and
   only saves clusters that are reachable, can create Deployments in their
   default namespace, and are **not** cluster-admin.
2. **Create an environment** and pick one of those registered clusters. Names
   are unique; environments cannot point to unregistered or failing clusters.
3. **Pick the environment** in each deploy stage (dropdown). Pipelines cannot
   be saved or manually run when a deploy stage's environment is missing, its
   cluster is unregistered, or the cluster failed its check. Protected
   environments can only be run manually by admins.
4. At run time the runner asks VynCICD for the target again
   (`/api/runner/deploy-target`) and runs
   `kubectl --kubeconfig <cluster kubeconfig> apply -f <manifest>`. No `-n` is
   forced: the **manifest's `metadata.namespace` decides the namespace**
   (falling back to the kubeconfig context's namespace). Kubernetes RBAC on the
   cluster's service account limits which namespaces are allowed.

Clusters in use by an environment, and environments in use by a pipeline,
cannot be deleted (or renamed). Argo CD and Jenkins pipelines are unaffected:
their target comes from the Argo CD Application or the Jenkinsfile.

### Deploy strategies: rolling, blue-green and canary

Deploy stages take a `strategy` (also selectable in the pipeline form):

| Strategy | Behaviour | Tools |
|---|---|---|
| `rolling` (default) | `kubectl apply` / `helm upgrade` / `kubectl apply -k` as before. With an `analysis` block the rollout is analysed and automatically rolled back on failure (previous live spec re-applied for kubectl/kustomize, `helm rollback --wait` for Helm). | kubectl, helm, kustomize |
| `blue-green` | The manifest's Deployment `app` runs as `app-blue` / `app-green` (label `vyncicd.io/color`). The idle color is deployed next to the live one, reachable through `<service>-preview`, and analysed. Only then is the Service selector switched to it. The previous color keeps running for `blueGreen.scaleDownDelay` (default 60s) while the new color is watched: a failure switches the selector back, otherwise the previous color is scaled to 0. Failed pre-switch analysis never touches traffic; the new color is scaled to 0. | kubectl only |
| `canary` | An `app-canary` Deployment runs next to the untouched stable Deployment behind the same Service selector. Each step scales the canary so it gets `weight`% of the pods, waits `pause` while re-checking pod health, then runs the analysis. After the last step the stable Deployment receives the new spec and the canary is removed. Any failure removes the canary and leaves stable untouched. | kubectl only |

Blue-green and canary for Helm and Kustomize are rejected by validation: the
chart or overlay owns the object names and selectors, so VynCICD cannot
safely run a second copy next to it. Use `rolling` with `analysis` there.

```yaml
stages:
  - name: deploy-prod
    type: deploy
    environment: prod
    timeoutMinutes: 30          # must cover all pauses and the scale-down delay
    manifest: |
      apiVersion: apps/v1
      kind: Deployment
      metadata: { name: web, namespace: web }
      spec:
        replicas: 4
        selector: { matchLabels: { app: web } }
        template:
          metadata: { labels: { app: web } }
          spec: { containers: [{ name: web, image: "${K8S_IMAGE}" }] }
      ---
      apiVersion: v1
      kind: Service
      metadata: { name: web, namespace: web }
      spec: { selector: { app: web }, ports: [{ port: 80, targetPort: 8080 }] }
    strategy: canary            # or blue-green / rolling
    canary:
      steps:
        - { weight: 20, pause: 60s }
        - { weight: 50, pause: 2m }
      # ingress: web            # optional NGINX ingress: exact weights via canary-weight
      # service: web            # required with ingress
    # blueGreen: { scaleDownDelay: 5m, service: web, deployment: web }
    analysis:
      maxRestarts: 0            # default 1; CrashLoopBackOff/ImagePullBackOff always fail
      readinessTimeout: 5m
      http:
        url: "http://web-preview.web.svc/healthz"   # blue-green: the preview Service
        expectedStatus: 200
        probes: 10
        interval: 2s
        minSuccessRate: 95
      prometheus:
        url: "http://prometheus.monitoring:9090"
        query: 'sum(rate(http_requests_total{namespace="web",code=~"5.."}[2m])) / sum(rate(http_requests_total{namespace="web"}[2m]))'
        comparison: "<"         # < <= > >= ==
        threshold: 0.05
        allowNoData: false
```

Notes:

- **Canary precision depends on the replica count.** Without an ingress the
  split is the pod ratio `canary / (stable + canary)`: with 4 stable replicas
  a 20% step adds 1 canary pod (20%), with 1 stable replica every step is 50%.
  The achieved share is shown per step. With `canary.ingress`, a
  `<ingress>-canary` Ingress with `nginx.ingress.kubernetes.io/canary-weight`
  routes the exact percentage to a `<service>-canary` Service.
- **Analysis** always checks rollout/pod readiness and container restarts;
  the HTTP and Prometheus checks are optional. URLs and queries may use
  `${VAR}` pipeline variables, `{{env}}`, and `${VYNCICD_ANALYSIS_PHASE}`,
  `${VYNCICD_ANALYSIS_TARGET}` (Deployment analysed), `${VYNCICD_ANALYSIS_NAMESPACE}`.
  Every result is logged as `[analysis] <phase> · <check>: PASS|FAIL` and kept
  on the deployment record.
- The manifest must contain one Deployment with `spec.selector.matchLabels`
  (or name it with `blueGreen.deployment` / `canary.deployment`). Blue-green
  also needs a Service selecting its pods. Other objects (ConfigMaps, ...) are
  applied before the new version starts, so they are not versioned per color.
- Switching an existing plain Deployment to blue-green: the old `app`
  Deployment is treated as the previous version (scaled to 0 on success).
  During that first rollout the old Service selector already matches the new
  pods, so traffic is shared until the switch.
- The **Deployments** page shows the strategy, canary step progress and every
  analysis result. Deploys that reached the cluster and were automatically
  rolled back are recorded as `rolled_back` (or `failed` when nothing could be
  restored) and count as change failures in the DORA metrics.
- Manual promote/abort pauses are not supported: approvals gate the start of
  a stage only. Use a `pause` long enough to observe the canary and a separate
  approval-gated stage for human decisions.

### Triggers, ownership and notifications

The pipeline editor's **Triggers** section controls which webhook
events start a run. Every list field takes globs (`*`, `**`, `?`, `{a,b}`, a
leading `!` negates; the last matching pattern wins):

| Field | Applies to | Behaviour |
| --- | --- | --- |
| Branch (legacy) | push | Exact name or glob; empty, `*` or `**` = every branch |
| Branches / ignored branches | push | When set, `branches` replaces the legacy field; ignores always win |
| Paths / ignored paths | push, pull request | Matched against changed files. Bitbucket and truncated payloads (GitHub/Gitea ≥ 20 commits, large GitLab pushes) have no full file list, so they always match |
| Tags | tag | Requires the **Tag** trigger; empty = every tag |
| PR target branches | pull request | Requires the **Pull request** trigger; matches the PR's target branch |

Pull request builds start on GitHub/Gitea `pull_request` (opened, synchronize,
reopened), GitLab `Merge Request Hook` (open, reopen, and update with new
commits) and Bitbucket `pullrequest:created`/`updated`. The run uses the source
branch and head SHA, so the commit status appears on the PR. Pull requests from
forks are **untrusted**: they get no vault variables, deploy stages are skipped,
and Jenkins/Argo CD pipelines are not started. Bitbucket fork PRs are ignored.
Their run/test/build stages execute in an isolated Kubernetes build pod when the
runner has `RUNNER_K8S_ENABLED=true`; otherwise they fail, because on the host
they could read the runner's own credentials. `RUNNER_ALLOW_UNTRUSTED_HOST=true`
overrides this (unsafe). Fork runs may read the build cache but never write it.
Branch deletions never trigger. Tag pushes trigger only pipelines that include
the **Tag** trigger.

**Owner teams** (set by admins) restrict editing and manual runs to admins and
members of those teams with the editor role. Environments may set **deploy
teams** (only they may manually start runs that deploy there) and **approver
teams** (they are added to the environment's approvers). Webhook and scheduled
runs stay governed by approval gates. Manage teams under **Team → Teams**. A team
can sync membership from an IdP group on SSO login.

Per-pipeline **notifications** send to Slack, Microsoft Teams and/or email
(defaults: failure, fixed, approval required). A run is "fixed" when it succeeds
and the previous finished run on the same branch failed. Approval requests also
email the gate's approvers. Messages contain only run metadata and a link built
from the public URL. When a pipeline has its own notification settings, the
global build success/failure alerts are not sent for it.

### Template variables

| Variable | Meaning |
|---|---|
| `${IMAGE}` | Host registry image reference |
| `${K8S_IMAGE}` | Image reference visible from Kubernetes |
| `${COMMIT}` | Commit identifier |
| `${DEPLOY_ENV}` | Deployment environment |
| `${DEPLOY_CLUSTER}` | Selected cluster |

Example deploy manifest:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-service
  namespace: staging
spec:
  replicas: 1
  selector:
    matchLabels:
      app: my-service
  template:
    metadata:
      labels:
        app: my-service
    spec:
      containers:
        - name: my-service
          image: ${K8S_IMAGE}
```

### Supply-chain security

Build stages can generate an SBOM, sign the built images and attach SLSA v1
provenance. Everything happens by image **digest** after the build command
succeeds:

```yaml
stages:
  - name: build
    type: build
    run: |
      docker build -t ${IMAGE} .
      docker push ${IMAGE}
    sbom: true          # or "spdx" (default) / "cyclonedx"
    sign: true          # cosign sign with the vault key COSIGN_KEY
    provenance: true    # cosign attest --type slsaprovenance1
    images:             # optional, defaults to ${IMAGE}
      - ${IMAGE}
```

The same options are available in the pipeline form (build stages only; not on
the `kubernetes` executor).

- **Which images.** The runner reads one reference per line from
  `$VYNCICD_IMAGE_REFS_FILE` if the build command writes it (for example
  `echo "$IMAGE@$(crane digest $IMAGE)" >> "$VYNCICD_IMAGE_REFS_FILE"`). If the
  file is empty, it uses the stage `images:` list, else `${IMAGE}`. Tags are
  resolved to `repo@sha256:…` with `docker image inspect` (RepoDigests, set by
  `docker push`) or `crane digest`. If no digest can be resolved, the stage fails.
- **SBOM.** `syft <image@digest> -o spdx-json|cyclonedx-json=…`. The file is
  stored as a run artifact (`sbom-<digest>.spdx.json`).
- **Signing.** Store the cosign private key in the vault as `COSIGN_KEY`
  (PEM), plus `COSIGN_PASSWORD` if the key is encrypted, for the pipeline or
  environment. These two variables are released only to build stages with
  `sign`/`provenance`. They are stripped from the build command's environment
  and from Kubernetes pods, passed only to `cosign` via `env://COSIGN_KEY`, and
  never logged.
- **Provenance.** VynCICD generates the SLSA v1 predicate on the server. It
  contains:
  - the builder id (public URL) and the run invocation URL;
  - the pipeline, stage, repository, branch, commit and trigger;
  - the clone URL without credentials as material, and the timestamps.

  The runner attaches it with `cosign attest --type slsaprovenance1`, and a copy
  is kept as a run artifact.
- **Fork pull requests** never receive the key and never sign or attest; only
  the SBOM is produced.
- **Records.** Each digest gets a supply-chain record: repo, commit and run,
  SBOM artifact, signed flag and key id, provenance, and the vulnerability
  summary of the run's scans. Records are shown on the run detail page
  ("Supply chain") and the Security page. API:
  `GET /api/supply-chain[?runId=]` (viewer).

If `syft` or `cosign` is missing on the runner, the stage fails with an
installation hint. Nothing is skipped silently.

**Verify before deploy.** In **Environments → Verify before deploy**, enable
*Require signed images* and/or *Require provenance*. Then provide the cosign
public key, either in the environment or as the vault variable
`COSIGN_PUBLIC_KEY`. Before a deploy stage applies anything, the runner runs
`cosign verify` and/or `cosign verify-attestation --type slsaprovenance1` for
every image digest the stage deploys:

- digests built and recorded in the run;
- the promoted digests;
- `@sha256:` references in a kubectl manifest.

Verification fails closed when the key or digests are missing or a check
fails. Verified digests are pinned into kubectl manifests, so `${K8S_IMAGE}`
deploys exactly what was verified.

Runner prerequisites:

- `syft` (SBOM) and `cosign` v2 (sign/attest/verify) on the PATH; `crane` is
  optional for digest resolution.
- `RUNNER_COSIGN_TLOG=true` uploads to and verifies against the Rekor
  transparency log (off by default for private registries).
- `RUNNER_COSIGN_ALLOW_INSECURE_REGISTRY=true` is for HTTP lab registries.

### Deploy policies

**Deploy → Policies** (admin) defines per-environment rules. The server
evaluates them when a deploy stage asks to start, after its approval gate. A
runner, repository YAML or webhook cannot skip them. A denied deploy fails the
stage: the runner receives `409 {code: "policy_denied", reasons}` and the
reasons appear in the stage log. Every decision is audited as `policy.decision`.

| Rule | Meaning |
|---|---|
| `requireSignedImages` / `requireProvenance` / `requireSbom` | Every deployed digest has a record with that fact |
| `maxSeverity` | Highest scan severity allowed for the run/commit (`none`…`critical`); no scan = deny |
| `allowedRegistries` | Registry hosts, repo prefixes or globs (`ghcr.io/acme/*`) |
| `allowedBranches` | Source branch globs (`main`, `release/*`, `!release/old`) |
| `deployWindows` | e.g. `mon-fri 09:00-17:00`, in the Settings timezone; windows may wrap midnight |

```bash
curl -X PUT "$VYNCICD/api/policies" -H 'Content-Type: application/json' -b "$COOKIE" -d '{
  "environments": { "production": {
    "requireSignedImages": true, "requireProvenance": true, "maxSeverity": "medium",
    "allowedRegistries": ["registry.example.com"], "allowedBranches": ["main"],
    "deployWindows": [{ "days": ["mon","tue","wed","thu"], "start": "09:00", "end": "17:00" }] } },
  "opa": { "url": "http://opa:8181", "packagePath": "vyncicd/deploy", "timeoutMs": 3000 }
}'
```

**OPA (optional).** When an OPA URL is set, VynCICD POSTs `{"input": …}` to
`<url>/v1/data/<package>`. The input contains run, stage, environment,
pipeline, images (with supply-chain facts), scans, trigger, user, approval,
time and timezone. The deploy is allowed only if the result is `true`, or
`allow == true` with an empty `deny`. Errors, timeouts and undefined results
deny (fail closed). Set `VYNCICD_OPA_TOKEN` to send a bearer token.

```rego
package vyncicd.deploy

import rego.v1

default allow := false

allow if count(deny) == 0

deny contains msg if {
  input.environment.name == "production"
  some img in input.images
  not img.signed
  msg := sprintf("%s is not signed", [img.image])
}

deny contains "production deploys need a push or promotion trigger" if {
  input.environment.name == "production"
  not input.trigger in {"push", "promotion"}
}
```

Limitations:

- Policies apply to native deploy stages and are keyed by environment name.
- A required approvals *count* is not supported; use the environment's
  approval gate.
- Only digest references are verified cryptographically. Helm/Kustomize-rendered
  and tag-only third-party images are checked by the registry and branch rules,
  but are neither verified nor pinned.

### Reusable pipeline templates

Admins and editors publish shared stage sets and whole pipelines on the
**Templates** page (or `POST /api/templates`). Each template has a name, a kind
(`stages` or `pipeline`), declared inputs (`name`, `type` string/number/boolean,
`required`, `default`) and immutable semver versions. A published version can
only be deprecated, never edited: publish a higher version instead. Ranges and
`latest` skip deprecated versions; an exact pin still resolves (with a warning).

Templates are owned: a new template belongs to the creating editor's teams (or
the `ownerTeams` ids sent when publishing). Only admins and members of the
owner teams can publish further versions or deprecate it. A template with no
owner team is managed only by its creator and admins, because a new version
runs inside every pipeline that uses it, with that pipeline's secrets.

Use a `stages` template as one entry of `stages:` in `.vyncicd.yml` (or as a
"uses" stage in a UI pipeline). Its stages are named `<name>-<stage>` (default
name: the template name) and `needs:` on the entry means "after all of its
stages":

```yaml
stages:
  - name: lint
    run: npm run lint
  - name: ci
    uses: node-build@^1.2      # 1.2.3, ^1.2, ~1.2.3 or latest
    with: { node: 20 }
    needs: [lint]
  - name: package
    run: npm pack
    needs: [ci]                # after ci-install and ci-test
```

A `pipeline` template is the base of a whole pipeline. Stages in the file with
the same name replace the template's stage; other stages are appended:

```yaml
extends: service@^1
with: { env: staging }
stages:
  - name: smoke
    run: ./smoke.sh
```

Inside a template body, `${{ inputs.<name> }}` is substituted into string
values only (never keys or YAML structure). Undeclared inputs, wrong types,
missing required inputs, unknown templates/versions, cycles and nesting deeper
than 3 levels are validation errors. Expansion happens when the run's
definition is resolved, so team access, protected environments, approval gates
and untrusted-fork handling all apply to the expanded stages. Each run records
the resolved `name@version` list ("Templates:" on the run page).

---

## Jenkins CI

### Minimal Jenkins installation

Reference setup:

```text
Host account: labcicd
Directory: <JENKINS_DIRECTORY>
Container: labcicd-jenkins
Web: http://<SERVER_HOST>:8080
CPU limit: 0.25 CPU
Memory limit: 768 MiB
Swap ceiling: 768 MiB
Process limit: 256
```

Jenkins runs as the image-native `jenkins` user. Do not force `user: "1008:1008"`; that causes `whoami: cannot find name for user ID` errors.

Install from [`ops/jenkins-cd/`](ops/jenkins-cd/). The image adds `kubectl`
`v1.31.5` (ARM64) to `jenkins/jenkins:lts-jdk21`; Compose applies the limits above,
stores Jenkins data in `./home`, and joins the external `k3d-cicd` network.
Create the cluster first so the network exists.

```bash
# as labcicd, after copying ops/jenkins-cd/* to <JENKINS_DIRECTORY>
cd <JENKINS_DIRECTORY>
mkdir -p home
docker compose build
docker compose up -d
docker compose ps
curl -sI http://127.0.0.1:8080/login | grep -i '^x-jenkins:'
```

If port `8080` is not reachable from your workstation, tunnel it:

```powershell
ssh -i "<SSH_KEY_PATH>" -N -L 8080:127.0.0.1:8080 <SSH_USER>@<SERVER_HOST>
```

Then open `http://localhost:8080`.

Back up `<JENKINS_DIRECTORY>/home`; it contains jobs, credentials, and
plugins. To upgrade, rebuild and recreate the container; the data directory is
preserved:

```bash
cd <JENKINS_DIRECTORY>
tar -czf ~/jenkins-home-$(date +%F).tgz home
docker compose build --pull
docker compose up -d
```

### First setup

1. Open `http://<server>:8080`.
2. Retrieve the one-time password:

   ```bash
   sudo cat <JENKINS_DIRECTORY>/home/secrets/initialAdminPassword
   ```

3. Choose **Install suggested plugins**.
4. Create a non-default admin user such as `cicd`.
5. Generate a Jenkins API token from the user security page.
6. Use the API token for VynCICD, not the setup password.

### Configure Jenkins in VynCICD

Open **Settings -> Pipeline -> Jenkins**:

```text
Jenkins URL: http://127.0.0.1:8080
Jenkins Username: cicd
Jenkins API Token: <generated API token>
```

Click **Test connection**. Expected:

```text
Connected to Jenkins · <version>
```

The token should show as `***configured***`.

When Jenkins and VynCICD run on the same host, use the loopback URL above.
Connection tests run on the server; routing back through its public address can
time out even when Jenkins is healthy locally.

### Create a Jenkinsfile pipeline

1. Open **Pipelines -> New Pipeline**.
2. Enter name, repository, and branch.
3. Select **Jenkinsfile via Jenkins**.
4. Enter the exact Jenkins job name.
5. Enter `Jenkinsfile` or the real repository path.
6. Leave optional parameters empty unless the Jenkins job defines them.
7. Create and click play.

Unparameterized jobs use Jenkins `/build`. Parameterized jobs use `/buildWithParameters` only when explicit parameters exist.

### Jenkins lifecycle

```text
VynCICD creates run
  -> Jenkins queue
  -> Jenkins build starts
  -> Jenkins executes Jenkinsfile
  -> VynCICD polls queue/build
  -> VynCICD stores status, duration, console, and build URL
```

### Jenkins 403

Check:

- API token is valid.
- User has `Overall -> Read`.
- Job has `Job -> Read`, `Job -> Build`, and `Job -> Cancel`.
- The configured username is correct.
- The job name matches exactly.
- CSRF crumb header and session cookie are preserved.

### Jenkins 400 not parameterized

If Jenkins says:

```text
<job> is not parameterized
```

Remove VynCICD optional parameters or define matching Jenkins parameters. Repository and branch metadata are not automatically sent as Jenkins parameters.

---

## Jenkins Kubernetes CD

The reusable CD assets are in:

```text
ops/jenkins-cd/
```

They include:

- ARM64 Jenkins image with `kubectl v1.31.5`.
- Compose network attachment to `k3d-cicd`.
- `jenkins-cd-test` namespace RBAC.
- Safe nginx deployment and rollout Jenkinsfile.
- Setup instructions.

### CD ownership

```text
Root/admin:
  creates namespace, RBAC, quota, and token

labcicd:
  owns Jenkins files and container lifecycle

jenkins user:
  executes Jenkinsfile commands

Kubernetes:
  authorizes only the ServiceAccount token
```

### Namespace and ServiceAccount

```text
Namespace: jenkins-cd-test
ServiceAccount: jenkins-deployer
Credential ID: k8s-cd-test-token
```

The ServiceAccount can manage permitted resources in `jenkins-cd-test` and must not deploy to `production`.

Verify with a live kubeconfig:

```bash
k3d kubeconfig get cicd > /tmp/cicd-live.yaml
kubectl --kubeconfig /tmp/cicd-live.yaml auth can-i create deployments \
  --as=system:serviceaccount:jenkins-cd-test:jenkins-deployer \
  -n jenkins-cd-test
kubectl --kubeconfig /tmp/cicd-live.yaml auth can-i create deployments \
  --as=system:serviceaccount:jenkins-cd-test:jenkins-deployer \
  -n production
rm -f /tmp/cicd-live.yaml
```

Expected:

```text
yes
no
```

### Add the token to Jenkins

Retrieve it only on the server terminal:

```bash
sudo cat <JENKINS_DIRECTORY>/k8s-cd-test-token
```

In Jenkins:

```text
Manage Jenkins -> Credentials -> System -> Global credentials -> Add Credentials
Kind: Secret text
ID: k8s-cd-test-token
Secret: complete token value
```

Do not put the token in Git, a Jenkinsfile, VynCICD settings, README, or chat.

### Jenkins Kubernetes Token Rotation And Namespace Security

The Jenkins CD ServiceAccount is intentionally restricted to the
`jenkins-cd-test` namespace. It must not be able to deploy to `production`.

Before adding or rotating the Jenkins credential, verify the permissions with a
live kubeconfig and token:

```bash
k3d kubeconfig get cicd > /tmp/cicd-live.yaml

TOKEN="$(cat /tmp/jenkins-cd-test-token-new)"
API_SERVER="$(kubectl --kubeconfig /tmp/cicd-live.yaml config view \
  --minify -o jsonpath='{.clusters[0].cluster.server}')"

kubectl \
  --server="$API_SERVER" \
  --token="$TOKEN" \
  --insecure-skip-tls-verify=true \
  auth can-i create deployments \
  -n jenkins-cd-test
```

Expected result:

```text
yes
```

Verify that the same token cannot deploy to production:

```bash
kubectl \
  --server="$API_SERVER" \
  --token="$TOKEN" \
  --insecure-skip-tls-verify=true \
  auth can-i create deployments \
  -n production
```

Expected result:

```text
no
```

A direct API check should also return `HTTP 200` for deployments in
`jenkins-cd-test` and `HTTP 403` for deployments in `production`.

#### Generate A Replacement Token

ServiceAccount tokens created with `kubectl create token` are time-limited.
Generate a replacement before the current token expires:

```bash
kubectl --kubeconfig /tmp/cicd-live.yaml \
  -n jenkins-cd-test \
  create token jenkins-deployer \
  --duration=8760h \
  > /tmp/jenkins-cd-test-token-new
```

The `8760h` duration is approximately one year. It is not permanent and should
be rotated periodically.

#### Update Jenkins After Rotation

Updating the token file on the Linux server does not update the Secret Text
credential already stored inside Jenkins.

After generating and verifying a replacement token:

1. Open Jenkins.
2. Go to **Manage Jenkins -> Credentials -> System -> Global credentials**.
3. Open the credential with ID `k8s-cd-test-token`.
4. Replace its Secret Text value with the complete new token.
5. Save the credential.
6. Run the Jenkins Kubernetes CD test again.

After verification, remove temporary credential files:

```bash
rm -f /tmp/jenkins-cd-test-token-new
rm -f /tmp/cicd-live.yaml
rm -f /tmp/production-response
rm -f /tmp/test-response
```

#### Reapply RBAC After Cluster Recreation

If the `k3d-cicd` cluster is deleted and recreated, its namespace,
ServiceAccount, Role, and RoleBinding may need to be recreated:

```bash
k3d kubeconfig get cicd > /tmp/cicd-live.yaml

kubectl --kubeconfig /tmp/cicd-live.yaml \
  apply -f <JENKINS_DIRECTORY>/rbac.yaml
```

Reapply namespace resource limits when required:

```bash
kubectl --kubeconfig /tmp/cicd-live.yaml \
  apply -f /root/jenkins-cd-test-resources.yaml
```

Then verify:

```bash
kubectl --kubeconfig /tmp/cicd-live.yaml \
  get namespace jenkins-cd-test
kubectl --kubeconfig /tmp/cicd-live.yaml \
  get role,rolebinding -n jenkins-cd-test
kubectl --kubeconfig /tmp/cicd-live.yaml \
  get resourcequota,limitrange -n jenkins-cd-test
```

Never commit or publish these files:

```text
<JENKINS_DIRECTORY>/home/
<JENKINS_DIRECTORY>/k8s-cd-test-token
/tmp/jenkins-cd-test-token-new
```

Never place a token in a Jenkinsfile, Git repository, VynCICD settings, shell
history, build log, README, or chat message.

The `jenkins-cd-test` namespace is also protected by Kubernetes `ResourceQuota`
and `LimitRange` objects. These limit aggregate CPU, memory, pod, service, and
storage usage. Jenkins does not have permission to modify those limits.

### CD test pipeline

Use [ops/jenkins-cd/Jenkinsfile](ops/jenkins-cd/Jenkinsfile). It:

1. Checks Kubernetes access.
2. Creates or updates `nginx:1.27`.
3. Waits for rollout completion.

Jenkins reaches the k3d API through:

```text
https://k3d-cicd-serverlb:6443
```

The test uses `--insecure-skip-tls-verify=true` only for the isolated lab cluster. Use a trusted CA certificate outside this lab.

Verify from the server:

```bash
kubectl get deployment jenkins-cd-test \
  -n jenkins-cd-test --context k3d-cicd
kubectl get pods \
  -n jenkins-cd-test --context k3d-cicd
```

Expected:

```text
jenkins-cd-test   1/1   Running
```

### CD quota

The test namespace is limited by ResourceQuota and LimitRange:

```text
CPU requests:     500m
CPU limits:       1 CPU
Memory requests:  512Mi
Memory limits:    1Gi
Pods:             5
Services:         3
Storage requests: 2Gi
```

Inspect:

```bash
kubectl get resourcequota -n jenkins-cd-test --context k3d-cicd
kubectl get limitrange -n jenkins-cd-test --context k3d-cicd
kubectl describe resourcequota jenkins-cd-test-quota \
  -n jenkins-cd-test --context k3d-cicd
```

Jenkins must not be allowed to edit these controls.

---

## Gitea

Gitea hosts lab repositories, including the Argo CD GitOps repository.

Reference setup:

```text
Host account:   labcicd
Container:      gitea
Image:          gitea/gitea (pin a version, e.g. gitea/gitea:1.27.0)
Data directory: <LABCICD_HOME>/gitea/data -> /data
Web:            http://<SERVER_HOST>:3300  (container port 3000)
Git SSH:        <SERVER_HOST>:10022        (container port 22)
Database:       SQLite (/data/gitea.db)
Networks:       bridge, k3d-cicd
Restart:        unless-stopped
```

### Install Gitea

```bash
# as labcicd (member of the docker group)
mkdir -p ~/gitea/data
docker run -d --name gitea \
  --restart unless-stopped \
  -p 3300:3000 -p 10022:22 \
  -e USER_UID=1000 -e USER_GID=1000 \
  -v ~/gitea/data:/data \
  gitea/gitea:1.27.0

# Argo CD in k3d reaches Gitea through this network
docker network connect k3d-cicd gitea
curl -s http://127.0.0.1:3300/api/v1/version
```

### First setup

1. Open `http://<SERVER_HOST>:3300` (or tunnel `-L 3300:127.0.0.1:3300`).
2. In the installer, keep **SQLite3**, and set:

   ```text
   SSH server domain: <SERVER_HOST>
   SSH port:          10022
   HTTP listen port:  3000
   Base URL:          http://<SERVER_HOST>:3300/
   ```

3. Create the administrator account in the installer, or afterwards:

   ```bash
   docker exec -u git gitea gitea admin user create \
     --admin --username labadmin --email <ADMIN_EMAIL> --random-password
   ```

4. Create the `labadmin/argocd-gitops` repository (see
   [Gitea GitOps repository](#gitea-gitops-repository)).

Settings live in `<LABCICD_HOME>/gitea/data/gitea/conf/app.ini`. After the
installer finishes, `INSTALL_LOCK = true` is set; do not reset it.

### Harden Gitea

A fresh installation allows open self-registration and anonymous browsing.
On a publicly reachable port, disable both in `app.ini`:

```ini
[service]
DISABLE_REGISTRATION = true
REQUIRE_SIGNIN_VIEW  = true
```

```bash
docker restart gitea
```

If `REQUIRE_SIGNIN_VIEW` is enabled, add Gitea credentials to the Argo CD
repository secret so Argo can still read the GitOps repository.

### Back up and upgrade Gitea

```bash
docker exec -u git -w /tmp gitea \
  gitea dump -c /data/gitea/conf/app.ini --file /tmp/gitea-dump.zip
docker cp gitea:/tmp/gitea-dump.zip ~/gitea-dump-$(date +%F).zip
docker exec gitea rm -f /tmp/gitea-dump.zip
```

To upgrade, back up first, then recreate the container with the new pinned
image and the same flags, and reconnect it to `k3d-cicd`. Recheck its
`k3d-cicd` IP afterwards; Argo CD's repository URL uses that IP.

---

## Argo CD GitOps Lab Setup

VynCICD also supports Argo CD as a separate CD execution owner. Argo CD
reconciles Kubernetes state from Git; VynCICD triggers synchronization and
polls the application until it is `Synced` and `Healthy`.

```text
VynCICD -> Argo CD API -> GitOps repository -> Kubernetes
```

This lab setup intentionally uses only the existing services:

```text
Kubernetes cluster: k3d-cicd
Argo namespace:     argocd
Test namespace:     jenkins-cd-test
Git service:        existing Gitea
GitOps repository:  labadmin/argocd-gitops
Test application:   argocd-nginx-test
```

### Install Argo CD

Install a pinned release into the `k3d-cicd` cluster, then apply the lab caps
below. Use the account that owns the cluster context, or a live kubeconfig from
`k3d kubeconfig get cicd`.

```bash
ARGOCD_VERSION=v3.5.1
kubectl --context k3d-cicd create namespace argocd
kubectl --context k3d-cicd -n argocd apply --server-side \
  -f "https://raw.githubusercontent.com/argoproj/argo-cd/${ARGOCD_VERSION}/manifests/install.yaml"
kubectl --context k3d-cicd -n argocd rollout status deployment/argocd-server --timeout=300s
```

Apply the namespace quota:

```bash
kubectl --context k3d-cicd apply -f - <<'YAML'
apiVersion: v1
kind: ResourceQuota
metadata:
  name: argocd-quota
  namespace: argocd
spec:
  hard:
    requests.cpu: 500m
    limits.cpu: 1500m
    requests.memory: 1Gi
    limits.memory: 2Gi
    pods: "12"
    services: "10"
    configmaps: "20"
    secrets: "20"
YAML
```

Apply per-component requests and limits:

```bash
K="kubectl --context k3d-cicd -n argocd"
$K set resources statefulset/argocd-application-controller --requests=cpu=100m,memory=256Mi --limits=cpu=500m,memory=512Mi
$K set resources deployment/argocd-repo-server               --requests=cpu=50m,memory=128Mi  --limits=cpu=250m,memory=256Mi
$K set resources deployment/argocd-server                    --requests=cpu=20m,memory=64Mi   --limits=cpu=150m,memory=128Mi
$K set resources deployment/argocd-applicationset-controller --requests=cpu=20m,memory=64Mi   --limits=cpu=100m,memory=128Mi
$K set resources deployment/argocd-redis                     --requests=cpu=10m,memory=32Mi   --limits=cpu=50m,memory=64Mi
$K set resources deployment/argocd-notifications-controller  --requests=cpu=10m,memory=32Mi   --limits=cpu=50m,memory=64Mi
```

SSO is not used in this lab, so disable Dex (see [SSO and Dex](#sso-and-dex)):

```bash
kubectl --context k3d-cicd -n argocd scale deployment/argocd-dex-server --replicas=0
```

Retrieve the initial admin password. Change it after first login, then delete
the secret:

```bash
kubectl --context k3d-cicd -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath='{.data.password}' | base64 -d; echo
# after changing the password:
kubectl --context k3d-cicd -n argocd delete secret argocd-initial-admin-secret
```

Then publish the private endpoint ([Access Argo CD in this lab](#access-argo-cd-in-this-lab)),
create the token, and configure VynCICD.

Verify:

```bash
kubectl --context k3d-cicd -n argocd get pods
curl -sk https://127.0.0.1:8081/api/version
```

Expect six `Running` pods (no Dex) and `{"Version":"v3.5.1"}`.

### SSO and Dex

Dex provides SSO only; local `admin` login and API tokens do not need it. With
`url` and `dex.config` unset in `argocd-cm`, Dex has nothing to serve. In this
lab, `argocd-dex-server` (`ghcr.io/dexidp/dex:v2.45.0` with the Argo CD
`v3.5.1` launcher) crashed on start with exit code `139` and no logs, so it is
kept at `0` replicas. Argo CD does not manage its own installation here, so
the scale setting persists.

To enable SSO later, configure `url` and `dex.config` in `argocd-cm`, use the
Dex image that matches the installed Argo CD release, then scale it to `1`.

### Argo CD resource caps

Argo CD runs in its own namespace with hard resource limits. The current lab
caps are:

| Component | CPU limit | Memory limit |
|---|---:|---:|
| Application controller | `500m` | `512Mi` |
| Repo server | `250m` | `256Mi` |
| Argo server | `150m` | `128Mi` |
| Applicationset controller | `100m` | `128Mi` |
| Dex server | `100m` | `128Mi` (scaled to `0`; SSO unused) |
| Redis | `50m` | `64Mi` |
| Notifications controller | `50m` | `64Mi` |

The `argocd` namespace quota is:

```text
CPU requests:     500m
CPU limits:       1.5 CPU
Memory requests:  1Gi
Memory limits:    2Gi
Pods:             12
Services:         10
ConfigMaps:       20
Secrets:          20
```

Check usage:

```bash
kubectl --context k3d-cicd -n argocd get pods
kubectl --context k3d-cicd -n argocd describe resourcequota argocd-quota
```

Do not increase these limits casually. The server is shared with Jenkins,
databases, the registry, Gitea, and both k3d clusters.

### Access Argo CD in this lab

Keep the original `argocd-server` service as `ClusterIP`. For VynCICD running
outside Kubernetes on the same host, create a dedicated NodePort and publish it
through the existing k3d load balancer **only on host loopback**.

Use the account that owns the cluster context. If it belongs to root, prepend
`sudo` to the `kubectl`, `k3d`, and `docker` commands below.

```bash
kubectl --context k3d-cicd apply -f - <<'YAML'
apiVersion: v1
kind: Service
metadata:
  name: argocd-server-private
  namespace: argocd
spec:
  type: NodePort
  selector:
    app.kubernetes.io/name: argocd-server
  ports:
    - name: https
      port: 443
      targetPort: 8080
      nodePort: 30443
      protocol: TCP
YAML

k3d cluster edit cicd \
  --port-add '127.0.0.1:8081:30443@loadbalancer'
```

Match the selector and target port to the original Argo CD service if your
installation differs. Ensure NodePort `30443` is unused before creating the
service. Add the load-balancer mapping only once; inspect existing bindings
before repeating the command.

This replaces the temporary `kubectl port-forward` process. The service and
Docker port mapping persist across normal restarts; the load balancer must have
an `always` or `unless-stopped` restart policy. Recreating the cluster requires
reapplying this configuration.

Verify the service, loopback-only mapping, restart policy, and endpoint:

```bash
kubectl --context k3d-cicd -n argocd \
  get service argocd-server argocd-server-private
docker inspect --format '{{json .HostConfig.PortBindings}}' k3d-cicd-serverlb
docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' k3d-cicd-serverlb
curl -sk https://127.0.0.1:8081/api/version
```

The `30443/tcp` binding must use `HostIp` `127.0.0.1` and `HostPort` `8081`.
Do not bind this Argo CD endpoint to `0.0.0.0` or publish it publicly.
Continue using the Argo API token; this mapping does not replace authentication.

Expected Argo version response:

```json
{"Version":"v3.5.1"}
```

For optional browser access from Windows, tunnel the private endpoint over SSH.
VynCICD's server-side integration does not need this SSH tunnel:

```powershell
ssh -i "<SSH_KEY_PATH>" `
  -L 8081:127.0.0.1:8081 `
  <SSH_USER>@<SERVER_HOST>
```

Open `https://127.0.0.1:8081` and accept the self-signed lab certificate.

### Create an Argo CD API token

The initial Argo admin password is not an API token. If the CLI is not
installed, install the ARM64 CLI on the ARM64 server:

```bash
ARCH=$(uname -m)
[ "$ARCH" = "aarch64" ] && CLI_ARCH=arm64 || CLI_ARCH=amd64
curl -fL "https://github.com/argoproj/argo-cd/releases/latest/download/argocd-linux-${CLI_ARCH}" -o /tmp/argocd
chmod +x /tmp/argocd
sudo mv /tmp/argocd /usr/local/bin/argocd
argocd version --client
```

Log in through the private endpoint:

```bash
argocd login 127.0.0.1:8081 \
  --username admin \
  --password '<initial-admin-password>' \
  --insecure
```

If token generation reports that the admin account does not have API-key
capability, enable it as an administrator:

```bash
kubectl --context k3d-cicd -n argocd patch configmap argocd-cm \
  --type merge \
  -p '{"data":{"accounts.admin":"apiKey, login"}}'
kubectl --context k3d-cicd -n argocd rollout restart deployment/argocd-server
kubectl --context k3d-cicd -n argocd rollout status deployment/argocd-server
```

Log in again and generate a token:

```bash
argocd login 127.0.0.1:8081 --username admin \
  --password '<initial-admin-password>' --insecure
argocd account generate-token
```

Use the generated token in VynCICD, not the password. A dedicated restricted
Argo account is preferable beyond this lab.

### VynCICD Argo CD settings

Open **Settings -> Pipeline -> Argo CD** and enter:

```text
Argo CD URL:   https://127.0.0.1:8081
Argo CD token: <generated Argo CD API token>
```

Click **Test connection**. A successful response looks like:

```text
Connected to Argo CD · v3.5.1
```

The token is stored masked as `***configured***`. VynCICD accepts the lab’s
self-signed Argo certificate. The URL is admin-configurable, but ordinary
viewers must not change it.

### Gitea GitOps repository

Argo CD runs inside Kubernetes, so the Docker name `gitea` is not resolvable by
Kubernetes DNS. Connect Gitea to the k3d network if needed:

```bash
sudo docker network connect k3d-cicd gitea
sudo docker inspect gitea --format '{{json .NetworkSettings.Networks}}'
```

Use the Gitea IP on the `k3d-cicd` network in Argo CD, not `http://gitea:3000`.
The tested GitOps repository is:

```text
http://<HOST_IP>:3000/labadmin/argocd-gitops.git
```

The IP can change if the container is recreated; recheck the Docker network IP
before repair. For a private repository, add Gitea credentials to Argo CD.

The repository must contain:

```text
apps/jenkins-cd-test/deployment.yaml
```

### Argo CD Project and Application

The restricted project is:

```text
Project: vyncicd-test
```

It should allow only the GitOps repository, the in-cluster destination, and
the `jenkins-cd-test` namespace. Do not add `production`.

The tested Application is:

```text
Application: argocd-nginx-test
Project:     vyncicd-test
Revision:    main
Path:        apps/jenkins-cd-test
Namespace:   jenkins-cd-test
```

Expected healthy state:

```text
Sync:   Synced
Health: Healthy
```

If Argo says `app path does not exist`, verify the Git repository and revision:

```bash
git clone http://127.0.0.1:3300/labadmin/argocd-gitops.git /tmp/argocd-gitops
cd /tmp/argocd-gitops
git ls-tree -r --name-only origin/main
```

The output must include:

```text
apps/jenkins-cd-test/deployment.yaml
```

### Test VynCICD Argo CD execution

1. Verify the private endpoint responds at `https://127.0.0.1:8081/api/version`.
2. Confirm **Test connection** reports `Connected to Argo CD`.
3. Open **Pipelines -> New Pipeline**.
4. Select **Argo CD GitOps deployment**.
5. Enter application `argocd-nginx-test`.
6. Enter project `vyncicd-test`.
7. Create the pipeline and click Play.
8. Open **Runs**.

Expected lifecycle:

```text
VynCICD run: pending
Argo sync:  running
Argo sync:  Synced
Argo health: Healthy
VynCICD run: success
```

The Runs page polls active Argo and Jenkins integrations automatically. It no
longer requires expanding a run first. A run stores the Argo application,
sync status, health status, URL, duration, and final result.

Verify Kubernetes:

```bash
kubectl --context k3d-cicd -n jenkins-cd-test \
  get deployment argocd-nginx-test
kubectl --context k3d-cicd -n jenkins-cd-test get pods
```

Expected:

```text
argocd-nginx-test   1/1   Running
```

### Argo CD troubleshooting

Historical runs without a saved Argo CD application reference cannot be polled.
The Runs page identifies these records and links to their run details and pipeline
configuration without changing their recorded statuses. They do not prevent
other external runs from refreshing. New manual Argo CD triggers require an
application reference before a run is created.

| Symptom | Cause | Fix |
|---|---|---|
| VynCICD test returns 404 | Wrong version endpoint or missing route | Use `/api/version`; confirm `/api/settings/test-argocd` is in the build |
| VynCICD test says Network error | Private service, load-balancer mapping, or TLS failure | Check service endpoints, the loopback-only Docker binding, and `curl -sk https://127.0.0.1:8081/api/version` |
| Browser cannot open Argo CD directly | Endpoint is intentionally loopback-only | Use an SSH tunnel for browser access; do not expose the port publicly |
| `gitea` DNS not found | Docker name is not Kubernetes DNS | Use Gitea’s IP on `k3d-cicd` or create a stable Service/Endpoints bridge |
| App path does not exist | Wrong Git path/revision | Ensure `apps/jenkins-cd-test` exists on `main` |
| Application OutOfSync | Git desired state differs from cluster | Click Sync and inspect the diff |
| Application Degraded | Workload is unhealthy | Inspect Application events and `kubectl describe pod` |
| Run remains pending | Old trigger route or stale run | Inspect `data/runs.json`; trigger a new run after deployment |
| Run remains running | Polling not reached or Argo API unavailable | Refresh Runs; check `argoCdSyncStatus`, `argoCdHealthStatus`, and the private endpoint |
| Argo HTTP 401/403 | Invalid token or insufficient Argo permission | Generate a fresh token; verify Argo project/application permissions |
| Quota exceeded | `argocd` or test namespace cap reached | `kubectl describe resourcequota` before increasing any limit |
| `argocd-dex-server` CrashLoopBackOff, exit `139` | Dex/launcher crash; SSO not configured | Scale Dex to `0` (see [SSO and Dex](#sso-and-dex)) |
| Many `Evicted` pods | Node `DiskPressure` or ephemeral-storage shortage | Free host disk, then delete finished pods (below) |

Inspect a VynCICD Argo run without exposing secrets:

```bash
python3 - <<'PY'
import json
runs = json.load(open('<APP_DIRECTORY>/data/runs.json'))
for run in runs[:20]:
    if run.get('executionMode') == 'argocd':
        print({k: run.get(k) for k in (
            'id', 'status', 'argoCdApplication', 'argoCdSyncStatus',
            'argoCdHealthStatus', 'argoCdUrl', 'startedAt', 'finishedAt',
            'durationMs', 'error')})
PY
```

Check the private endpoint from the VynCICD host:

```bash
docker inspect --format '{{json .HostConfig.PortBindings}}' k3d-cicd-serverlb
kubectl --context k3d-cicd -n argocd get service argocd-server-private
curl -sk https://127.0.0.1:8081/api/version
```

Evicted pods stay listed after the node recovers. They use no CPU or memory,
but hide real failures. Confirm node pressure has cleared and the host disk has
headroom, then remove finished pods:

```bash
df -h /
kubectl --context k3d-cicd describe nodes | grep -E 'DiskPressure|MemoryPressure'
kubectl --context k3d-cicd -n argocd delete pod --field-selector=status.phase=Failed
kubectl --context k3d-cicd -n argocd delete pod --field-selector=status.phase=Succeeded
```

The k3d nodes, Docker images, registry, and databases share the host root
disk. Keep it well below the kubelet eviction threshold; reclaim space with
`docker image prune` and `docker builder prune` after reviewing what they
remove.

Do not delete Argo applications or raise quotas as a first troubleshooting
step. Diagnose the status and logs first.

---

## Kubernetes And k3d

### Identify the cluster

```bash
k3d cluster list
kubectl get ns --context k3d-cicd
kubectl get pods -A --context k3d-cicd
```

If the context is missing, create a live temporary kubeconfig:

```bash
k3d kubeconfig get cicd > /tmp/cicd-live.yaml
kubectl --kubeconfig /tmp/cicd-live.yaml get ns
rm -f /tmp/cicd-live.yaml
```

Do not trust a stale kubeconfig pointing to an old `0.0.0.0` port. Recreating
the cluster also changes its certificates, so a saved kubeconfig (for example
`<LABCICD_HOME>/kubeconfig/cicd.yaml`) fails with `connection refused` or
`401`. Regenerate it as the cluster owner and hand it over:

```bash
k3d kubeconfig get cicd > /tmp/cicd.yaml
sudo install -o labcicd -g labcicd -m 600 /tmp/cicd.yaml <LABCICD_HOME>/kubeconfig/cicd.yaml
rm -f /tmp/cicd.yaml
```

That admin kubeconfig is for the cluster owner only (mode `600`). Do not give
it to VynCICD: the runner passes `KUBECONFIG` to every stage command.

### Scoped VynCICD credentials

VynCICD uses two least-privilege service accounts in `default`:

| Account | Used for | Permissions |
|---|---|---|
| `vyncicd-reader` | **Settings -> Kubernetes -> Service Account Token** | ClusterRole `view` (no secrets) |
| `vyncicd-deployer` | Runner `deploy` stages via the cluster registered under **Environments -> Clusters** | create/update/patch/delete Deployments, Services, Ingresses, Jobs; scale Deployments; read Pods (health analysis) - in `dev`, `staging`, `production` only |

Create the deployer and a long-lived token Secret:

```bash
kubectl --context k3d-cicd create namespace staging --dry-run=client -o yaml | kubectl --context k3d-cicd apply -f -
kubectl --context k3d-cicd -n default create serviceaccount vyncicd-deployer
# delete/scale/pods/ingresses are needed by blue-green and canary deploys (cleanup and health analysis)
kubectl --context k3d-cicd apply -f - <<'EOF'
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: vyncicd-deployer }
rules:
- apiGroups: [apps]
  resources: [deployments]
  verbs: [get, list, watch, create, update, patch, delete]
- apiGroups: [apps]
  resources: [deployments/scale]
  verbs: [get, update, patch]
- apiGroups: [""]
  resources: [services]
  verbs: [get, list, watch, create, update, patch, delete]
- apiGroups: [""]
  resources: [pods]
  verbs: [get, list, watch]
- apiGroups: [networking.k8s.io]
  resources: [ingresses]
  verbs: [get, list, watch, create, update, patch, delete]
- apiGroups: [batch]
  resources: [jobs]
  verbs: [get, list, watch, create, update, patch]
EOF
for ns in dev staging production; do
  kubectl --context k3d-cicd -n $ns create rolebinding vyncicd-deployer \
    --clusterrole=vyncicd-deployer --serviceaccount=default:vyncicd-deployer
done
kubectl --context k3d-cicd apply -f - <<'EOF'
apiVersion: v1
kind: Secret
type: kubernetes.io/service-account-token
metadata:
  name: vyncicd-deployer-token
  namespace: default
  annotations: { kubernetes.io/service-account.name: vyncicd-deployer }
EOF
```

Build `/home/vyncicd/.kube/vyncicd-deployer.yaml` (owner `vyncicd`, mode
`600`) with `server: https://127.0.0.1:<live-port>`, the cluster
`certificate-authority-data` (keep TLS verification on), and the token from
`vyncicd-deployer-token`. Do the same for `vyncicd-reader` with a
`vyncicd-reader-token` Secret and paste that token into Settings. Verify:

```bash
KC=/home/vyncicd/.kube/vyncicd-deployer.yaml
kubectl --kubeconfig $KC auth can-i create deployments -n dev      # yes
kubectl --kubeconfig $KC auth can-i get secrets -n dev             # no
kubectl --kubeconfig $KC auth can-i create deployments -n kube-system  # no
```

Revoke either account by deleting its `*-token` Secret. Recreating the cluster
invalidates both tokens and the CA; regenerate them and update Settings.

### Workload diagnosis

```bash
kubectl get deployment <name> -n <namespace> --context k3d-cicd
kubectl get pods -n <namespace> --context k3d-cicd
kubectl describe pod <pod> -n <namespace> --context k3d-cicd
kubectl logs <pod> -n <namespace> --context k3d-cicd
```

For a CrashLoopBackOff:

```bash
kubectl logs <pod> -n <namespace> --previous --context k3d-cicd
kubectl describe pod <pod> -n <namespace> --context k3d-cicd
```

For `exec format error`:

```bash
uname -m
docker image inspect <image> --format '{{.Architecture}}/{{.Os}}'
```

An ARM64 node cannot execute an AMD64-only image. Rebuild for ARM64 or publish a multi-architecture image.

### Safe rollout

```bash
kubectl set image deployment/<name> <container>=<image> \
  -n <namespace> --context k3d-cicd
kubectl rollout status deployment/<name> \
  -n <namespace> --timeout=180s --context k3d-cicd
```

Never delete a working deployment before verifying the replacement image.

---

## Container Registry

Reference registry:

```text
Container: cicd-registry
Image: registry:2
Host port: 127.0.0.1:5050 (loopback only)
Container port: 5000
Storage: Docker volume -> /var/lib/registry
Networks: bridge, k3d-cicd
URL: http://localhost:5050
```

Install:

```bash
docker volume create cicd-registry-data
docker run -d --name cicd-registry \
  --restart unless-stopped \
  -p 127.0.0.1:5050:5000 \
  -v cicd-registry-data:/var/lib/registry \
  registry:2
docker network connect k3d-cicd cicd-registry
curl -i --max-time 10 http://localhost:5050/v2/
```

> **Exposure:** this registry has no authentication or TLS, so publish it on
> loopback only (`-p 127.0.0.1:5050:5000`). The host runner uses
> `localhost:5050`; k3d nodes, pods and Jenkins use `cicd-registry:5000` over
> the `k3d-cicd` network. Publishing `-p 5050:5000` binds all interfaces and
> Docker bypasses the host firewall, letting anyone who reaches port `5050`
> pull and replace images. For remote access, add htpasswd authentication and
> TLS, or front it with Nginx HTTPS; for ad-hoc admin access use an SSH tunnel
> (`ssh -L 5050:127.0.0.1:5050 <user>@<host>`).

Health check:

```bash
curl -i --max-time 10 http://localhost:5050/v2/
```

Interpretation:

- `200 OK`: reachable and open.
- `401 Unauthorized`: reachable but authentication is required.
- `403 Forbidden`: reachable but access denied.
- Refused/timeout: service or URL problem.

Container check:

```bash
sudo docker ps --filter name=cicd-registry
sudo docker logs --tail 100 cicd-registry
```

The host-side runner commonly uses `localhost:5050`. Kubernetes pods commonly use `cicd-registry:5000`. Do not use host `localhost` from inside a pod.

Optional read-only web UI (lists images, tags, digests and sizes; deletion disabled):

```bash
docker run -d --name registry-ui --restart unless-stopped --network k3d-cicd \
  -p 127.0.0.1:5051:80 \
  -e SINGLE_REGISTRY=true -e REGISTRY_TITLE="VynCICD Registry" \
  -e NGINX_PROXY_PASS_URL=http://cicd-registry:5000 \
  -e DELETE_IMAGES=false -e SHOW_CONTENT_DIGEST=true -e SHOW_CATALOG_NB_TAGS=true -e CATALOG_ELEMENTS_LIMIT=1000 \
  joxit/docker-registry-ui:2.5.7
```

Keep it on loopback like the registry (it proxies the unauthenticated registry API). Open it with
`ssh -L 5051:127.0.0.1:5051 <user>@<host>` and browse `http://localhost:5051`. Remove with `docker rm -f registry-ui`.

---

## Resource Limits

Hard limits protect the host. Limits are ceilings, not reservations.

Inspect database limits:

```bash
for c in labdb-pg-primary labdb-pg-replica labdb-mysql labdb-redis \
  labdb-mongodb labdb-couchbase labdb-sqlserver
do
  docker inspect --format \
    "$c: memory={{.HostConfig.Memory}} memorySwap={{.HostConfig.MemorySwap}} nanoCPUs={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}}" \
    "$c"
done
```

Interpretation:

- `memory=0`: no memory limit.
- `nanoCPUs=0`: no CPU limit.
- `mem_reservation`: reservation, not a hard ceiling.
- `memswap_limit` equal to `mem_limit`: no additional swap headroom.

Live usage:

```bash
docker stats --no-stream
```

Kubernetes ResourceQuota limits aggregate namespace usage. LimitRange supplies defaults and per-container maximums. Neither pre-allocates the full amount.

---

## Dashboard Workflows

- Overview cards open the corresponding records. Run totals use the last 24 hours
  of retained history; success rates use completed successful/failed runs, not
  pending or cancelled runs. Recent runs, deployments and incidents link to their
  individual details. Missing requests show an error, not a clean zero.
- Analytics cards link to their source records; failing-pipeline links preserve
  pipeline IDs even when names match. Daily activity links use UTC dates.
  Deployment frequency counts tracked deployment records. Build duration is only
  a lead-time proxy, and failed completed runs are only a change-failure proxy;
  these are not commit-to-production lead time or production change-failure rate.
  No duration/rate samples are shown as missing data, not elite performance.
- Repository cards link to their pipelines; environment cards link to deployments
  for that environment. Repository registration alone does not validate provider
  access. Failed or disabled pipeline triggers do not report a successful run.
- Deployment details link to the exact affected run. Rollback is **not implemented**:
  the UI marks it unavailable and its API returns HTTP 501 without changing history.
- Incident summary cards filter their records. `status=open` includes acknowledged
  incidents, `status=resolved` selects resolved incidents, `from` filters creation
  time inclusively, and `incidentId` focuses a specific incident.
- On-call shift editing preserves the chosen timezone and rejects invalid local
  times. Routing/shift mutations report failures; referenced escalation policies
  cannot be deleted while routing rules still use them.
- AI Copilot links to provider settings and token usage. Request failures remain
  visibly failed, successful replies refresh usage, and the 7-day total sums only
  the last seven daily records. Browser-history storage failures are explicit.
- Lists and metrics reflect retained history, not an unlimited audit archive.
  Integration availability still depends on the configured self-hosted services;
  synthetic UI/API tests do not establish that those services are reachable.

## Settings Guide

Open **Settings**. Save settings before testing saved values.
Unsaved edits disable non-AI connection/notification tests so that these tests
cannot accidentally validate an older configuration. AI connection tests use the
current draft and can run before saving. Failed saves remain visibly failed and
preserve the draft; non-admin users have read-only controls. Configured credentials
remain masked in settings responses and are retained when their placeholders are
unchanged. Numeric settings enforce the same limits as the controls.

### Kubernetes and registry

- API URL must be reachable from the VynCICD server.
- Kubeconfig must be readable by the VynCICD process.
- ServiceAccount tokens display as `***configured***`.
- **Container Registry:** set **Registry URL** (`http://localhost:5050` for the
  lab registry; defaults from `REGISTRY_URL`). Leave **Username** and
  **Password / Token** empty for the unauthenticated lab registry.
- Registry tests run server-side.
- Pods pull from `K8S_REGISTRY_URL` (`cicd-registry:5000`), which is set in the
  environment, not this form.

### Pipeline

- Retry count, timeout, and concurrency affect native runner behavior.
- Jenkins URL, username, and API token configure Jenkins REST access.
- Jenkins tokens are masked.
- **Argo CD URL** and **Argo CD API Token** configure Argo CD access
  (`https://127.0.0.1:8081` in this lab). The token is masked.

### Security Scans

- Trivy image scanning.
- Secret detection.
- SBOM generation.
- Native scan stages publish structured results to the security dashboard. External
  execution engines must publish compatible results to `POST /api/security`.
- The existing blocking setting gates critical/high vulnerabilities and detected
  secrets. Allowed-failure stages do not count as blocked builds.
- Summary cards filter findings; each scan links to its affected run. Run details
  link back to that run's findings, and editors/admins can explicitly start the full
  pipeline again after confirming that it may include deployment stages.
- Totals default to the latest result per pipeline, stage and scan type, so a clean
  rerun replaces earlier findings. Enable **Include previous scans** for history.
  **Builds Blocked** counts unique run IDs.
- Unscanned, skipped and failed scans are not presented as clean. Secret records
  retain only rule/file/line metadata, never matched secret values or code snippets.
- Native stage retries replace the same run/stage/type result instead of duplicating
  it. Results refresh automatically every 30 seconds or via **Refresh results**.

### Notifications

Channels can be independently enabled or disabled:

- Slack.
- Microsoft Teams.
- Custom webhook.
- SMTP email.

### Single sign-on (OIDC)

**Settings → Single sign-on** (admin) configures an OpenID Connect provider
(Keycloak, Okta, Microsoft Entra ID, Google, Dex, GitLab):

1. Set **Settings → Git Commit Status → Public URL** first. In the identity
   provider, register a confidential web client with the redirect URI
   `<public URL>/api/auth/oidc/callback`.
2. Enter the issuer URL, which must match the discovery document's `issuer`
   exactly. For Entra ID use `https://login.microsoftonline.com/<tenant-id>/v2.0`.
   Also enter the client ID and secret, and the scopes (`openid profile email`;
   add `groups` where the provider needs it).
3. Optional: a groups claim (dotted paths such as `realm_access.roles` work), allowed
   email domains, auto-provisioning with a default role, and a group→role mapping
   (one `group=role` per line, highest role wins). With a mapping, roles are
   re-synced at every SSO login.
4. **Link existing password accounts** lets SSO sign in to a matching password
   account if it is not yet bound to another SSO identity. Without it, such logins
   are refused.
5. Clear **Allow password sign-in for non-admin users** to make SSO mandatory. Admins can always use
   password sign-in as a break-glass path.

The flow uses authorization code + PKCE, `state` and `nonce` in a signed,
short-lived httpOnly cookie, and validates the ID token signature (JWKS),
issuer, audience, nonce and expiry. Logins are audited. LDAP/Active Directory is
not supported directly: put Keycloak (user federation) or Dex (LDAP connector)
in front of it and connect VynCICD to that via OIDC.

### AI Copilot

Supported providers include Groq, OpenAI, Anthropic, Google, and custom
OpenAI-compatible endpoints.

**Models and credentials:**

- **Model** accepts a manually entered model ID for any provider. Replace retired
  models without a code update.
- For Anthropic, use the exact Claude API model ID, such as `claude-sonnet-5-5`,
  or shorthand for current Sonnet, Opus, and Haiku models (e.g. `sonnet-5-5`
  or `claude:sonnet5.5`). Use the exact API ID for older models with different
  naming. The connection test checks model availability for the API key without
  generating a chat response.
- API keys are masked as `***configured***`.
- Groq connection retests and Copilot prefer the key saved through AI Copilot
  settings. The legacy Groq key is a fallback only.
- Browser password-manager prompts are separate from application saves.
  Dismissing a prompt does not discard the saved API key.

**Test and save:**

- **Test AI provider** tests the entered settings before saving.
- Gemini test failures show the HTTP status with guidance for model, key/access,
  quota, and service availability issues; timeouts are reported separately.
- **Save Changes** remains available without a successful test.
- A running test shows **Testing...**, followed by its result.
- Editing settings clears previous results and discards results from tests
  started before the edit.
- Other integration tests require saved settings and show a reminder while
  changes are unsaved.

**Token usage:** Settings → AI Copilot (below the provider settings) keeps daily and all-time totals and
breaks the last seven UTC dates down by provider and model, with request counts
and prompt, completion, and total tokens. Usage saved before model tracking is
included in the totals and labeled **Model not recorded** in the breakdown.

### DORA Targets

Targets are used by analytics and overview comparisons:

- Deployment frequency.
- Lead time.
- MTTR.
- Change failure rate.

---

## Security And Secrets

Never expose:

- VynCICD signing secret.
- Admin password.
- Jenkins API token.
- Kubernetes ServiceAccount token.
- Git provider token.
- Registry password.
- SMTP password.
- AI API key.

Check presence without printing values:

```bash
test -s <JENKINS_DIRECTORY>/k8s-cd-test-token && echo token-present
python3 - <<'PY'
import json
p='<APP_DIRECTORY>/data/settings.json'
s=json.load(open(p))
for key in ('k8sToken','jenkinsApiToken','registryPassword'):
    print(key + '_present=' + str(bool(str(s.get(key,'' )).strip())).lower())
PY
```

Jenkins baseline:

- Use a non-default admin username.
- Disable anonymous read/build permissions.
- Use API tokens for integrations.
- Grant only `Overall -> Read` and required job permissions.
- Do not expose Jenkins agent port `50000` unless needed.
- Do not mount `/var/run/docker.sock` unless Docker builds are required.
- Use namespace-scoped Kubernetes RBAC.
- Use HTTPS and a trusted CA outside the lab.

---

## Troubleshooting

### VynCICD does not start

```bash
pm2 status
pm2 logs vyncicd --lines 200
cd <APP_DIRECTORY>
npm run build
```

If build fails, do not restart.

### Jenkins connection fails

```bash
curl -i http://127.0.0.1:8080/api/json
docker ps --filter name=labcicd-jenkins
docker logs --tail 100 labcicd-jenkins
```

Use the API token, not the one-time setup password.

### Jenkins 403

Check API token validity, job permissions, `Overall -> Read`, `Job -> Read`, `Job -> Build`, `Job -> Cancel`, and CSRF crumb/session handling.

### Jenkins 400 not parameterized

Remove VynCICD optional parameters or define matching Jenkins job parameters. An unparameterized job must use `/build`.

### Jenkins run remains pending

```bash
python3 - <<'PY'
import json
runs=json.load(open('<APP_DIRECTORY>/data/runs.json'))
for r in runs[:20]:
    if r.get('executionMode') == 'jenkinsfile':
        print({k:r.get(k) for k in ('id','status','jenkinsQueueUrl','jenkinsBuildNumber','jenkinsBuildUrl','error')})
PY
```

If Jenkins has completed but the pipeline card is pending, refresh/expand the run so polling synchronizes both records.

### Kubernetes context missing

```bash
k3d kubeconfig get cicd > /tmp/cicd-live.yaml
kubectl --kubeconfig /tmp/cicd-live.yaml get ns
rm -f /tmp/cicd-live.yaml
```

### Kubernetes 401

The API is reachable but the token is invalid or lacks permission:

```bash
kubectl auth can-i get pods \
  --as=system:serviceaccount:<namespace>:<serviceaccount> \
  -n <namespace>
```

### Kubernetes CrashLoopBackOff

```bash
kubectl logs <pod> -n <namespace> --previous --context k3d-cicd
kubectl describe pod <pod> -n <namespace> --context k3d-cicd
```

### Kubernetes `exec format error`

Compare `uname -m` with the image architecture. Rebuild the image for the node architecture.

### Registry unavailable

```bash
curl -i http://localhost:5050/v2/
docker ps --filter name=cicd-registry
docker logs --tail 100 cicd-registry
```

### Docker health check failures

```bash
docker inspect --format '{{json .Config.Healthcheck}}' <container>
docker inspect --format '{{range .State.Health.Log}}{{.Output}}{{"\n"}}{{end}}' <container>
```

A SQL Edge image without `sqlcmd` needs a valid alternative readiness probe, such as a TCP listener check. An authenticated Couchbase endpoint needs an authenticated health probe or public readiness endpoint.

---

## Checklists

### Before production changes

- [ ] Explicit deployment approval exists.
- [ ] `git status` and `git diff --name-only` reviewed.
- [ ] Only intended files selected.
- [ ] Runtime data backed up when needed.
- [ ] Changed files transferred individually.
- [ ] SHA-256 hashes match.
- [ ] Build run as `vyncicd`.
- [ ] PM2 not restarted after a failed build.
- [ ] PM2 online after restart.
- [ ] Relevant API and UI verified.

### Before Jenkins CD

- [ ] Jenkins has ARM64-compatible `kubectl`.
- [ ] Jenkins reaches `k3d-cicd-serverlb:6443`.
- [ ] Test namespace exists.
- [ ] ServiceAccount has only required permissions.
- [ ] Test token returns `yes` in test namespace and `no` in production.
- [ ] ResourceQuota and LimitRange exist.
- [ ] Token is stored as Jenkins Secret text.
- [ ] Token is not in Git, logs, or Jenkinsfile.
- [ ] Test deployment uses a harmless image.
- [ ] Rollout verification is present.

### After a Jenkins CD run

- [ ] Jenkins build succeeds.
- [ ] VynCICD shows build number and URL.
- [ ] VynCICD run status is success.
- [ ] Duration is recorded.
- [ ] Deployment is Available.
- [ ] Pod is `1/1 Running`.
- [ ] No unexpected restarts.
- [ ] Quota remains within limits.

---

## Repository Reference

| Path | Purpose |
|---|---|
| `src/app/(dashboard)/pipelines/page.tsx` | Native/Jenkinsfile pipeline UI |
| `src/app/(dashboard)/runs/page.tsx` | Run status, duration, Jenkins link |
| `src/app/(dashboard)/settings/page.tsx` | Platform and Jenkins settings |
| `src/app/api/pipelines/route.ts` | Pipeline creation and validation |
| `src/app/api/pipelines/[id]/trigger/route.ts` | Native/Jenkins dispatch |
| `src/app/api/runs/[id]/jenkins/route.ts` | Jenkins queue/build polling |
| `src/app/api/settings/test-jenkins/route.ts` | Jenkins connection test |
| `src/lib/jenkins.ts` | Jenkins REST client |
| `src/lib/settings-store.ts` | Typed settings and secret masking |
| `src/lib/data-store.ts` | JSON state models and persistence |
| `src/agent/runner.mjs` | Native execution |
| `ops/jenkins-cd/` | Kubernetes CD setup |

Runtime state lives in:

```text
data/repos.json
data/pipelines.json
data/runs.json
data/deployments.json
data/environments.json
data/incidents.json
data/oncall.json
data/settings.json
data/users.json
```

Treat `data/` as state, not source code. Back it up before repair.

Validation commands:

```bash
node --check src/agent/runner.mjs
npm run build
```

The production build is the authoritative compile/type validation. The existing Next.js middleware deprecation warning is non-fatal.

---

## Final Mental Model

```text
Gitea (source + GitOps) --webhook--> VynCICD (control plane: trigger, track, report)
                                        |-- Native      --> VynCICD runner --> Registry --> Kubernetes
                                        |-- Jenkinsfile --> Jenkins        --> Registry --> Kubernetes
                                        \-- Argo CD     --> Argo CD <-- Gitea GitOps repo --> Kubernetes
```

Operating principles:

1. Keep execution ownership clear: one engine (native, Jenkins, or Argo CD) per pipeline.
2. Keep host identities separate: `<SSH_USER>`, `vyncicd`, `labcicd`, and `jenkins`.
3. Use least-privilege Kubernetes ServiceAccounts.
4. Use hard resource limits for test environments.
5. Build images for the actual node architecture.
6. Never expose secrets in source, logs, screenshots, or chat.
7. Build before restart and verify the live result after every change.
8. Test CD in a dedicated namespace before considering production.

---

## Part of the VynOps Suite

| Product | Purpose | Repo |
|---|---|---|
| **VynOps** | Kubernetes operations platform | [vynops/VynOps](https://github.com/vynops/VynOps) |
| **VynAI** | Ollama fleet manager and AI gateway | [vynops/VynAI](https://github.com/vynops/VynAI) |
| **VynCost** | Cloud cost visibility | [vynops/VynCost](https://github.com/vynops/VynCost) |
| **VynDB** | Database operations | [vynops/VynDB](https://github.com/vynops/VynDB) |
| **VynDC** | Data center management | [vynops/VynDC](https://github.com/vynops/VynDC) |
| **VynCICD** | CI/CD pipeline management | [vynops/VynCICD](https://github.com/vynops/VynCICD) |
| **VynHana** | SAP HANA Database management | [vynops/VynHana](https://github.com/vynops/VynHana) |
| **VynSAP** | SAP ERP management | [vynops/VynSAP](https://github.com/vynops/VynSAP) |

---

## License

MIT — see [LICENSE](LICENSE)

---
