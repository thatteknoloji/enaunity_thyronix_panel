# STOKSUZX Shared Catalog Activation — Owner Approval Runbook

Status: **prepared in an isolated feature worktree; not deployed and not connected to ENA production data**.

## Approval gates

This runbook requires a separate, explicit approval before any ENA host, source database, SSH, systemd, or STOKSUZX runtime configuration change. Approval must identify the ENA source release, exact database path, migration window, backup destination, STOKSUZX tunnel destination, and the maximum source-read test (30 products). This runbook does not authorize publication, product import, price/stock use, or media copying.

Do not begin until the Redis/security incident is contained or the owner explicitly accepts the remaining risk, source CPU/load and storage headroom are reviewed, the active SQLite database and `-wal`/`-shm` files are identified, and a consistent recoverable backup or an owner-approved filesystem snapshot is available. Never use an immutable SQLite URI against a live WAL database. The worker requires the live DB, WAL and SHM files to be readable without granting the worker write access; do not chmod/chown production data as a shortcut.

## 1. Isolated worker artifact

The worker is an independent Node process using the already implemented strict `node:sqlite` read-only handle, the existing HMAC request gate, bounded page reads and generic errors. It binds only `127.0.0.1`; it rejects all other configured bind addresses. A proposed service unit is in `deploy/shared-catalog-worker.service.example`. The DB paths in that example are placeholders and must be replaced only after a read-only source audit.

Build in the reviewed ENA feature release:

```sh
pnpm install --frozen-lockfile
pnpm run catalog:worker:build
node --check dist/shared-catalog-worker/scripts/shared-catalog-worker.js
node --check dist/shared-catalog-worker/scripts/backfill-stoksuzx-catalog-search.js
```

Expected source feature branch: `codex/stoksuzx-shared-catalog-api`. Verify the reviewed commit and clean worktree before release; do not deploy `main` or an unreviewed working tree.

## 2. ENA host worker provision (after approval only)

First verify the actual source DB path, DB/WAL/SHM ownership and modes, current process identity, and that the low-privilege account can read all three files without write permission. If that cannot be proven using existing permissions, stop and return for a separate owner decision; do not change file permissions. Verify `127.0.0.1:14691` is unused and the source host firewall has no inbound rule for it.

Provision the service identity and owner-only configuration file:

```sh
getent passwd ena-catalog-ro || sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin ena-catalog-ro
sudo install -d -o root -g root -m 0700 /etc/ena-shared-catalog
sudo install -o root -g root -m 0600 /dev/null /etc/ena-shared-catalog/worker.env
```

Create a random service key directly into the protected environment file using an approved secret manager. Do not echo it, put it in shell arguments, or print it in command output. Set `STOKSUZX_CATALOG_KEY_ID`, `STOKSUZX_CATALOG_SECRET` (at least 32 random bytes encoded as hex), and the verified absolute `STOKSUZX_SHARED_CATALOG_DB_PATH`. The same HMAC secret is provisioned independently into the STOKSUZX server secret store. No credentials belong in Git.

Keep these three worker variables out of the public ENA Next.js service environment. In particular, do not set `STOKSUZX_SHARED_CATALOG_DB_PATH` or the service secret on the externally reachable application process; otherwise its existing HMAC routes may also become active on the public listener. The standalone worker receives them only through its root-owned 0600 environment file.

Install the reviewed unit only after substituting the exact database, WAL and SHM paths and validating systemd support for its resource/IP filters:

```sh
sudo install -o root -g root -m 0644 deploy/shared-catalog-worker.service.example /etc/systemd/system/ena-stoksuzx-catalog.service
sudo systemd-analyze verify /etc/systemd/system/ena-stoksuzx-catalog.service
sudo systemctl daemon-reload
```

Do not start the service until the migration and bounded search backfill gates below are separately approved. On start, check `systemctl status ena-stoksuzx-catalog`, `ss -lntp '( sport = :14691 )'` (must show loopback only), and `journalctl -u ena-stoksuzx-catalog --since '-5 minutes'` (must contain no secret, query, product data or file path). Confirm host firewall still has no public 14691 rule.

## 3. Migration preflight, backup and apply

The reviewed additive migration is `prisma/migrations/20261212010000_stoksuzx_shared_catalog_read_index/migration.sql`; reviewed SHA-256: `740f0cc6b07129ae3c3f0cf1e347ee8834a6a649d2d899b27a021aa74df33fdb`. It adds four indexes, an FTS5 virtual table, one checkpoint table and three triggers. It does not copy product/media rows, but SQLite index creation can consume CPU, I/O, temporary space and hold a writer lock. This migration is **not applied to ENA production**.

Before approval, inspect migration status and stop unless the only pending migration is exactly `20261212010000_stoksuzx_shared_catalog_read_index`:

```sh
pnpm exec prisma migrate status --schema=prisma/schema.prisma
```

`prisma migrate deploy` can apply every pending migration, so run it only if the status output proves that this is the sole pending migration and the source owner has approved the exact release and time window. Create a consistent SQLite backup using the SQLite online backup facility or an owner-approved filesystem snapshot. This is a temporary physical database backup, not a second catalog; it requires explicit acceptance of backup storage, retention and data-handling. Verify backup integrity before migration and preserve the original backup read-only.

```sh
sqlite3 -bail -cmd '.timeout 5000' "$ENA_DB" ".backup '$ENA_BACKUP'"
sqlite3 -readonly "$ENA_BACKUP" 'PRAGMA quick_check;'
pnpm exec prisma migrate deploy --schema=prisma/schema.prisma
pnpm exec prisma migrate status --schema=prisma/schema.prisma
```

Prerequisites: `ENA_DB` and `ENA_BACKUP` must be set only in the approved operator shell to their verified absolute paths; backup must be outside the source DB directory, mode 0600, and on storage with sufficient headroom. The commands above are a template, not an instruction to run now. Stop on any output other than `ok`, a migration error, unexpected pending migration, lock contention, load spike, or unapproved database identity.

Rollback: stop the worker; keep the source DB and WAL/SHM untouched. Prefer restore from the verified consistent backup only in a separately approved recovery window. Restoring replaces the whole SQLite catalog and may discard writes made after the backup; first preserve those later writes and reconcile them. Do not delete individual indexes/triggers as an improvised rollback. Do not use `rm`, `VACUUM`, `VACUUM INTO`, or destructive Prisma reset commands.

## 4. Bounded FTS backfill

Backfill defaults to read-only dry-run. It accepts a regular database file, reports the rowid query plan and next bounded page, and does not count-scan the complete catalog. Apply mode has a hard 10,000-product per-run ceiling, 25–250 batch size, mandatory explicit cap, 40 ms minimum inter-batch delay, 1–300 second runtime limit, per-batch transactions, and a resumable rowid checkpoint. Production apply additionally requires an owner-controlled environment gate, a separate backup file and interactive typed confirmation. Each run writes only the FTS projection and checkpoint state.

After migration, first run dry-run:

```sh
node dist/shared-catalog-worker/scripts/backfill-stoksuzx-catalog-search.js --database-path="$ENA_DB" --environment=production --batch-size=25 --max-products=250 --delay-ms=1000 --max-runtime-seconds=60
```

Only after separate migration/backfill approval, use an authorized one-time writer identity, a verified backup and a low-load window:

```sh
STOKSUZX_CATALOG_BACKFILL_APPROVED=YES node dist/shared-catalog-worker/scripts/backfill-stoksuzx-catalog-search.js --database-path="$ENA_DB" --environment=production --apply --max-products=250 --batch-size=25 --delay-ms=1000 --max-runtime-seconds=60 --backup-path="$ENA_BACKUP"
```

The process must be attached to an operator TTY so the exact phrase `APPLY SHARED CATALOG INDEX TO PRODUCTION` can be typed. Run another bounded batch only after reviewing load, disk, WAL growth, logs and checkpoint output. Stop immediately if source host load, I/O wait, memory pressure, write latency or application errors exceed the owner-approved threshold. Never launch a full backfill in one command.

## 5. Restricted SSH tunnel and STOKSUZX connection

The worker is local-only on the ENA host. Do not publish its port. Prefer a dedicated, noninteractive tunnel identity with no shell or PTY, no agent/X11 forwarding, `AllowTcpForwarding local`, and `PermitOpen 127.0.0.1:14691`. Apply an `sshd` Match block only after separate owner approval and `sshd -t`; preserve a copy of the existing SSH configuration and rollback by restoring that file and reloading SSH only in an approved window. Do not reuse a human `ena-production` SSH key for an always-on application tunnel.

Run the tunnel from the authorized STOKSUZX host and bind locally only:

```sh
ssh -N -T -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:14691:127.0.0.1:14691 stoksuzx-catalog-tunnel@<verified-ena-host>
```

The SSH account/key, `PermitOpen`, verified host key, tunnel supervisor and destination host are mandatory preconditions. The STOKSUZX environment uses `ENA_CATALOG_API_URL=http://127.0.0.1:14691`, `ENA_CATALOG_API_TRANSPORT=ssh-tunnel`, a dedicated key ID and the matching HMAC secret. The STOKSUZX client accepts production HTTP only for loopback when this explicit transport mode is selected; any non-loopback HTTP is rejected. Store secrets only in the existing server secret manager. Do not enable the configuration on owner port 14600 or any runtime before acceptance approval.

Verify tunnel process ownership, local loopback listener, HMAC health, categories, bounded product list, one product detail and bounded variants. Use only the owner-authorized maximum of 30 actual source products after the source health gates clear. Then confirm query counts, source elapsed times, CPU/load before/after, and no changes to STOKSUZX catalog/media table counts. Search needs the FTS checkpoint complete. The existing STOKSUZX provider remains fail-closed for sales and does not expose ENA media references as browser URLs.

Rollback: disable the STOKSUZX ENA provider configuration, stop only the dedicated tunnel, stop the catalog worker, and confirm the STOKSUZX native catalog remains available. Do not delete source data, local pilot rows, worker unit files, SSH credentials or source media. Credential revocation and `sshd` config rollback are separate explicit steps.

## 6. Verified isolated checks

- `catalog:worker:build` and repository typecheck pass.
- Node test runner: HMAC gate 3/3 and read-only SQLite/index-query tests 1/1 pass.
- The compiled loopback worker was tested against the three-product/three-variant synthetic staging SQLite fixture: signed health, categories, product list, detail, variant page, unauthorized 401, page-size 400; DB and WAL/SHM file names, sizes, mtimes and SHA-256 values unchanged.
- Backfill dry-run reported the indexed rowid plan. Two explicit small fixture apply batches resumed from rowid 2 and completed at rowid 3; final synthetic FTS row count was three.
- No real ENA row was queried, no production migration/backfill, SSH change, unit install/start, key provisioning, or STOKSUZX runtime configuration occurred.

Owner approval gate: **live worker, migration/backfill, dedicated tunnel, and the 30-product real-source acceptance are all pending**.
