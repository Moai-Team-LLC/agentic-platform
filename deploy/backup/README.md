# Database backups

`agentic-db-backup` takes a logical backup of the platform's two Postgres
databases once a day: `mind-db` (AgenticMind beliefs, materials, tokens) and
`apl-db` (APL traces). `agentic-db-backup.timer` runs it at 10:00 UTC.

Each run writes one directory, `/var/backups/agentic/<UTC stamp>/`:

| file | what |
|---|---|
| `mind-<stamp>.dump`, `apl-<stamp>.dump` | `pg_dump -Fc` of the `postgres` database |
| `mind-globals-<stamp>.sql`, `apl-globals-<stamp>.sql` | `pg_dumpall --globals-only --no-role-passwords`: roles and their attributes, no passwords |
| `SHA256SUMS` | checksums of everything above |

The set is assembled under `.incoming-<stamp>/` and renamed into place only after
`pg_restore -l` has read every dump back and found table data in it, so a
`<stamp>/` directory is always complete. Sets older than 14 days are removed,
and only after a new set has landed: a run that fails never shortens the history.
The journal carries one `backup ok: …` or `backup FAILED: …` line per run.

The dumps hold everything the databases hold, token hashes included. The
directory is `0700 root`; keep any copy just as closed.

## Install on the host

```bash
install -m 0755 deploy/backup/agentic-db-backup /usr/local/sbin/agentic-db-backup
install -m 0644 deploy/backup/agentic-db-backup.service deploy/backup/agentic-db-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now agentic-db-backup.timer
systemctl start agentic-db-backup.service    # first set now, not tomorrow
journalctl -u agentic-db-backup.service -o short-iso | grep -E 'backup (ok|FAILED)'
```

`BACKUP_DIR`, `KEEP_DAYS` and `COMPOSE_PROJECT` override the defaults
(`/var/backups/agentic`, `14`, `agentic-platform`).

## Off-site copy

A copy on the same disk does not survive the disk. Pull the sets from another
machine and verify them against the host's own checksums:

```bash
rsync -a --include='/2*Z/' --include='/2*Z/*' --exclude='*' <host>:/var/backups/agentic/ <dest>/
( cd <dest>/<stamp> && shasum -a 256 -c SHA256SUMS )
```

The pulling side is also where staleness is noticed: if the newest set there is
more than a day and a half old, either the timer or the pull has stopped.

## Restore `mind-db`

Checked on 2026-11-30 against a throwaway container of the same image: every
table came back with the live row count, and `pg_restore --exit-on-error` exited 0.

```bash
psql -U postgres -d postgres < mind-globals-<stamp>.sql      # "already exists" lines are expected
createdb -U postgres <target>
pg_restore -U postgres -d <target> --no-owner --exit-on-error mind-<stamp>.dump
```

Without the globals step the restore stops at the first `GRANT` to the app
role. Role passwords are not in the backup; set them again from the deploy
`.env` before the services connect.

## Restore `apl-db`

Every table, each timescale chunk included, restores with its live row count.
`timescaledb_post_restore()` then refuses: the catalog records timescaledb
2.27.1 while the extension in the image is 2.29.1. A procedure that finishes
cleanly is not written yet. The APL data is traces, so this is a known gap,
not an emergency.
