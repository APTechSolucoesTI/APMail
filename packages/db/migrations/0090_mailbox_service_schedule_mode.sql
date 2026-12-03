-- Service hours become a per-mailbox policy:
--   global: only the company's service hours (tenants.settings.service_schedule);
--   user:   the responsible user's own hours, falling back to the company hours.
-- The SLA limit itself stays as configured; only the calendar used to count it changes.
ALTER TABLE mailboxes
  ADD COLUMN sla_schedule_mode text NOT NULL DEFAULT 'global'
    CHECK (sla_schedule_mode IN ('global', 'user'));
COMMENT ON COLUMN mailboxes.sla_schedule_mode IS 'SLA calendar: global = company service hours; user = responsible user hours with company fallback.';

-- Existing mailboxes keep today's per-user calculation; admins switch shared ones to global.
UPDATE mailboxes SET sla_schedule_mode = 'user';

-- One central rule for every SLA consumer (lists, counters, dashboards, thread view).
-- It never depends on who is viewing: only on the mailbox policy and the responsible user.
CREATE OR REPLACE FUNCTION sla_schedules(p_tenant uuid, p_mailbox uuid, p_user uuid)
RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH box AS (
    SELECT b.sla_schedule_mode AS mode,
           CASE WHEN b.box_type = 'individual' THEN b.owner_user_id END AS owner
    FROM mailboxes b WHERE b.id = p_mailbox AND b.tenant_id = p_tenant
  ), company AS (
    SELECT t.settings->'service_schedule' AS schedule FROM tenants t
    WHERE t.id = p_tenant AND coalesce((t.settings->'service_schedule'->>'enabled')::boolean, false)
  ), responsible AS (
    SELECT m.access_schedule AS schedule FROM tenant_members m
    WHERE m.tenant_id = p_tenant
      AND m.user_id = coalesce(p_user, (SELECT owner FROM box))
      AND coalesce((m.access_schedule->>'enabled')::boolean, false)
  ), members AS (
    SELECT jsonb_agg(m.access_schedule) AS schedules FROM mailbox_members mm
    JOIN tenant_members m ON m.tenant_id = mm.tenant_id AND m.user_id = mm.user_id
    WHERE mm.tenant_id = p_tenant AND mm.mailbox_id = p_mailbox AND m.status = 'active'
      AND coalesce((m.access_schedule->>'enabled')::boolean, false)
  )
  SELECT CASE
    -- Global: company hours only; no company hours configured means continuous time.
    WHEN coalesce((SELECT mode FROM box), 'global') = 'global' THEN
      coalesce((SELECT jsonb_build_array(schedule) FROM company), '[]'::jsonb)
    -- Per user: responsible (assignee or individual owner) -> company hours ->
    -- hours of anyone working the mailbox -> continuous time.
    ELSE coalesce(
      (SELECT jsonb_build_array(schedule) FROM responsible),
      (SELECT jsonb_build_array(schedule) FROM company),
      (SELECT schedules FROM members),
      '[]'::jsonb)
  END
$$;
