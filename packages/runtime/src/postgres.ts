/**
 * The PostgreSQL a deployed app can have beside it (`database: postgres` in a
 * deploy step): which image, where it keeps its data, and how its users are
 * set up. The major a database gets is `NEW_POSTGRES_MAJOR`, and it keeps the
 * one it was made with.
 */

export function postgresImage(major: number): string {
  return `postgres:${major}-alpine`;
}

/**
 * Where the image keeps its data, which is where the volume goes. From 18 the
 * official image keeps it in a folder named after the major version, under
 * `/var/lib/postgresql`, and declares that as its volume; a volume on the old
 * `/var/lib/postgresql/data` would be ignored and the data lost with the
 * container.
 */
export function postgresDataPath(major: number): string {
  return major >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data";
}

/**
 * Creates the users and databases, and settles who may do what: `app_owner`
 * owns the tables and is what migrations use; `app_user` is what the app
 * connects as, and can read and write rows but never create, change or drop a
 * table. Safe to run every time the container starts: everything is created
 * only if missing, and the grants say the same thing again. Passwords arrive
 * in the environment (`OWNER_PASSWORD`, `APP_PASSWORD`), never in the script
 * or on a command line.
 */
export function postgresSetupScript(databases: readonly string[]): string {
  for (const name of databases) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Not a database name: ${name}`);
  }
  const create = databases
    .map(
      (name) =>
        `SELECT 'CREATE DATABASE ${name} OWNER app_owner' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${name}')\\gexec`,
    )
    .join("\n");
  return `set -eu
psql -v ON_ERROR_STOP=1 -X -q -U postgres -d postgres -v owner_pw="$OWNER_PASSWORD" -v app_pw="$APP_PASSWORD" <<'SQL'
SELECT 'CREATE ROLE app_owner' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_owner')\\gexec
SELECT 'CREATE ROLE app_user' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user')\\gexec
SELECT format('ALTER ROLE app_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', :'owner_pw')\\gexec
SELECT format('ALTER ROLE app_user WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', :'app_pw')\\gexec
${create}
SQL
for db in ${databases.join(" ")}; do
psql -v ON_ERROR_STOP=1 -X -q -U postgres -d "$db" <<'SQL'
SELECT format('ALTER DATABASE %I OWNER TO app_owner', current_database())\\gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database())\\gexec
SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO app_user', current_database())\\gexec
ALTER SCHEMA public OWNER TO app_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT USAGE ON SCHEMAS TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLES TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO app_user;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO app_user;
SQL
done
`;
}
