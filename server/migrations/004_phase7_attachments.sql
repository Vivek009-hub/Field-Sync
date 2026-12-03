-- FieldSync Phase 7: Reliable Attachment Metadata, Reconciliation, and Provider Tracking

ALTER TABLE attachments
    ADD COLUMN IF NOT EXISTS storage_provider VARCHAR(32) NOT NULL DEFAULT 'local',
    ADD COLUMN IF NOT EXISTS initiated_operation_id UUID NULL,
    ADD COLUMN IF NOT EXISTS failure_reason TEXT NULL,
    ADD COLUMN IF NOT EXISTS verified_size BIGINT NULL,
    ADD COLUMN IF NOT EXISTS verified_checksum_sha256 VARCHAR(64) NULL,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS attachments_initiated_op_id_uk
    ON attachments (initiated_operation_id)
    WHERE initiated_operation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS attachments_orphan_scan_idx
    ON attachments (upload_status, updated_at)
    WHERE deleted_at IS NULL;
