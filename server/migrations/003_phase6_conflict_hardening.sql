-- FieldSync Phase 6: Conflict Uniqueness & Resolution Idempotency Hardening

-- Guarantee at most one conflict record per conflicted client operationId
CREATE UNIQUE INDEX IF NOT EXISTS conflicts_operation_id_uk
    ON conflicts (operation_id);

-- Track stable resolution operation ID for idempotent conflict resolution
ALTER TABLE conflicts
    ADD COLUMN IF NOT EXISTS resolution_operation_id UUID NULL;

CREATE UNIQUE INDEX IF NOT EXISTS conflicts_resolution_op_id_uk
    ON conflicts (resolution_operation_id)
    WHERE resolution_operation_id IS NOT NULL;
