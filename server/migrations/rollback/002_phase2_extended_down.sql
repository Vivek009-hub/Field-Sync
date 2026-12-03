-- Development/Test Rollback Script for 002_phase2_extended.sql
-- WARNING: Destructive on Phase 2 tables. Never execute in production where
-- forward-fix migrations are required to preserve audit and operation data.

BEGIN;

ALTER TABLE audit_logs
    DROP CONSTRAINT IF EXISTS audit_logs_operation_id_fk;

DROP TABLE IF EXISTS change_feed;
DROP TABLE IF EXISTS sync_cursor_state;
DROP TABLE IF EXISTS field_history;
DROP TABLE IF EXISTS attachments;
DROP TABLE IF EXISTS conflicts;
DROP TABLE IF EXISTS operations;
DROP TABLE IF EXISTS notes;
DROP TABLE IF EXISTS job_checklist_items;

ALTER TABLE jobs
    DROP COLUMN IF EXISTS equipment_name;

DELETE FROM schema_migrations
WHERE filename = '002_phase2_extended.sql';

COMMIT;
