-- FieldSync Phase 2: Extended Domain Schema, Versioning, History, and Commit-Safe Change Feed
-- Extends Phase 1 tables forward without dropping or recreating existing tables.

-- 1. Minimal equipment label field on jobs (optional, non-breaking)
ALTER TABLE jobs
    ADD COLUMN IF NOT EXISTS equipment_name VARCHAR(200) NULL;

-- 2. Job checklist items (per-item versioning + tombstone)
CREATE TABLE IF NOT EXISTS job_checklist_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL REFERENCES jobs(id),
    description TEXT NOT NULL CHECK (char_length(trim(description)) > 0),
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_completed BOOLEAN NOT NULL DEFAULT false,
    completed_by UUID NULL REFERENCES users(id),
    completed_at TIMESTAMPTZ NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS job_checklist_items_job_order_idx
    ON job_checklist_items (job_id, sort_order)
    WHERE deleted_at IS NULL;

-- 3. Append-only inspection notes
CREATE TABLE IF NOT EXISTS notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL REFERENCES jobs(id),
    author_id UUID NOT NULL REFERENCES users(id),
    body TEXT NOT NULL CHECK (char_length(trim(body)) > 0),
    client_note_id UUID NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS notes_client_note_id_uk
    ON notes (client_note_id)
    WHERE client_note_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS notes_job_created_idx
    ON notes (job_id, created_at)
    WHERE deleted_at IS NULL;

-- 4. Operations receipt / idempotency log
CREATE TABLE IF NOT EXISTS operations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operation_id UUID NOT NULL UNIQUE,
    user_id UUID NOT NULL REFERENCES users(id),
    device_id VARCHAR(128) NOT NULL CHECK (char_length(trim(device_id)) > 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    entity_type VARCHAR(32) NOT NULL CHECK (entity_type IN ('job', 'checklist_item', 'note', 'attachment', 'job_assignment')),
    entity_id UUID NOT NULL,
    job_id UUID NULL REFERENCES jobs(id),
    operation_type VARCHAR(64) NOT NULL CHECK (char_length(trim(operation_type)) > 0),
    payload JSONB NOT NULL,
    payload_hash VARCHAR(64) NOT NULL,
    base_version INTEGER NOT NULL CHECK (base_version >= 0),
    result_version INTEGER NULL CHECK (result_version >= 1),
    predecessor_operation_id UUID NULL,
    status VARCHAR(32) NOT NULL CHECK (status IN ('APPLIED', 'CONFLICT', 'REJECTED_PERMANENT')),
    outcome_payload JSONB NOT NULL,
    client_created_at TIMESTAMPTZ NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS operations_entity_idx
    ON operations (entity_type, entity_id, processed_at);

CREATE INDEX IF NOT EXISTS operations_user_processed_idx
    ON operations (user_id, processed_at);

-- Link audit_logs.operation_id to operations.operation_id when present
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'audit_logs_operation_id_fk'
    ) THEN
        ALTER TABLE audit_logs
            ADD CONSTRAINT audit_logs_operation_id_fk
            FOREIGN KEY (operation_id) REFERENCES operations(operation_id);
    END IF;
END $$;

-- 5. Conflicts (base/server/incoming values, reason, resolution, resolver)
CREATE TABLE IF NOT EXISTS conflicts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type VARCHAR(32) NOT NULL CHECK (entity_type IN ('job', 'checklist_item', 'note', 'attachment', 'job_assignment')),
    entity_id UUID NOT NULL,
    job_id UUID NULL REFERENCES jobs(id),
    operation_id UUID NOT NULL REFERENCES operations(operation_id),
    server_version INTEGER NOT NULL CHECK (server_version >= 1),
    incoming_version INTEGER NOT NULL CHECK (incoming_version >= 0),
    conflict_type VARCHAR(48) NOT NULL CHECK (
        conflict_type IN (
            'SAME_FIELD_CONFLICT',
            'STATE_TRANSITION_CONFLICT',
            'ASSIGNMENT_CONFLICT',
            'DELETE_CONFLICT',
            'STALE_BASE_VERSION',
            'PREDECESSOR_CONFLICT'
        )
    ),
    field_name VARCHAR(64) NULL,
    reason TEXT NOT NULL CHECK (char_length(trim(reason)) > 0),
    base_data JSONB NULL,
    server_data JSONB NOT NULL,
    incoming_data JSONB NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'UNDER_REVIEW', 'RESOLVED')),
    resolved_by UUID NULL REFERENCES users(id),
    resolution_action VARCHAR(32) NULL CHECK (
        resolution_action IS NULL OR resolution_action IN ('ACCEPT_SERVER', 'ACCEPT_INCOMING', 'MERGE_SELECTED', 'MANUAL_OVERRIDE')
    ),
    resolution_data JSONB NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS conflicts_status_entity_idx
    ON conflicts (status, entity_type, entity_id);

CREATE INDEX IF NOT EXISTS conflicts_job_status_idx
    ON conflicts (job_id, status);

-- 6. Attachments metadata (binary bytes live in object storage)
CREATE TABLE IF NOT EXISTS attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL REFERENCES jobs(id),
    uploaded_by UUID NOT NULL REFERENCES users(id),
    operation_id UUID NULL REFERENCES operations(operation_id),
    file_name VARCHAR(255) NOT NULL,
    storage_key VARCHAR(512) NOT NULL UNIQUE,
    mime_type VARCHAR(128) NOT NULL,
    file_size BIGINT NOT NULL CHECK (file_size >= 0),
    checksum_sha256 VARCHAR(64) NOT NULL,
    upload_status VARCHAR(24) NOT NULL DEFAULT 'PENDING_UPLOAD' CHECK (
        upload_status IN ('PENDING_UPLOAD', 'UPLOADING', 'UPLOAD_FAILED', 'VERIFIED')
    ),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    verified_at TIMESTAMPTZ NULL,
    deleted_at TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS attachments_operation_id_uk
    ON attachments (operation_id)
    WHERE operation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS attachments_job_status_idx
    ON attachments (job_id, upload_status)
    WHERE deleted_at IS NULL;

-- 7. Field-change history (proves non-overlapping edits across versions)
CREATE TABLE IF NOT EXISTS field_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type VARCHAR(32) NOT NULL CHECK (entity_type IN ('job', 'checklist_item', 'note', 'attachment', 'job_assignment')),
    entity_id UUID NOT NULL,
    field_name VARCHAR(64) NOT NULL,
    from_version INTEGER NOT NULL CHECK (from_version >= 0),
    to_version INTEGER NOT NULL CHECK (to_version >= 1 AND to_version > from_version),
    old_value JSONB NULL,
    new_value JSONB NULL,
    changed_by UUID NOT NULL REFERENCES users(id),
    operation_id UUID NULL REFERENCES operations(operation_id),
    changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS field_history_lookup_idx
    ON field_history (entity_type, entity_id, to_version, field_name);

-- 8. Commit-safe serialized cursor state & retention watermark
CREATE TABLE IF NOT EXISTS sync_cursor_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    min_retained_seq BIGINT NOT NULL DEFAULT 0 CHECK (min_retained_seq >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO sync_cursor_state (id, last_seq, min_retained_seq)
VALUES (1, 0, 0)
ON CONFLICT (id) DO NOTHING;

-- 9. Commit-ordered change feed (with scoped access revocation)
CREATE TABLE IF NOT EXISTS change_feed (
    seq BIGINT PRIMARY KEY,
    entity_type VARCHAR(32) NOT NULL CHECK (entity_type IN ('job', 'checklist_item', 'note', 'attachment', 'job_assignment')),
    entity_id UUID NOT NULL,
    job_id UUID NOT NULL REFERENCES jobs(id),
    change_type VARCHAR(24) NOT NULL CHECK (change_type IN ('UPSERT', 'TOMBSTONE', 'ACCESS_REVOKED')),
    new_version INTEGER NOT NULL CHECK (new_version >= 1),
    target_user_id UUID NULL REFERENCES users(id),
    source_operation_id UUID NULL REFERENCES operations(operation_id),
    committed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS change_feed_job_seq_idx
    ON change_feed (job_id, seq);

CREATE INDEX IF NOT EXISTS change_feed_target_user_seq_idx
    ON change_feed (target_user_id, seq)
    WHERE target_user_id IS NOT NULL;
