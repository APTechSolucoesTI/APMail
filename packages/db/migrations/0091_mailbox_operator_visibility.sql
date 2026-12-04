-- Operator ticket visibility becomes a per-mailbox policy:
--   all            - operators see every ticket allowed by their mailbox/folder access;
--   own            - only tickets assigned to them (and active invitations);
--   own_unassigned - their tickets plus tickets without a responsible user.
-- Mailbox admins and supervisors are never restricted by it.
ALTER TABLE mailboxes
  ADD COLUMN operator_visibility text NOT NULL DEFAULT 'all'
    CHECK (operator_visibility IN ('all', 'own', 'own_unassigned'));
COMMENT ON COLUMN mailboxes.operator_visibility IS 'Ticket visibility of mailbox operators: all, own, own_unassigned. Admins/supervisors see all.';

-- Preserve companies that had "Operadores da caixa só podem ver seus tickets" enabled.
UPDATE mailboxes b SET operator_visibility = 'own'
FROM tenants t
WHERE t.id = b.tenant_id AND coalesce((t.settings->>'restrict_operators_to_assigned')::boolean, false);
