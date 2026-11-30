ALTER TABLE mailboxes DROP CONSTRAINT mailboxes_box_type_check;
ALTER TABLE mailboxes
  ADD COLUMN transport_destination_id uuid,
  ADD CONSTRAINT mailboxes_box_type_check CHECK (box_type IN ('individual', 'global', 'transport'));

ALTER TABLE mailboxes
  ADD COLUMN transport_eligible boolean GENERATED ALWAYS AS
    (box_type <> 'transport' AND receiving_protocol = 'pop3' AND deleted_at IS NULL) STORED,
  ADD COLUMN transport_active_destination_id uuid GENERATED ALWAYS AS
    (CASE WHEN deleted_at IS NULL THEN transport_destination_id END) STORED,
  ADD COLUMN transport_target_required boolean GENERATED ALWAYS AS (true) STORED,
  ADD CONSTRAINT mailboxes_transport_configuration CHECK (
    (box_type = 'transport' AND receiving_protocol = 'pop3'
      AND transport_destination_id IS NOT NULL AND transport_destination_id <> id)
    OR (box_type <> 'transport' AND transport_destination_id IS NULL)
  ),
  ADD CONSTRAINT mailboxes_transport_eligibility UNIQUE (tenant_id, id, transport_eligible);

ALTER TABLE mailboxes ADD CONSTRAINT mailboxes_transport_destination_fk
  FOREIGN KEY (tenant_id, transport_active_destination_id, transport_target_required)
  REFERENCES mailboxes(tenant_id, id, transport_eligible);
CREATE INDEX mailboxes_transport_destination ON mailboxes(tenant_id, transport_active_destination_id)
  WHERE transport_active_destination_id IS NOT NULL;

ALTER TABLE messages ADD COLUMN transport_origin_address text;

CREATE TABLE pop3_receipts (
  tenant_id uuid NOT NULL,
  mailbox_id uuid NOT NULL,
  uidl text NOT NULL,
  PRIMARY KEY (tenant_id, mailbox_id, uidl),
  FOREIGN KEY (mailbox_id, tenant_id) REFERENCES mailboxes(id, tenant_id) ON DELETE CASCADE
);
