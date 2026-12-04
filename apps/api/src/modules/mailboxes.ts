import { ensureMailboxDomain, mailboxOwnerEligible } from '@apmail/db';
import { isTenantAdmin, hasAccess } from '@apmail/shared';
import { MAILBOX_PERMS, can, canDelegate, profileAllowsMailbox } from '@apmail/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { sql, type Kysely } from 'kysely';
import { mailboxSchema, mailboxRoleSchema, mailboxSyncSince } from '@apmail/shared';
import {
  audit,
  auditChanges,
  writeMailboxCredential,
  readMailboxCredential,
  assertMailboxSlot,
  ensureLocalFolders,
  lockStorageTenant,
  revokeTransportMailboxAccess,
  type DB,
} from '@apmail/db';
import { assertMailboxConnection, connectionSchema } from '../lib/mailbox-probe.js';
import {
  requireTenant,
  requireTenantAdmin,
  conflict,
  type RequestContext,
} from '../authz/context.js';
import { getMailboxRole, requireMailboxPerm, requireMailboxExists } from '../authz/guards.js';
import { requireMember, setMailboxMember } from './tenants.js';
import type { Resources } from './resources.js';
// Lista explícita: nenhuma query deste módulo lê mailbox_credentials.
const publicColumns = [
  'box_type',
  'transport_destination_id',
  'queues_enabled',
  'sla_schedule_mode',
  'operator_visibility',
  'owner_user_id',
  'receiving_protocol',
  'id',
  'tenant_id',
  'name',
  'email_address',
  'aliases',
  'from_name_template',
  'append_sent_copy',
  'sync_since',
  'history_classify_days',
  'import_started_at',
  'status',
  'last_error',
  'last_synced_at',
  'connection_error_kind',
  'connection_failures',
  'connection_failed_at',
  'next_connection_attempt_at',
  'created_at',
  'updated_at',
] as const;
const serverColumns = [
  'imap_host',
  'imap_port',
  'imap_secure',
  'smtp_host',
  'smtp_port',
  'smtp_secure',
  'username',
] as const;
async function configurationAccess(ctx: RequestContext, r: Resources, id: string) {
  const c = requireConfiguration(ctx);
  await requireMailboxExists(c, r.db, id);
  if (c.accessRestricted ?? !!c.accessProfileId) await requireMailboxPerm(c, r.db, id, 'read');
}
function requireConfiguration(ctx: RequestContext) {
  return requireTenantAdmin(
    ctx,
    hasAccess(
      { role: ctx.tenantRole, access_permissions: ctx.accessPermissions },
      'mailboxes.manage',
    )
      ? 'mailboxes.manage'
      : 'users.manage',
  );
}
const configurationQuery = z.object({ configuration: z.enum(['true', 'false']).optional() });
async function validateTransport(
  db: Kysely<DB>,
  ctx: RequestContext,
  protocol: string,
  destination: string | null,
  source?: string,
) {
  if (protocol !== 'pop3') throw conflict('Caixas de transporte precisam usar POP3.');
  if (!destination || destination === source) throw conflict('Selecione outra caixa como destino.');
  const target = await db
    .selectFrom('mailboxes')
    .select('id')
    .where('tenant_id', '=', ctx.tenantId)
    .where('id', '=', destination)
    .where('transport_eligible', '=', true)
    .forShare()
    .executeTakeFirst();
  if (!target) throw conflict('Selecione uma caixa POP3 individual ou global da mesma empresa.');
  if (ctx.accessRestricted ?? !!ctx.accessProfileId)
    await requireMailboxPerm(ctx, db, destination, 'read');
}
async function details(ctx: RequestContext, r: Resources, id: string, configuration = false) {
  const c = requireTenant(ctx);
  if (configuration) await configurationAccess(c, r, id);
  const role = configuration
    ? await getMailboxRole(c, r.db, id)
    : await requireMailboxPerm(c, r.db, id, 'read');
  let q = r.db
    .selectFrom('mailboxes')
    .select(publicColumns)
    .where('tenant_id', '=', c.tenantId)
    .where('id', '=', id);
  if (isTenantAdmin(c.tenantRole)) q = q.select(serverColumns);
  const row = await q.executeTakeFirstOrThrow();
  return {
    ...row,
    transport_destination_id: configuration ? row.transport_destination_id : undefined,
    last_error: !isTenantAdmin(c.tenantRole) ? null : row.last_error,
    role,
    permissions: MAILBOX_PERMS.filter(
      (p) =>
        !!role &&
        (row.receiving_protocol !== 'local' || p !== 'send') &&
        (can(role, p) || canDelegate(c.tenantRole, c.capabilities, p)) &&
        (!(c.accessRestricted ?? !!c.accessProfileId) ||
          profileAllowsMailbox({ role: c.tenantRole, access_permissions: c.accessPermissions }, p)),
    ),
  };
}
export async function registerMailboxRoutes(app: FastifyInstance, r: Resources) {
  app.post(
    '/api/mailboxes/test-connection',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req) => {
      requireTenantAdmin(req.ctx, 'mailboxes.manage');
      return assertMailboxConnection(r.env, connectionSchema.parse(req.body));
    },
  );
  app.get('/api/mailboxes', async (req) => {
    const c = requireTenant(req.ctx);
    const configuration = configurationQuery.parse(req.query).configuration === 'true';
    if (configuration) requireConfiguration(c);
    const boxes = await r.db
      .selectFrom('mailboxes')
      .select(publicColumns)
      .where('tenant_id', '=', c.tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('name')
      .execute();
    const result = [];
    for (const box of boxes) {
      const role = await getMailboxRole(c, r.db, box.id);
      if (role || (configuration && !(c.accessRestricted ?? !!c.accessProfileId)))
        result.push({
          ...box,
          transport_destination_id: configuration ? box.transport_destination_id : undefined,
          last_error: !isTenantAdmin(c.tenantRole) ? null : box.last_error,
          role,
          permissions: MAILBOX_PERMS.filter(
            (p) =>
              !!role &&
              (box.receiving_protocol !== 'local' || p !== 'send') &&
              (can(role, p) || canDelegate(c.tenantRole, c.capabilities, p)) &&
              (!(c.accessRestricted ?? !!c.accessProfileId) ||
                profileAllowsMailbox(
                  { role: c.tenantRole, access_permissions: c.accessPermissions },
                  p,
                )),
          ),
        });
    }
    return result;
  });
  app.get('/api/mailboxes/:id', async (req) =>
    details(
      requireTenant(req.ctx),
      r,
      z.object({ id: z.uuid() }).parse(req.params).id,
      configurationQuery.parse(req.query).configuration === 'true',
    ),
  );
  app.post('/api/mailboxes', async (req, reply) => {
    const c = requireTenantAdmin(req.ctx, 'mailboxes.manage');
    const input = req.body as Record<string, unknown>;
    const b = mailboxSchema.parse(
      input?.receiving_protocol === 'local'
        ? {
            ...input,
            imap_host: 'local',
            imap_port: 993,
            imap_secure: true,
            smtp_host: 'local',
            smtp_port: 465,
            smtp_secure: true,
            username: input.email_address,
            password: crypto.randomUUID(),
            append_sent_copy: false,
          }
        : input,
    );
    if (b.box_type === 'transport') {
      if (b.members.length) throw conflict('Conceda acesso à caixa de destino do transporte.');
      b.owner_user_id = null;
    }
    for (const m of b.members) await requireMember(c, r, m.user_id);
    await assertMailboxSlot(r.db, c.tenantId);
    if (b.receiving_protocol !== 'local') await assertMailboxConnection(r.env, b);
    const { password, members, sync_days, ...data } = b;
    data.sla_schedule_mode ??= data.box_type === 'individual' ? 'user' : 'global';
    const box = await r.db.transaction().execute(async (tx) => {
      if (data.box_type === 'transport')
        await validateTransport(tx, c, data.receiving_protocol, data.transport_destination_id);
      else data.transport_destination_id = null;
      const row = await tx
        .insertInto('mailboxes')
        .values({
          ...data,
          domain_id: (
            await ensureMailboxDomain(tx, c.tenantId, data.email_address.split('@')[1]!, c.userId)
          ).id,
          tenant_id: c.tenantId,
          created_by: c.userId,
          ...(data.receiving_protocol === 'local' ? { status: 'active' as const } : {}),
          sync_since: mailboxSyncSince(sync_days),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (data.receiving_protocol !== 'local')
        await writeMailboxCredential(
          tx,
          c.tenantId,
          row.id,
          password,
          r.env.CREDENTIALS_ENCRYPTION_KEY,
        );
      if (data.receiving_protocol !== 'imap') await ensureLocalFolders(tx, c.tenantId, row.id);
      for (const m of members)
        await tx
          .insertInto('mailbox_members')
          .values({ ...m, tenant_id: c.tenantId, mailbox_id: row.id })
          .execute();
      if (
        data.box_type === 'individual' &&
        (!data.owner_user_id ||
          !(await mailboxOwnerEligible(tx, c.tenantId, row.id, data.owner_user_id)))
      )
        throw conflict('Escolha um proprietário ativo com acesso à caixa e permissão para enviar.');
      await audit(tx, {
        tenantId: c.tenantId,
        actorId: c.userId,
        action: 'mailbox.created',
        entityType: 'mailbox',
        entityId: row.id,
        metadata: { name: data.name, email_address: data.email_address },
        ip: c.ip,
      });
      return row;
    });
    if (data.receiving_protocol !== 'local')
      await r.queues['mailbox-connection'].add('connect', { mailbox_id: box.id });
    r.io.to('tenant:' + c.tenantId).emit('mailboxes:changed', {});
    return reply.code(201).send(await details(c, r, box.id, true));
  });
  app.get('/api/mailbox-deletions', async (req) => {
    const c = requireTenantAdmin(req.ctx, 'mailboxes.manage');
    return r.db
      .selectFrom('mailbox_purge_requests as p')
      .innerJoin('mailboxes as b', 'b.id', 'p.mailbox_id')
      .select([
        'p.mailbox_id',
        'b.email_address',
        'p.state',
        'p.last_error',
        'p.created_at',
        'p.updated_at',
      ])
      .where('p.tenant_id', '=', c.tenantId)
      .where('p.state', '!=', 'completed')
      .orderBy('p.created_at', 'desc')
      .limit(100)
      .execute();
  });
  app.delete('/api/mailboxes/:id', async (req) => {
    const c = requireTenantAdmin(req.ctx, 'mailboxes.manage');
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const body = z.object({ confirm: z.literal(true), confirmed_email: z.email() }).parse(req.body);
    await configurationAccess(c, r, id);
    await r.db.transaction().execute(async (tx) => {
      await lockStorageTenant(tx, c.tenantId);
      const box = await tx
        .selectFrom('mailboxes')
        .select(['id', 'email_address'])
        .where('tenant_id', '=', c.tenantId)
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (body.confirmed_email.toLowerCase() !== box.email_address.toLowerCase())
        throw conflict('Digite exatamente o endereço da caixa para confirmar a exclusão.');
      const source = await tx
        .selectFrom('mailboxes')
        .select('id')
        .where('tenant_id', '=', c.tenantId)
        .where('transport_active_destination_id', '=', id)
        .executeTakeFirst();
      if (source)
        throw conflict('Altere as caixas de transporte que apontam para esta caixa primeiro.');
      const retained = await tx
        .selectFrom('messages')
        .select('id')
        .where('tenant_id', '=', c.tenantId)
        .where('mailbox_id', '=', id)
        .where('retention_expires_at', 'is not', null)
        .executeTakeFirst();
      if (retained)
        throw conflict(
          'Esta caixa tem mensagens em retenção. Consulte o painel de retenção antes de excluí-la.',
        );
      const deliveries = await tx
        .selectFrom('outbox')
        .select(['id', 'status'])
        .where('mailbox_id', '=', id)
        .where('tenant_id', '=', c.tenantId)
        .forUpdate()
        .execute();
      if (deliveries.some((delivery) => delivery.status === 'sending'))
        throw conflict('Há um e-mail sendo enviado. Aguarde a conclusão antes de excluir a caixa.');
      const shared = (
        await sql<{
          used: boolean;
        }>`select exists(select 1 from outbox o where o.tenant_id=${c.tenantId}::uuid and o.mailbox_id<>${id}::uuid and o.status in ('draft','queued','scheduled','sending','failed') and (exists(select 1 from attachments a where a.mailbox_id=${id}::uuid and o.attachments @> jsonb_build_array(jsonb_build_object('source','message_attachment','attachment_id',a.id::text))) or exists(select 1 from uploads u where u.mailbox_id=${id}::uuid and o.attachments @> jsonb_build_array(jsonb_build_object('source','upload','upload_id',u.id::text))))) as used`.execute(
          tx,
        )
      ).rows[0]!.used;
      if (shared)
        throw conflict(
          'Anexos desta caixa estão em uso em envios de outra caixa. Remova esses anexos ou conclua os envios antes de excluir.',
        );
      await tx
        .updateTable('outbox')
        .set({ status: 'canceled', job_id: null })
        .where('mailbox_id', '=', id)
        .where('tenant_id', '=', c.tenantId)
        .where('status', 'in', ['queued', 'scheduled'])
        .execute();
      await tx
        .updateTable('mailboxes')
        .set({ status: 'disabled', deleted_at: new Date() })
        .where('id', '=', id)
        .where('tenant_id', '=', c.tenantId)
        .execute();
      await tx
        .updateTable('mail_archive_imports')
        .set({ state: 'cancelled', updated_at: new Date() })
        .where('tenant_id', '=', c.tenantId)
        .where('mailbox_id', '=', id)
        .where('state', 'not in', ['completed', 'cancelled'])
        .execute();
      await tx
        .deleteFrom('mailbox_credentials')
        .where('mailbox_id', '=', id)
        .where('tenant_id', '=', c.tenantId)
        .execute();
      await tx
        .insertInto('mailbox_purge_requests')
        .values({ mailbox_id: id, tenant_id: c.tenantId, requested_by: c.userId })
        .execute();
      await audit(tx, {
        tenantId: c.tenantId,
        actorId: c.userId,
        action: 'mailbox.deleted',
        entityType: 'mailbox',
        entityId: id,
        metadata: { email_address: box.email_address, permanent: true },
        ip: c.ip,
      });
    });
    await r.queues['mailbox-sync'].removeJobScheduler('sync:' + id).catch(() => undefined);
    await r.queues.maintenance
      .add('purge-mailboxes', {})
      .catch(() => app.log.warn('Exclusão será retomada pelo agendador.'));
    r.io.in('mailbox:' + id).socketsLeave('mailbox:' + id);
    r.io.to('tenant:' + c.tenantId).emit('mailboxes:changed', {});
    return { ok: true, cleanup_pending: true };
  });
  app.patch('/api/mailboxes/:id', async (req) => {
    const c = requireTenantAdmin(req.ctx, 'mailboxes.manage');
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    await configurationAccess(c, r, id);
    const input = z.record(z.string(), z.unknown()).parse(req.body);
    const b = mailboxSchema.partial().omit({ members: true }).parse(input);
    // Zod defaults also run inside optional fields: PATCH must preserve every omitted value.
    for (const key of Object.keys(b) as (keyof typeof b)[]) if (!(key in input)) delete b[key];
    const { password, sync_days, ...data } = b;
    const previous = await r.db
      .selectFrom('mailboxes')
      .select([...publicColumns, ...serverColumns, 'connection_revision'])
      .where('tenant_id', '=', c.tenantId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const protocol = data.receiving_protocol ?? previous.receiving_protocol;
    if (
      protocol !== previous.receiving_protocol &&
      [protocol, previous.receiving_protocol].includes('local')
    )
      throw conflict('Caixas locais não podem trocar de protocolo de recebimento.');
    const changed =
      !!password ||
      protocol !== previous.receiving_protocol ||
      [
        'imap_host',
        'imap_port',
        'imap_secure',
        'smtp_host',
        'smtp_port',
        'smtp_secure',
        'username',
      ].some((k) => k in b);
    if (changed && previous.receiving_protocol !== 'local')
      await assertMailboxConnection(r.env, {
        ...previous,
        ...b,
        password:
          password ??
          (await readMailboxCredential(r.db, c.tenantId, id, r.env.CREDENTIALS_ENCRYPTION_KEY)),
      });
    await r.db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('tenants')
        .select('id')
        .where('id', '=', c.tenantId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const current = await tx
        .selectFrom('mailboxes')
        .select(['box_type', 'owner_user_id', 'transport_destination_id', 'connection_revision'])
        .where('tenant_id', '=', c.tenantId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const boxType = data.box_type ?? current.box_type;
      if (current.connection_revision !== previous.connection_revision)
        throw conflict('A conexão foi alterada. Recarregue a caixa e tente novamente.');
      const destination =
        data.transport_destination_id === undefined
          ? current.transport_destination_id
          : data.transport_destination_id;
      if (boxType === 'transport') await validateTransport(tx, c, protocol, destination, id);
      else data.transport_destination_id = null;
      if (boxType === 'transport' || protocol !== 'pop3') {
        const source = await tx
          .selectFrom('mailboxes')
          .select('id')
          .where('tenant_id', '=', c.tenantId)
          .where('transport_active_destination_id', '=', id)
          .executeTakeFirst();
        if (source)
          throw conflict('Altere as caixas de transporte que apontam para esta caixa primeiro.');
      }
      const routingChanged =
        boxType !== current.box_type || destination !== current.transport_destination_id;
      const ownerId = data.owner_user_id === undefined ? current.owner_user_id : data.owner_user_id;
      if (
        boxType === 'individual' &&
        (!ownerId || !(await mailboxOwnerEligible(tx, c.tenantId, id, ownerId)))
      )
        throw conflict(
          'Escolha um proprietário ativo que já tenha acesso à caixa e permissão para enviar.',
        );
      await tx
        .updateTable('mailboxes')
        .set({
          ...data,
          ...(boxType === 'transport' ? { owner_user_id: null } : {}),
          ...(data.email_address
            ? {
                domain_id: (
                  await ensureMailboxDomain(
                    tx,
                    c.tenantId,
                    data.email_address.split('@')[1]!,
                    c.userId,
                  )
                ).id,
              }
            : {}),
          ...(sync_days !== undefined ? { sync_since: mailboxSyncSince(sync_days) } : {}),
          ...(!changed && routingChanged
            ? { connection_revision: sql`connection_revision+1` }
            : {}),
          ...(changed && previous.receiving_protocol !== 'local'
            ? {
                status:
                  previous.status === 'disabled' ? ('disabled' as const) : ('pending' as const),
                last_error: null,
                connection_failures: 0,
                connection_revision: sql`connection_revision+1`,
                connection_error_kind: null,
                connection_failed_at: null,
                connection_alerted_at: null,
                next_connection_attempt_at: null,
              }
            : {}),
        })
        .where('tenant_id', '=', c.tenantId)
        .where('id', '=', id)
        .execute();
      if (protocol === 'pop3' && protocol !== previous.receiving_protocol)
        await ensureLocalFolders(tx, c.tenantId, id);
      if (boxType === 'transport' && current.box_type !== 'transport')
        await revokeTransportMailboxAccess(tx, c.tenantId, id, c.userId);
      if (password)
        await writeMailboxCredential(
          tx,
          c.tenantId,
          id,
          password,
          r.env.CREDENTIALS_ENCRYPTION_KEY,
        );
      await audit(tx, {
        tenantId: c.tenantId,
        actorId: c.userId,
        action: 'mailbox.updated',
        entityType: 'mailbox',
        entityId: id,
        metadata: auditChanges(previous, data),
        ip: c.ip,
      });
      if (password)
        await audit(tx, {
          tenantId: c.tenantId,
          actorId: c.userId,
          action: 'mailbox.credentials_updated',
          entityType: 'mailbox',
          entityId: id,
          ip: c.ip,
        });
    });
    if (changed && previous.receiving_protocol !== 'local' && previous.status !== 'disabled')
      await r.queues['mailbox-connection'].add('connect', { mailbox_id: id });
    r.io.to('tenant:' + c.tenantId).emit('mailboxes:changed', {});
    return details(c, r, id, true);
  });
  for (const action of ['reconnect', 'disable', 'enable'] as const)
    app.post('/api/mailboxes/:id/' + action, async (req) => {
      const c = requireTenantAdmin(req.ctx, 'mailboxes.manage');
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      await configurationAccess(c, r, id);
      const box = await r.db
        .selectFrom('mailboxes')
        .select('receiving_protocol')
        .where('id', '=', id)
        .where('tenant_id', '=', c.tenantId)
        .executeTakeFirstOrThrow();
      await r.db
        .updateTable('mailboxes')
        .set({
          status:
            action === 'disable'
              ? 'disabled'
              : box.receiving_protocol === 'local'
                ? 'active'
                : 'pending',
          last_error: null,
          connection_failures: 0,
          connection_revision: sql`connection_revision+1`,
          connection_error_kind: null,
          connection_failed_at: null,
          connection_alerted_at: null,
          next_connection_attempt_at: null,
        })
        .where('tenant_id', '=', c.tenantId)
        .where('id', '=', id)
        .execute();
      if (action === 'disable') await r.queues['mailbox-sync'].removeJobScheduler('sync:' + id);
      else if (box.receiving_protocol !== 'local')
        await r.queues['mailbox-connection'].add('connect', { mailbox_id: id });
      await audit(r.db, {
        tenantId: c.tenantId,
        actorId: c.userId,
        action:
          action === 'disable'
            ? 'mailbox.disabled'
            : action === 'enable'
              ? 'mailbox.enabled'
              : 'mailbox.updated',
        entityType: 'mailbox',
        entityId: id,
        ip: c.ip,
      });
      r.io.to('tenant:' + c.tenantId).emit('mailboxes:changed', {});
      return { ok: true };
    });
  app.get('/api/mailboxes/:id/members', async (req) => {
    const c = requireTenantAdmin(req.ctx, 'mailboxes.manage');
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    await configurationAccess(c, r, id);
    return r.db
      .selectFrom('mailbox_members as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select([
        'm.user_id',
        'u.full_name',
        'u.email',
        'm.role',
        'm.restrict_to_folders',
        sql<
          string[]
        >`coalesce((select array_agg(p.folder_id) from folder_permissions p where p.tenant_id=m.tenant_id and p.mailbox_id=m.mailbox_id and p.user_id=m.user_id),'{}'::uuid[])`.as(
          'folder_ids',
        ),
      ])
      .where('m.tenant_id', '=', c.tenantId)
      .where('m.mailbox_id', '=', id)
      .execute();
  });
  app.put('/api/mailboxes/:id/members/:userId', async (req) => {
    const c = requireTenantAdmin(req.ctx, 'mailboxes.manage');
    const p = z.object({ id: z.uuid(), userId: z.uuid() }).parse(req.params);
    const b = z
      .object({
        role: mailboxRoleSchema.nullable(),
        restrict_to_folders: z.boolean().default(false),
        folder_ids: z.array(z.uuid()).max(1000).default([]),
      })
      .parse(req.body);
    await setMailboxMember(c, r, p.id, p.userId, b.role, b.restrict_to_folders, b.folder_ids);
    return { ok: true };
  });
}
