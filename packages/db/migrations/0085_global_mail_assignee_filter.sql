ALTER TABLE tenant_members
  ADD COLUMN global_mail_assignee_filter text
    CHECK (global_mail_assignee_filter IN ('me', 'any'));
