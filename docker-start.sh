#!/bin/sh
# Container start: apply new migrations, then serve.
#
# DATABASE_URL may be given whole, or built here from the libpq variables
# (PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE). The second form lets a host
# such as ECS pass a shared database login straight from its secret store, with
# the database name set separately, so no copy of the login is ever stored.
# DATABASE_SSLMODE, when set, is added as ?sslmode=... (for example no-verify).
set -e

if [ -z "${DATABASE_URL}" ] && [ -n "${PGHOST}" ]; then
  DATABASE_URL="$(node -e '
    const e = process.env;
    const u = new URL("postgres://placeholder");
    u.hostname = e.PGHOST;
    u.port = e.PGPORT || "5432";
    u.username = encodeURIComponent(e.PGUSER || "");
    u.password = encodeURIComponent(e.PGPASSWORD || "");
    u.pathname = "/" + (e.PGDATABASE || "signudoc");
    if (e.DATABASE_SSLMODE) u.searchParams.set("sslmode", e.DATABASE_SSLMODE);
    process.stdout.write(u.toString());
  ')"
  export DATABASE_URL
fi

node db/migrate.mjs
exec npx next start -H 0.0.0.0 -p "${PORT}"
