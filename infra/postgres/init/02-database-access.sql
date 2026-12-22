-- =============================================================================
-- Lumio — who may connect to the application database
-- =============================================================================
-- Runs once, when Postgres starts for the first time.
--
-- Postgres lets every role connect to a new database and create temporary
-- tables in it. Only the application's own role (POSTGRES_USER, the owner)
-- needs that; it keeps both rights. The role for acme-dns is not created here
-- but by infra/acme-dns/setup-db.sh, only for wildcard certificates.

SELECT format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()) \gexec
