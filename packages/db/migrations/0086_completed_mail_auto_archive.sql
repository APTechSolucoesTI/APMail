ALTER TABLE threads ADD COLUMN auto_archived_at timestamptz;

CREATE INDEX threads_pending_auto_archive
  ON threads(tenant_id, last_inbound_at, id)
  WHERE queue_status = 'done' AND deleted_at IS NULL AND auto_archived_at IS NULL;
