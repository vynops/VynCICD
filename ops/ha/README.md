# High availability (active/passive)

VynCICD keeps every collection in memory and writes to PostgreSQL as the **only writer**
(`src/lib/doc-store.ts`). Two instances writing at the same time would overwrite each other's changes, so HA is
**active/passive**: one leader serves and the standbys wait. Active/active is not supported.

## How it works

1. With `VYNCICD_DATABASE_URL` set and `VYNCICD_HA=1`, each instance opens a dedicated PostgreSQL connection
   (`application_name = vyncicd-ha:<instance id>`, TCP keepalive on) and tries `pg_try_advisory_lock(1450798659)`.
2. Until it gets the lock, the instance is a **standby**. It has not loaded any data, runs no background
   workers (scheduler, incident worker, artifact pruner, notifications, commit status), and answers every
   request, including `GET /api/health`, with `503 {"status":"standby","role":"standby","leader":{...}}`.
3. The lock holder is the **leader**. It hydrates fresh from the database, starts the workers, and then
   `/api/health` returns `200` with `ha: {role:"leader", instanceId, since}`.
4. A standby retries every `VYNCICD_HA_RETRY_MS` (default 5000 ms). When the leader process dies, its
   session ends and PostgreSQL releases the lock, so a standby takes over and loads the latest committed state.
5. **Fencing.** The leader re-checks its lock every `VYNCICD_HA_HEARTBEAT_MS` (default 5000 ms). If the lock
   connection errors or closes, or the heartbeat fails or times out, the leader immediately stops serving
   (503 `role: fenced`), refuses further writes and exits with code 1. PM2, systemd or Kubernetes then
   restarts it as a standby. Every storage flush also checks, inside the write transaction, that the lock
   is still held by the leader's session. This prevents split brain even if the heartbeat has not fired yet.
   Writes that were not yet flushed when the leader was fenced or crashed are lost. Flushes are batched in
   short intervals, the same durability as a single-instance crash.

| Variable | Default | Meaning |
| --- | --- | --- |
| `VYNCICD_HA` | unset | `1` enables leader election (requires `VYNCICD_DATABASE_URL`). Without it, behaviour is unchanged. |
| `VYNCICD_INSTANCE_ID` | `<hostname>-<pid>` | Name shown in health output and in `pg_stat_activity`. |
| `VYNCICD_HA_RETRY_MS` | `5000` | How often a standby retries the lock. |
| `VYNCICD_HA_HEARTBEAT_MS` | `5000` | How often the leader checks that it still holds the lock. |

All instances must share the same `VYNCICD_SECRET`, `RUNNER_SECRET`, `VYNCICD_ENCRYPTION_KEY`/`data/secrets.key`
and database, and must see the same artifact directory (`VYNCICD_ARTIFACT_DIR` on shared storage such as NFS)
when they run on different hosts. Point runners and webhooks at the load balancer, not at an instance.
On Kubernetes, use the Helm chart's `ha.enabled` (see `deploy/helm/README.md`).

## PM2: two instances on one host

Use **fork mode** with two separate apps, never `exec_mode: cluster` (a cluster shares one port across
workers, so standby workers would receive traffic).

```js
// ecosystem.config.js
module.exports = {
  apps: ['a', 'b'].map((id, i) => ({
    name: `vyncicd-${id}`,
    script: 'node_modules/next/dist/bin/next',
    args: `start -p ${3050 + i}`,
    cwd: '/opt/vyncicd',
    exec_mode: 'fork',
    autorestart: true,          // a fenced leader exits(1) and comes back as a standby
    env: { NODE_ENV: 'production', VYNCICD_HA: '1', VYNCICD_INSTANCE_ID: `vyncicd-${id}` },
  })),
}
```

```bash
set -a; . <(tr -d '\r' < .env.local); set +a   # VYNCICD_DATABASE_URL and secrets
pm2 start ecosystem.config.js --update-env && pm2 save
curl -s localhost:3050/api/health; curl -s localhost:3051/api/health   # one 200 leader, one 503 standby
```

For **two hosts**, run one app per host (same port), with the same `.env.local`, the same `data/secrets.key`
and shared artifact storage.

## Load balancer

Route to whichever instance passes `/api/health`. Standbys return 503, so they are marked down.

### nginx

Open-source nginx has no active health checks. Use passive failover: try the next upstream on 503 or an
error.

```nginx
upstream vyncicd {
    server 10.0.0.11:3050 max_fails=1 fail_timeout=5s;
    server 10.0.0.12:3050 max_fails=1 fail_timeout=5s;
}
server {
    listen 443 ssl;
    server_name cicd.example.com;
    client_max_body_size 512m;                     # artifact uploads from runners
    location / {
        proxy_pass http://vyncicd;
        proxy_next_upstream error timeout http_503 non_idempotent;
        proxy_next_upstream_tries 2;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 300s;
    }
}
```

`non_idempotent` is safe here because a standby rejects requests in middleware before handling them.
NGINX Plus users can add `health_check uri=/api/health;` instead.

### HAProxy

```haproxy
backend vyncicd
    option httpchk GET /api/health
    http-check expect status 200
    default-server inter 2s fall 2 rise 2
    server a 10.0.0.11:3050 check
    server b 10.0.0.12:3050 check
```

## Operations

- Who is leader: `curl -s https://cicd.example.com/api/health | jq .ha` (on a standby, the 503 body names the
  leader), or in SQL:
  `SELECT a.application_name, a.client_addr FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.locktype='advisory' AND l.objid=1450798659 AND l.granted;`
- Planned failover: `pm2 restart vyncicd-a` (on the leader). A standby takes over within `VYNCICD_HA_RETRY_MS`.
- Upgrades: deploy the new build to all instances, then restart the standbys first and the leader last.
  Schema migrations run when the new leader starts.
- PostgreSQL itself must be highly available (managed service, or Patroni). After a database failover, the
  leader's lock connection breaks, so it is fenced and exits, and the first instance to reconnect becomes leader.
- Load test the setup with `ops/loadtest/loadtest.mjs` (see `ops/loadtest/README.md`).
