import { hasAccess, profileAllowsMailbox } from '@apmail/shared';
import type { Kysely } from 'kysely';
import type { DB } from '@apmail/db';
import { can, canDelegate, type MailboxPerm, type MailboxRole } from '@apmail/shared';
import { requireTenant, notFound, forbidden, ApiError, type RequestContext } from './context.js';
export async function getMailboxRole(
  ctx: RequestContext,
  db: Kysely<DB>,
  id: string,
): Promise<MailboxRole | null> {
  const c = requireTenant(ctx);
  if (
    (c.accessRestricted ?? !!c.accessProfileId) &&
    !hasAccess({ role: c.tenantRole, access_permissions: c.accessPermissions }, 'mail') &&
    !hasAccess({ role: c.tenantRole, access_permissions: c.accessPermissions }, 'mailboxes.manage')
  )
    return null;
  if (c.mailboxRoles.has(id)) return c.mailboxRoles.get(id) ?? null;
  const mailbox = await db
    .selectFrom('mailboxes')
    .select('id')
    .where('id', '=', id)
    .where('tenant_id', '=', c.tenantId)
    .where('box_type', '<>', 'transport')
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  let role: MailboxRole | null = null;
  if (mailbox) {
    role =
      (
        await db
          .selectFrom('mailbox_members')
          .select('role')
          .where('tenant_id', '=', c.tenantId)
          .where('mailbox_id', '=', id)
          .where('user_id', '=', c.userId)
          .executeTakeFirst()
      )?.role ?? null;
  }
  c.mailboxRoles.set(id, role);
  return role;
}
/** Configuration metadata is distinct from permission to read a mailbox's messages. */
export async function requireMailboxExists(ctx: RequestContext, db: Kysely<DB>, id: string) {
  const c = requireTenant(ctx);
  const box = await db
    .selectFrom('mailboxes')
    .select('id')
    .where('tenant_id', '=', c.tenantId)
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!box) throw notFound();
}
export async function requireMailboxPerm(
  ctx: RequestContext,
  db: Kysely<DB>,
  id: string,
  perm: MailboxPerm,
) {
  if (ctx.accessRestricted ?? !!ctx.accessProfileId) {
    if (
      !profileAllowsMailbox(
        { role: ctx.tenantRole, access_permissions: ctx.accessPermissions },
        perm,
      )
    )
      throw forbidden();
  }
  const role = await getMailboxRole(ctx, db, id);
  if (!role) throw notFound();
  if (!can(role, perm) && !canDelegate(ctx.tenantRole, ctx.capabilities, perm)) throw forbidden();
  if (
    perm === 'send' &&
    (
      await db
        .selectFrom('mailboxes')
        .select('receiving_protocol')
        .where('id', '=', id)
        .where('tenant_id', '=', ctx.tenantId!)
        .executeTakeFirst()
    )?.receiving_protocol === 'local'
  )
    throw new ApiError(
      403,
      'local_mailbox',
      'Caixas de arquivo não enviam e-mails. Use uma caixa conectada a SMTP.',
    );
  return role;
}
