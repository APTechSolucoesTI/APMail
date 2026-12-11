-- External contact sources (11/12/2026): a system of record (first: Curciol) pushes its people through the
-- integration API. One row links an APMail contact to one external record. The contact itself stays in
-- contacts/contact_emails, so search, resolution and history keep working unchanged.
--   emails, phones: values the integration currently manages on the contact. Values outside these lists were
--           typed in APMail and are never removed by the integration.
--   payload_hash: normalized payload last applied; an identical push is a no-op (idempotency).
-- Removing the link (external record deleted) keeps the contact as a regular, editable contact.
CREATE TABLE contact_external_links (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  source text NOT NULL CHECK (source ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  source_label text NOT NULL CHECK (length(btrim(source_label)) BETWEEN 1 AND 60),
  external_id text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 100),
  emails text[] NOT NULL DEFAULT '{}',
  phones text[] NOT NULL DEFAULT '{}',
  payload_hash text NOT NULL CHECK (length(payload_hash) = 64),
  token_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, contact_id),
  UNIQUE (tenant_id, source, external_id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, token_id) REFERENCES integration_api_tokens(tenant_id, id) ON DELETE SET NULL (token_id)
);
COMMENT ON TABLE contact_external_links IS 'Contact mirrored from an external system of record; see 0094_contact_external_links.sql';
COMMENT ON COLUMN contact_external_links.emails IS 'Addresses managed by the integration; other addresses of the contact were typed in APMail';
COMMENT ON COLUMN contact_external_links.phones IS 'Phone numbers (E.164) managed by the integration';
