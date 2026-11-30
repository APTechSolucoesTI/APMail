ALTER TABLE user_preferences
  ALTER COLUMN mail_summary_enabled SET DEFAULT true,
  ALTER COLUMN mail_group_by_domain SET DEFAULT true;
