# PostgreSQL foundation (Phase 2)

VynCICD still stores all of its data in `data/*.json`. This tool sets up a PostgreSQL database and shows that the current data copies into it without loss. That is the first step towards switching the app to PostgreSQL.

- `migrate` applies the versioned DDL in `pg-tool.mjs`, recording each step in `vyncicd_schema_versions`.
- `import` replaces every collection in a single transaction. Each `data/<name>.json` file becomes the collection `<name>` in `vyncicd_documents` (stored as JSONB, keeping its original order). `secrets.key` is never imported.
- `verify` compares the row counts and a key-order-independent SHA-256 digest for each collection. It exits with code 1 if any collection differs.

```bash
export VYNCICD_DATABASE_URL='postgres://vyncicd:<password>@127.0.0.1:5432/vyncicd'
node ops/postgres/pg-tool.mjs migrate
node ops/postgres/pg-tool.mjs import --data ./data
node ops/postgres/pg-tool.mjs verify --data ./data
```

Never edit a DDL step once it has been applied. Make changes by adding a new step with a higher version number.
