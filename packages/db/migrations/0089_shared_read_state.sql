-- Read state belongs to the conversation inside its mailbox, shared by everyone with access.
-- thread_user_state keeps only personal preferences (pin); its last_read_at is no longer read.
ALTER TABLE threads ADD COLUMN last_read_at timestamptz;
COMMENT ON COLUMN threads.last_read_at IS 'Shared read marker of the mailbox conversation; inbound newer than it is unread for every user.';

-- Read by anyone before the change stays read for everyone.
UPDATE threads t SET last_read_at = s.read_at
FROM (
  SELECT thread_id, max(last_read_at) AS read_at FROM thread_user_state
  WHERE last_read_at IS NOT NULL GROUP BY thread_id
) s
WHERE s.thread_id = t.id;
