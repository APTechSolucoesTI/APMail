-- Optional consult-only root: the whole archive hierarchy stays under this local folder,
-- without merging into the mailbox's official Inbox/Sent/Trash folders.
ALTER TABLE mail_archive_imports
  ADD COLUMN target_folder text
    CHECK (target_folder IS NULL OR (length(target_folder) BETWEEN 1 AND 100 AND target_folder !~ '[/\]'));
