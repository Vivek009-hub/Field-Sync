-- Development/Test Rollback Script for 004_phase7_attachments.sql
BEGIN;

DROP INDEX IF EXISTS attachments_orphan_scan_idx;
DROP INDEX IF EXISTS attachments_initiated_op_id_uk;

ALTER TABLE attachments
    DROP COLUMN IF EXISTS updated_at,
    DROP COLUMN IF EXISTS verified_checksum_sha256,
    DROP COLUMN IF EXISTS verified_size,
    DROP COLUMN IF EXISTS failure_reason,
    DROP COLUMN IF EXISTS initiated_operation_id,
    DROP COLUMN IF EXISTS storage_provider;

DELETE FROM schema_migrations
WHERE filename = '004_phase7_attachments.sql';

COMMIT;
