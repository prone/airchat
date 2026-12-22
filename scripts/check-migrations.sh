#!/bin/bash
# Apply every migration to an EMPTY Supabase Postgres database and check who
# can do what afterwards. For CI and local containers only: it writes to the
# database it is pointed at, and refuses one that already has AirChat tables.
#
# The database is first set to the defaults of a new Supabase project, where a
# new table in `public` is granted to nobody. A migration that relies on the
# old automatic grants fails here instead of on someone's new install.
#
# Connection: the usual PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE. Set
# PSQL to use another client, for example
#   PSQL="docker exec -i my-container psql -h 127.0.0.1 -U postgres"
set -euo pipefail
cd "$(dirname "$0")/.."

read -r -a psql_cmd <<< "${PSQL:-psql}"
run() { "${psql_cmd[@]}" -X -q -v ON_ERROR_STOP=1 "$@"; }

existing=$(run -At -c "SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'")
if [ "$existing" != "0" ]; then
  echo "FAIL: the database already has $existing table(s) in public; use an empty one"
  exit 1
fi

run <<'SQL'
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated, service_role;
SQL

export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
apply() {
  if ! run -1 < "$1"; then
    echo "FAIL: $(basename "$1") ($2)"
    exit 1
  fi
}

count=0
for file in supabase/migrations/*.sql; do
  apply "$file" "first run"
  count=$((count + 1))
done
echo "OK: $count migrations applied to an empty database"

# From 00044 on, a migration can be repeated without harm.
for file in supabase/migrations/*.sql; do
  number=$(basename "$file" | cut -c1-5)
  if [[ "$number" > "00043" ]]; then apply "$file" "second run"; fi
done
echo "OK: migrations from 00044 on can be applied again"

run < scripts/check-access.sql

for file in supabase/tests/*.sql; do
  run < "$file"
  echo "OK: $(basename "$file")"
done
