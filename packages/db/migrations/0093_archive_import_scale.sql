-- Large-scale mail imports (100 GB+ migrations).
--
-- 1. Incremental storage quota counters.
--    storage_quota_usage() used to rescan every storage asset of the tenant. Each imported
--    message called it several times (admission, triggers, growth measurement), so a
--    tenant with 300k files spent ~3 s per call and imports slowed down with every message.
--    Counters keep the same attribution rules (logical payloads + physical files counted
--    once per hard link, shared files belong to nobody) and are maintained by triggers.
--    storage_quota_usage_exact() keeps the full recomputation; the nightly full metering
--    run rebuilds the counters from it to absorb any drift.
CREATE TABLE storage_quota_counters (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Mailbox owner of the bytes; the zero UUID holds tenant-scoped bytes.
  mailbox_key uuid NOT NULL,
  bytes bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, mailbox_key)
);
COMMENT ON TABLE storage_quota_counters IS 'Incremental storage quota usage per tenant/mailbox (zero UUID = tenant scope). Rebuilt nightly from storage_quota_usage_exact.';

CREATE FUNCTION storage_quota_counter_add(p_tenant uuid, p_box uuid, p_bytes bigint)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO storage_quota_counters(tenant_id, mailbox_key, bytes)
  SELECT p_tenant, coalesce(p_box, '00000000-0000-0000-0000-000000000000'::uuid), p_bytes
  WHERE p_tenant IS NOT NULL AND coalesce(p_bytes, 0) <> 0
  ON CONFLICT (tenant_id, mailbox_key)
  DO UPDATE SET bytes = storage_quota_counters.bytes + excluded.bytes
$$;

CREATE FUNCTION storage_quota_payload_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND new.tenant_id IS NOT DISTINCT FROM old.tenant_id
     AND new.mailbox_id IS NOT DISTINCT FROM old.mailbox_id THEN
    PERFORM storage_quota_counter_add(new.tenant_id, new.mailbox_id,
      (new.body_bytes + new.metadata_bytes) - (old.body_bytes + old.metadata_bytes));
    RETURN NULL;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM storage_quota_counter_add(old.tenant_id, old.mailbox_id,
      -(old.body_bytes + old.metadata_bytes));
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM storage_quota_counter_add(new.tenant_id, new.mailbox_id,
      new.body_bytes + new.metadata_bytes);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER storage_quota_payload_count
  AFTER INSERT OR UPDATE OR DELETE ON storage_logical_payloads
  FOR EACH ROW EXECUTE FUNCTION storage_quota_payload_count();

-- Attribution of one physical file group (same rule as storage_quota_files), optionally
-- excluding the row being changed and including its previous version.
CREATE FUNCTION storage_quota_group_share(
  p_physical text, p_id uuid, p_exclude uuid, p_include boolean,
  p_scope text, p_tenant uuid, p_box uuid, p_bytes bigint, p_state text,
  OUT tenant_id uuid, OUT mailbox_id uuid, OUT bytes bigint)
LANGUAGE sql STABLE AS $$
  -- Separate branches keep both lookups indexed (physical_key, primary key).
  WITH s AS (
    SELECT a.scope, a.tenant_id, a.mailbox_id, a.present_bytes FROM storage_assets a
    WHERE p_physical IS NOT NULL AND a.physical_key = p_physical
      AND (p_exclude IS NULL OR a.id <> p_exclude)
      AND a.present_bytes IS NOT NULL AND a.state IN ('present', 'unreadable')
    UNION ALL
    SELECT a.scope, a.tenant_id, a.mailbox_id, a.present_bytes FROM storage_assets a
    WHERE p_physical IS NULL AND a.id = p_id AND a.physical_key IS NULL
      AND (p_exclude IS NULL OR a.id <> p_exclude)
      AND a.present_bytes IS NOT NULL AND a.state IN ('present', 'unreadable')
    UNION ALL
    SELECT p_scope, p_tenant, p_box, p_bytes
    WHERE p_include AND p_bytes IS NOT NULL AND p_state IN ('present', 'unreadable')
  )
  SELECT CASE WHEN count(DISTINCT s.tenant_id) = 1 AND NOT bool_or(s.scope = 'platform')
              THEN min(s.tenant_id::text)::uuid END,
         CASE WHEN count(DISTINCT s.tenant_id) = 1 AND count(DISTINCT s.mailbox_id) = 1
                   AND bool_and(s.scope = 'mailbox') THEN min(s.mailbox_id::text)::uuid END,
         max(s.present_bytes)::bigint
  FROM s
$$;

-- Statement-level: one statement may change several rows of the same physical group
-- (hard links), so deltas are computed from the transition tables as a whole.
CREATE FUNCTION storage_quota_assets_apply() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  v_old text := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN 'old_rows'
                     ELSE '(SELECT * FROM storage_assets WHERE false)' END;
  v_new text := CASE WHEN TG_OP IN ('UPDATE', 'INSERT') THEN 'new_rows'
                     ELSE '(SELECT * FROM storage_assets WHERE false)' END;
BEGIN
  EXECUTE format($q$
    WITH o AS (SELECT * FROM %1$s), n AS (SELECT * FROM %2$s),
    changed AS (
      SELECT coalesce(o.id, n.id) AS id FROM o FULL JOIN n ON n.id = o.id
      WHERE o.id IS NULL OR n.id IS NULL
         OR (o.physical_key, o.present_bytes, o.state, o.tenant_id, o.mailbox_id, o.scope)
            IS DISTINCT FROM (n.physical_key, n.present_bytes, n.state, n.tenant_id, n.mailbox_id, n.scope)
    ),
    touched AS (
      SELECT physical_key, id FROM o WHERE id IN (SELECT id FROM changed)
      UNION ALL
      SELECT physical_key, id FROM n WHERE id IN (SELECT id FROM changed)
    ),
    groups AS (
      SELECT DISTINCT physical_key AS pk, CASE WHEN physical_key IS NULL THEN id END AS gid FROM touched
    ),
    cur AS (
      SELECT g.pk, g.gid, a.id, a.scope, a.tenant_id, a.mailbox_id, a.present_bytes, a.state
      FROM groups g JOIN storage_assets a ON g.pk IS NOT NULL AND a.physical_key = g.pk
      UNION ALL
      SELECT g.pk, g.gid, a.id, a.scope, a.tenant_id, a.mailbox_id, a.present_bytes, a.state
      FROM groups g JOIN storage_assets a ON g.pk IS NULL AND a.id = g.gid AND a.physical_key IS NULL
    ),
    prev AS (
      SELECT pk, gid, scope, tenant_id, mailbox_id, present_bytes, state
      FROM cur WHERE id NOT IN (SELECT id FROM n)
      UNION ALL
      SELECT g.pk, g.gid, x.scope, x.tenant_id, x.mailbox_id, x.present_bytes, x.state
      FROM groups g JOIN o x ON g.pk IS NOT NULL AND x.physical_key = g.pk
      UNION ALL
      SELECT g.pk, g.gid, x.scope, x.tenant_id, x.mailbox_id, x.present_bytes, x.state
      FROM groups g JOIN o x ON g.pk IS NULL AND x.id = g.gid AND x.physical_key IS NULL
    ),
    attr AS (
      SELECT 1 AS sign,
        CASE WHEN count(DISTINCT tenant_id) = 1 AND NOT bool_or(scope = 'platform')
             THEN min(tenant_id::text)::uuid END AS t,
        CASE WHEN count(DISTINCT tenant_id) = 1 AND count(DISTINCT mailbox_id) = 1
                  AND bool_and(scope = 'mailbox') THEN min(mailbox_id::text)::uuid END AS b,
        max(present_bytes)::bigint AS bytes
      FROM cur WHERE present_bytes IS NOT NULL AND state IN ('present', 'unreadable')
      GROUP BY pk, gid
      UNION ALL
      SELECT -1,
        CASE WHEN count(DISTINCT tenant_id) = 1 AND NOT bool_or(scope = 'platform')
             THEN min(tenant_id::text)::uuid END,
        CASE WHEN count(DISTINCT tenant_id) = 1 AND count(DISTINCT mailbox_id) = 1
                  AND bool_and(scope = 'mailbox') THEN min(mailbox_id::text)::uuid END,
        max(present_bytes)::bigint
      FROM prev WHERE present_bytes IS NOT NULL AND state IN ('present', 'unreadable')
      GROUP BY pk, gid
    )
    INSERT INTO storage_quota_counters(tenant_id, mailbox_key, bytes)
    SELECT t, coalesce(b, '00000000-0000-0000-0000-000000000000'::uuid), sum(sign * bytes)
    FROM attr WHERE t IS NOT NULL
    GROUP BY 1, 2 HAVING sum(sign * bytes) <> 0 ORDER BY 1, 2
    ON CONFLICT (tenant_id, mailbox_key)
    DO UPDATE SET bytes = storage_quota_counters.bytes + excluded.bytes
  $q$, v_old, v_new);
  RETURN NULL;
END $fn$;
CREATE TRIGGER storage_quota_assets_insert AFTER INSERT ON storage_assets
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION storage_quota_assets_apply();
CREATE TRIGGER storage_quota_assets_update AFTER UPDATE ON storage_assets
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION storage_quota_assets_apply();
CREATE TRIGGER storage_quota_assets_delete AFTER DELETE ON storage_assets
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION storage_quota_assets_apply();

ALTER FUNCTION storage_quota_usage(uuid, uuid) RENAME TO storage_quota_usage_exact;
COMMENT ON FUNCTION storage_quota_usage_exact(uuid, uuid) IS 'Full recomputation of quota usage; used to rebuild storage_quota_counters.';
CREATE FUNCTION storage_quota_usage(p_tenant uuid, p_box uuid DEFAULT NULL)
RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(bytes), 0)::bigint FROM storage_quota_counters
  WHERE tenant_id = p_tenant AND (p_box IS NULL OR mailbox_key = p_box)
$$;

-- Physical attribution of every file group touching the tenant (body of the exact function).
CREATE FUNCTION storage_quota_physical(p_tenant uuid)
RETURNS TABLE(tenant_id uuid, mailbox_id uuid, bytes bigint) LANGUAGE sql STABLE AS $$
  WITH candidates AS (
    SELECT DISTINCT physical_key, CASE WHEN physical_key IS NULL THEN id END AS asset_id
    FROM storage_assets
    WHERE tenant_id = p_tenant AND present_bytes IS NOT NULL AND state IN ('present', 'unreadable')
  )
  SELECT g.tenant_id, g.mailbox_id, g.bytes FROM candidates c CROSS JOIN LATERAL
    storage_quota_group_share(c.physical_key, c.asset_id, NULL, false, NULL, NULL, NULL, NULL, NULL) g
  WHERE g.tenant_id = p_tenant
$$;

CREATE FUNCTION storage_quota_counters_rebuild(p_tenant uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- Writers admit content under this lock; concurrent deltas wait for the counter rows.
  PERFORM 1 FROM tenants WHERE id = p_tenant FOR UPDATE;
  PERFORM 1 FROM storage_quota_counters WHERE tenant_id = p_tenant FOR UPDATE;
  DELETE FROM storage_quota_counters WHERE tenant_id = p_tenant;
  INSERT INTO storage_quota_counters(tenant_id, mailbox_key, bytes)
  SELECT p_tenant, k, sum(b)::bigint FROM (
    SELECT coalesce(mailbox_id, '00000000-0000-0000-0000-000000000000'::uuid) AS k,
           (body_bytes + metadata_bytes)::bigint AS b
    FROM storage_logical_payloads WHERE tenant_id = p_tenant
    UNION ALL
    SELECT coalesce(mailbox_id, '00000000-0000-0000-0000-000000000000'::uuid), bytes
    FROM storage_quota_physical(p_tenant)
  ) x GROUP BY k HAVING sum(b) <> 0;
END $$;

SELECT storage_quota_counters_rebuild(id) FROM tenants;

-- 2. Import progress, resilience and per-message failure isolation.
ALTER TABLE mail_archive_imports
  ADD COLUMN failed integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  ADD COLUMN retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  ADD COLUMN next_retry_at timestamptz,
  ADD COLUMN uploaded_at timestamptz,
  ADD COLUMN processing_started_at timestamptz,
  ADD COLUMN session_started_at timestamptz,
  ADD COLUMN session_start_cursor integer NOT NULL DEFAULT 0,
  ADD COLUMN completed_at timestamptz;
COMMENT ON COLUMN mail_archive_imports.failed IS 'Messages that could not be imported; details in mail_archive_import_errors. The cursor still advances.';
COMMENT ON COLUMN mail_archive_imports.retry_count IS 'Automatic retries since the last progress; reset whenever the cursor advances.';
COMMENT ON COLUMN mail_archive_imports.session_started_at IS 'Start of the current processing run; with session_start_cursor gives the processing rate.';
UPDATE mail_archive_imports SET uploaded_at = updated_at WHERE uploaded_bytes = size_bytes;
UPDATE mail_archive_imports SET completed_at = updated_at WHERE state = 'completed';

-- Operational counters stay writable when the tenant is at its quota.
UPDATE storage_logical_catalog SET excluded_columns = excluded_columns ||
  ARRAY['failed','retry_count','next_retry_at','uploaded_at','processing_started_at',
        'session_started_at','session_start_cursor','completed_at']
  WHERE relation_name = 'mail_archive_imports';
DROP TRIGGER storage_payload_track ON mail_archive_imports;
CREATE TRIGGER storage_payload_track AFTER INSERT OR UPDATE OR DELETE ON mail_archive_imports
  FOR EACH ROW EXECUTE FUNCTION storage_track_payload('id','metadata','mailbox_id',
  'storage_path,last_error,cursor,imported,skipped,state,updated_at,uploaded_bytes,upload_fingerprint,analyzed_messages,expanded_bytes,processed_bytes,added_storage_bytes,analyzed_at,failed,retry_count,next_retry_at,uploaded_at,processing_started_at,session_started_at,session_start_cursor,completed_at');

-- One row per message that could not be imported (no message content is stored).
CREATE TABLE mail_archive_import_errors (
  import_id uuid NOT NULL REFERENCES mail_archive_imports(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Message position (> 0); folder-level read errors use negative sequence numbers.
  item_index integer NOT NULL CHECK (item_index <> 0),
  folder text NOT NULL DEFAULT '',
  subject text NOT NULL DEFAULT '',
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (import_id, item_index)
);

-- Active imports across every mailbox of a company (global monitor).
CREATE INDEX mail_archive_imports_tenant_activity
  ON mail_archive_imports(tenant_id, updated_at DESC);

-- Antivirus top-up for bulk imports: imported files are not enqueued one by one (millions
-- of Redis jobs); the sweep walks pending files in creation order instead.
CREATE INDEX file_security_bulk_pending ON file_security(created_at, id) WHERE status = 'pending';
