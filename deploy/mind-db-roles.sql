-- Runtime login role for AgenticMind (mind-server, mind-worker).
--
-- Why: a superuser or BYPASSRLS login skips row-level security, so tenant
-- isolation would exist only on paper. agenticmind_rt is a plain login that
-- belongs to agenticmind_app (created by AgenticMind migration 0004). The
-- engine's boot guard (AGENTICMIND_REQUIRE_RLS=1, the image default) refuses to
-- start unless the runtime login looks exactly like this.
--
-- Runs on every `up` as the one-shot service mind-db-roles, after mind-migrate,
-- as the database superuser. Idempotent:
--   * creates the role if it is absent;
--   * re-asserts its attributes and its password from MIND_RT_PASSWORD, so the
--     database always matches .env;
--   * grants agenticmind_app;
--   * sets an EMPTY default tenant, so a query outside a tenant transaction fails
--     loudly (22P02) instead of silently reading tenant 0000.
--
-- The password never reaches the server log or the container log: statement and
-- error-statement logging are off for this session, utility statements are not
-- tracked, and psql reports errors tersely (no statement text, no context).
\set ON_ERROR_STOP on
\set VERBOSITY terse
\set SHOW_CONTEXT never
\pset tuples_only on
\pset format unaligned
SET client_min_messages = warning;
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_error_statement = panic;
SET pg_stat_statements.track_utility = off;

\getenv rt_password MIND_RT_PASSWORD
SELECT (length(:'rt_password') >= 32) AS rt_password_ok \gset
\if :rt_password_ok
\else
DO $$ BEGIN RAISE EXCEPTION 'MIND_RT_PASSWORD must be at least 32 characters'; END $$;
\endif

SELECT format('CREATE ROLE agenticmind_rt LOGIN PASSWORD %L', :'rt_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agenticmind_rt') \gexec
SELECT format('ALTER ROLE agenticmind_rt LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT PASSWORD %L', :'rt_password') \gexec
\unset rt_password

GRANT agenticmind_app TO agenticmind_rt;
ALTER ROLE agenticmind_rt SET app.current_tenant = '';

SELECT 'mind-db-roles: ' || r.rolname
       || ' login=' || r.rolcanlogin || ' super=' || r.rolsuper || ' bypassrls=' || r.rolbypassrls
       || ' member_of_app=' || pg_has_role(r.oid, 'agenticmind_app', 'MEMBER')
       || ' default_tenant=' || coalesce((SELECT array_to_string(s.setconfig, ',')
                                          FROM pg_db_role_setting s WHERE s.setrole = r.oid AND s.setdatabase = 0), 'unset')
FROM pg_roles r WHERE r.rolname = 'agenticmind_rt';
