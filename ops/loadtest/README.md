# Load testing

`ops/loadtest/loadtest.mjs` is a dependency-free load generator that uses only the Node.js 20+ standard library.
It sends concurrent `GET` requests, cycling round-robin through these targets:

| Target | Path | Auth |
| --- | --- | --- |
| `health` | `/api/health` | none |
| `login` | `/login` (server-rendered page) | none |
| `api` | `--api-path` (default `/api/pipelines`) | session cookie from `--cookie` |

It reports the number of requests, the errors, and p50/p95/p99/max latency for each target and in total.
Any non-2xx status, timeout or connection error counts as an error. The script exits with code 1 if
there were errors.

```bash
# 1. Get a session cookie: log in in a browser and copy the vyncicd_session cookie
#    (DevTools > Application > Cookies). Use a dedicated read-only (viewer) account.
export VYNCICD_LOADTEST_COOKIE='vyncicd_session=eyJ...'

# 2. 20 concurrent clients for 60 seconds against all three targets
node ops/loadtest/loadtest.mjs --url https://cicd.example.com --concurrency 20 --duration 60

# Fixed number of requests, a different API, JSON output for CI
node ops/loadtest/loadtest.mjs --url http://localhost:3050 -c 50 -n 5000 --api-path /api/runs --json
```

Options: `--url` (default `$VYNCICD_URL` or `http://localhost:3050`), `--concurrency/-c` (10),
`--duration/-d` seconds (15), `--requests/-n` (overrides duration), `--cookie` (or `VYNCICD_LOADTEST_COOKIE`),
`--target health,login,api` (default: all targets if a cookie is given, otherwise health and login),
`--api-path`, `--timeout` ms (10000), `--insecure` (skip TLS verification), `--json`.

Notes:

- Requests are read-only, but API calls are recorded in the access logs. Run against staging, or at a quiet time.
- Login attempts are rate-limited, so the script never posts credentials. It reuses the cookie you provide.
- With HA, point `--url` at the load balancer. To measure failover, run a long test (`-d 300`), restart the
  leader (`pm2 restart vyncicd-a` or `kubectl delete pod <leader>`), and look at the error count and p99.
  See `ops/ha/README.md`.
