-- SLA counts only the service hours of whoever had to answer the conversation.
-- Responsible: assignee -> owner of an individual mailbox -> (unassigned shared mailbox)
-- union of the members' schedules. A responsible without an enabled schedule works 24h.
-- Schedules are tenant_members.access_schedule (weekly + dated exceptions, company timezone).

CREATE FUNCTION sla_business_minutes(
  p_start timestamptz,
  p_end timestamptz,
  p_schedules jsonb,
  p_tz text,
  p_cap numeric DEFAULT NULL
) RETURNS numeric LANGUAGE plpgsql STABLE PARALLEL SAFE AS $$
DECLARE
  total numeric := 0;
  d date;
  last_d date;
  n int := 0;
  win tstzrange;
  day_ranges tstzmultirange;
BEGIN
  IF p_start IS NULL OR p_end IS NULL OR p_end <= p_start THEN RETURN 0; END IF;
  IF p_schedules IS NULL OR jsonb_typeof(p_schedules) <> 'array' OR jsonb_array_length(p_schedules) = 0 THEN
    total := extract(epoch FROM p_end - p_start) / 60;
    RETURN CASE WHEN p_cap IS NULL THEN total ELSE least(total, p_cap) END;
  END IF;
  win := tstzrange(p_start, p_end, '[)');
  d := (p_start AT TIME ZONE p_tz)::date;
  last_d := (p_end AT TIME ZONE p_tz)::date;
  -- Bounded walk: a few years of calendar days at most.
  WHILE d <= last_d AND n < 1500 LOOP
    n := n + 1;
    SELECT range_agg(
             tstzrange(
               (d + (iv->>'start')::time) AT TIME ZONE p_tz,
               CASE WHEN iv->>'end' = '24:00' THEN (d + 1)::timestamp AT TIME ZONE p_tz
                    ELSE (d + (iv->>'end')::time) AT TIME ZONE p_tz END,
               '[)'
             ) * win)
      INTO day_ranges
      FROM jsonb_array_elements(p_schedules) sch
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(
        (SELECT x->'intervals' FROM jsonb_array_elements(coalesce(sch->'exceptions', '[]'::jsonb)) x
          WHERE x->>'date' = to_char(d, 'YYYY-MM-DD') LIMIT 1),
        sch->'weekly'->(extract(dow FROM d)::int),
        '[]'::jsonb)) iv;
    IF day_ranges IS NOT NULL THEN
      total := total + coalesce((SELECT sum(extract(epoch FROM upper(r) - lower(r)) / 60) FROM unnest(day_ranges) r), 0);
    END IF;
    IF p_cap IS NOT NULL AND total >= p_cap THEN RETURN p_cap; END IF;
    d := d + 1;
  END LOOP;
  RETURN total;
END $$;

CREATE FUNCTION sla_schedules(p_tenant uuid, p_mailbox uuid, p_user uuid)
RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH responsible AS (
    SELECT coalesce(p_user, (
      SELECT b.owner_user_id FROM mailboxes b
      WHERE b.id = p_mailbox AND b.tenant_id = p_tenant AND b.box_type = 'individual'
    )) AS id
  )
  SELECT CASE
    WHEN (SELECT id FROM responsible) IS NOT NULL THEN coalesce((
      SELECT jsonb_build_array(m.access_schedule) FROM tenant_members m
      WHERE m.tenant_id = p_tenant AND m.user_id = (SELECT id FROM responsible)
        AND coalesce((m.access_schedule->>'enabled')::boolean, false)
    ), '[]'::jsonb)
    ELSE coalesce((
      SELECT jsonb_agg(m.access_schedule) FROM mailbox_members mm
      JOIN tenant_members m ON m.tenant_id = mm.tenant_id AND m.user_id = mm.user_id
      WHERE mm.tenant_id = p_tenant AND mm.mailbox_id = p_mailbox AND m.status = 'active'
        AND coalesce((m.access_schedule->>'enabled')::boolean, false)
    ), '[]'::jsonb)
  END
$$;

CREATE FUNCTION sla_limit_minutes(p_settings jsonb) RETURNS int LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce((p_settings->>'sla_first_response_minutes')::int,
                  (p_settings->>'sla_first_response_hours')::int * 60, 1440)
$$;

CREATE FUNCTION sla_elapsed_minutes(
  p_tenant uuid, p_mailbox uuid, p_user uuid, p_start timestamptz, p_end timestamptz, p_cap numeric DEFAULT NULL
) RETURNS numeric LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT sla_business_minutes(p_start, p_end, sla_schedules(p_tenant, p_mailbox, p_user),
    coalesce((SELECT t.timezone FROM tenants t WHERE t.id = p_tenant), 'America/Sao_Paulo'), p_cap)
$$;

CREATE FUNCTION sla_is_overdue(p_tenant uuid, p_mailbox uuid, p_user uuid, p_start timestamptz, p_at timestamptz DEFAULT now())
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT p_start IS NOT NULL AND p_start < p_at AND (
    SELECT sla_elapsed_minutes(p_tenant, p_mailbox, p_user, p_start, p_at, lim + 1) > lim
    FROM (SELECT sla_limit_minutes(t.settings) lim FROM tenants t WHERE t.id = p_tenant) s
  )
$$;
