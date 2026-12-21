# Backup and restore

TackUI stores workspace data, conversations, encrypted credentials, and
Mission metadata in app Postgres. AgentOS stores builder components, model and
tool catalog settings, and knowledge documents and vectors in its own
Postgres. The private artifact bucket holds the bytes referenced by the app
database. Restore all three from the same recovery point.

## Take a coordinated backup

1. Quiesce writes across the app, Mission worker, and AgentOS. Let active
   cycles and streams settle, then stop the processes or take coordinated
   snapshots while writes are paused. A Postgres dump is consistent within
   one database. The other database and the object store can still change
   between snapshots while the services are running.
2. Dump each complete database. Use `pg_dump` and `pg_restore` from the same
   PostgreSQL major version as the restore server for a same-version
   recovery. With Compose, the tools in the database images match the
   running servers. The local drill reproduced an incompatible
   `SET transaction_timeout` when PostgreSQL 18 tools targeted PostgreSQL
   16. The PostgreSQL 16 tools restored both databases successfully.
   [PostgreSQL backup documentation](https://www.postgresql.org/docs/16/app-pgdump.html#PG-DUMP-NOTES)
3. Export the private artifact objects, preserving object keys and recording
   checksums. Back up deployment configuration and secrets separately in
   your secret store. Preserve `DB_ENCRYPTION_KEY` so the app and worker can
   decrypt stored credentials. Preserve `BETTER_AUTH_SECRET` to keep existing
   sessions valid and keep the corresponding AgentOS and Mission callback
   secrets aligned across services.

The commands below assume matching database clients on `PATH`, connection
strings for the two source databases, and credentials supplied separately
through the environment or a PostgreSQL password file. The dumps contain
workspace data. Store them in a private directory.

```sh
umask 077
pg_dump --format=custom --no-owner --file=tackui.dump "$SOURCE_APP_DB"
pg_dump --format=custom --no-owner --file=agentos.dump "$SOURCE_AGENTOS_DB"
```

## Restore to an isolated stack

1. Provision two fresh databases, with the same Postgres extensions available
   on the targets, including `vector` for AgentOS. Provision a fresh private
   artifact bucket. Keep the target app, AgentOS, and worker stopped until
   the restore is complete.
2. Run the database restores and import the artifact objects into the new
   bucket with their original keys. Compare the restored bytes with the
   backup checksums.

   ```sh
   pg_restore --exit-on-error --no-owner --dbname="$TARGET_APP_DB" tackui.dump
   pg_restore --exit-on-error --no-owner --dbname="$TARGET_AGENTOS_DB" agentos.dump
   ```

3. Point the isolated services at the restored databases and bucket. Use
   local fixtures or sandbox providers for a rehearsal. Keep live webhooks,
   scheduled work, and external writes paused until you have checked what
   the restored database may replay. For a SaaS recovery, reconcile Stripe
   subscriptions and open Checkout sessions against the restored rows before
   reopening paid purchases. Stripe can have accepted payments after the
   backup was taken. [Checkout recovery procedure](./saas-mode.md#deploy-and-recover-checkout-tracking)
4. Start AgentOS, then the app with its boot migrations. Sign in, reopen a
   conversation, run a builder agent using a restored credential, and check
   its knowledge attachment and document. Download a known Mission artifact
   as its owner and compare the checksum. Start the worker in the isolated
   stack and confirm a new test Mission can run and save an artifact.
