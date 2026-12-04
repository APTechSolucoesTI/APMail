-- Two-way IMAP \Seen synchronization.
--   messages.imap_seen            last \Seen state known for the provider copy (NULL = unknown/not IMAP);
--   messages.seen_sync_pending_at local read/unread change still to be stored on the provider;
--   folders.highest_modseq        CONDSTORE checkpoint for incremental flag changes.
-- The conversation read marker (threads.last_read_at) stays the single shared read state.
ALTER TABLE messages
  ADD COLUMN imap_seen boolean,
  ADD COLUMN seen_sync_pending_at timestamptz;
CREATE INDEX messages_seen_sync_pending ON messages(mailbox_id, folder_id)
  WHERE seen_sync_pending_at IS NOT NULL AND deleted_at IS NULL;
ALTER TABLE folders ADD COLUMN highest_modseq text
  CHECK (highest_modseq IS NULL OR highest_modseq ~ '^[0-9]{1,20}$');
COMMENT ON COLUMN messages.imap_seen IS 'Provider \Seen flag of IMAP copies; NULL when unknown or not IMAP.';
COMMENT ON COLUMN messages.seen_sync_pending_at IS 'Local read change waiting for UID STORE on the provider; provider flags do not override it meanwhile.';
COMMENT ON COLUMN folders.highest_modseq IS 'CONDSTORE HIGHESTMODSEQ already applied for this folder.';

-- Derives the shared conversation read marker from provider flags of inbound IMAP copies:
-- every copy seen -> read up to the newest; otherwise unread from the oldest unseen one.
-- Conversations with a local change still pending keep the local state (local wins until stored).
CREATE FUNCTION apply_imap_read_state(p_tenant uuid, p_threads uuid[])
RETURNS SETOF uuid LANGUAGE sql AS $$
  WITH state AS (
    SELECT m.thread_id,
      min(m.message_at) FILTER (WHERE NOT m.imap_seen) AS first_unseen,
      max(m.message_at) FILTER (WHERE m.imap_seen) AS last_seen
    FROM messages m
    WHERE m.tenant_id = p_tenant AND m.thread_id = ANY(p_threads) AND m.deleted_at IS NULL
      AND m.direction = 'inbound' AND m.source_kind = 'imap' AND m.imap_seen IS NOT NULL
    GROUP BY m.thread_id
  ), target AS (
    SELECT s.thread_id,
      CASE WHEN s.first_unseen IS NOT NULL THEN s.first_unseen - interval '1 millisecond'
           ELSE greatest(t.last_read_at, s.last_seen) END AS read_at
    FROM state s JOIN threads t ON t.id = s.thread_id AND t.tenant_id = p_tenant
    WHERE NOT EXISTS (
      SELECT 1 FROM messages p WHERE p.thread_id = s.thread_id AND p.tenant_id = p_tenant
        AND p.seen_sync_pending_at IS NOT NULL AND p.deleted_at IS NULL)
  )
  UPDATE threads t SET last_read_at = target.read_at
  FROM target
  WHERE t.id = target.thread_id AND t.tenant_id = p_tenant
    AND t.last_read_at IS DISTINCT FROM target.read_at
  RETURNING t.id
$$;
