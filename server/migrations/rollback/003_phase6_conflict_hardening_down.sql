-- Development/Test Rollback Script for 003_phase6_conflict_hardening.sql
BEGIN;

DROP INDEX IF EXISTS conflicts_resolution_op_id_uk;
ALTER TABLE conflicts DROP COLUMN IF EXISTS resolution_operation_id;
DROP INDEX IF EXISTS conflicts_operation_id_uk;

DELETE FROM schema_migrations
WHERE filename = '003_phase6_conflict_hardening.sql';

COMMIT;
