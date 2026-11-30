-- Keep the postgres superuser's password equal to POSTGRES_PASSWORD, which
-- compose fills from .env (MIND_DB_PASSWORD for mind-db, APL_DB_PASSWORD for
-- apl-db).
--
-- Why: Postgres reads POSTGRES_PASSWORD only when it initialises an empty
-- volume. On a volume that already exists, a changed .env (or an upgrade from
-- the old literal passwords) would leave the old password in the database and
-- lock every service out. `agentic up` runs this inside each database container
-- over the local socket, where the image asks for no password. The value never
-- leaves the container: psql reads it from the container's own environment.
--
-- The password reaches neither the server log nor psql's error output, as in
-- mind-db-roles.sql.
\set ON_ERROR_STOP on
\set VERBOSITY terse
\set SHOW_CONTEXT never
SET client_min_messages = warning;
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_error_statement = panic;
SET pg_stat_statements.track_utility = off;
-- An unset POSTGRES_PASSWORD leaves :'pw' unexpanded, which is a syntax error:
-- the script stops rather than set an empty password.
\getenv pw POSTGRES_PASSWORD
ALTER ROLE postgres PASSWORD :'pw';
