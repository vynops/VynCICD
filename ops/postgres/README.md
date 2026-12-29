# PostgreSQL storage

VynCICD stores its data either in `data/*.json` (the default) or in PostgreSQL.
To use PostgreSQL, set `VYNCICD_DATABASE_URL` in `.env.local`.

## How the database store works

- The app loads every collection into memory when it starts (`src/lib/doc-store.ts`).
- Writes are saved asynchronously, one transaction per flush, and only for documents that changed.
- If a flush fails, it is retried every 2 seconds. `/api/health` shows `storage.backend`, `pendingWrites` and `healthy`.
- `data/secrets.key` always stays on disk and is never stored in the database.
- The database must be written by a single app process (PM2 fork mode with one instance). For failover, run a standby with `VYNCICD_HA=1`: see `ops/ha/README.md`.
- If the database is empty, the app will not start, because that usually means the URL is wrong. To start with an empty database anyway, set `VYNCICD_DATABASE_ALLOW_EMPTY=1`.
- `VYNCICD_RUN_RETENTION` sets how many runs are kept. The default is 500 and the minimum is 50.

## Tool commands

- `migrate` applies the versioned DDL, recording each step in `vyncicd_schema_versions`. The app runs the same steps when it starts.
- `import --data DIR` replaces every collection in a single transaction. Each `<name>.json` or `.jsonl` file becomes one collection.
- `verify --data DIR` compares the row counts and a SHA-256 digest for each collection. It exits with code 1 if any collection differs.
- `export --data DIR` writes the collections back out as files (mode 600). Use it for rollback.

## Switching from files to the database

```bash
node ops/backup/backup.mjs backup --files      # take a file backup first
pm2 stop vyncicd
set -a; . <(tr -d '\r' < .env.local); set +a     # loads VYNCICD_DATABASE_URL
node ops/postgres/pg-tool.mjs migrate
node ops/postgres/pg-tool.mjs import --data ./data
node ops/postgres/pg-tool.mjs verify --data ./data
pm2 start vyncicd --update-env
```

## Rollback

1. Run `pg-tool export --data ./data`.
2. Remove `VYNCICD_DATABASE_URL` from `.env.local`.
3. Restart the app.

Never edit a DDL step once it has been applied. Make changes by adding a new step with a higher version number. Also keep `DDL_STEPS` in `src/lib/doc-store.ts` the same as the steps in this tool (a test checks this).
