# Backup and restore

`backup.mjs` archives the whole `data/` directory (JSON stores, audit log, `secrets.json` and `secrets.key`) as `vyncicd-data-<UTC>.tar.gz`. Each archive holds a SHA-256 manifest, and a `.sha256` file sits next to it. Archives contain the secrets encryption key, so store them as privately as the server itself. Archives are written with mode 600 in a mode-700 directory.

Run these commands from the app directory (`/home/vyncicd/vyncicd`) as the `vyncicd` user:

```bash
node ops/backup/backup.mjs backup --out /home/vyncicd/backups --keep 14
node ops/backup/backup.mjs verify --archive /home/vyncicd/backups/vyncicd-data-<stamp>.tar.gz

# Restore: stop the app first; the current data/ is kept as data.pre-restore-<stamp>
pm2 stop vyncicd vyncicd-runner
node ops/backup/backup.mjs restore --archive /home/vyncicd/backups/vyncicd-data-<stamp>.tar.gz --yes
pm2 start vyncicd vyncicd-runner
```

Restore checks the archive checksum and every file hash before it touches `data/`. If any check fails, nothing is changed.

**PostgreSQL mode.** When `VYNCICD_DATABASE_URL` is set, `backup` exports every collection in a single consistent (REPEATABLE READ, read-only) transaction and adds `data/secrets.key` to the archive. Use `--files` to archive `data/` as-is instead. To restore a database backup:

1. Run `restore`. It puts the files back in `data/`.
2. Run `node ops/postgres/pg-tool.mjs import --data ./data`, then `verify --data ./data`.
3. Start the app.

Nightly cron for the `vyncicd` user (`crontab -e`). The cron job loads `.env.local` (stripping Windows line endings) so that database mode is used:

```cron
15 2 * * * /bin/bash -c 'cd /home/vyncicd/vyncicd && set -a && . <(tr -d "\r" < .env.local) && set +a && node ops/backup/backup.mjs backup --out /home/vyncicd/backups --keep 14' >> /home/vyncicd/backups/backup.log 2>&1
```

Copy archives off the server regularly. A backup kept only on the same disk does not protect against losing that disk.
