import { columnFilters, columnOrder, localizedColumn } from './list-columns.js';
import type { FastifyInstance } from 'fastify';
import { assertMailboxConnection } from '../lib/mailbox-probe.js';
import { z } from 'zod';
import { sql } from 'kysely';
import {
  audit,
  queueHealthCounts,
  asJson,
  safeAuditMetadata,
  writeMailboxCredential,
  assertMailboxSlot,
  ensureLocalFolders,
  type Json,
} from '@apmail/db';
import {
  tenantSchema,
  emailSchema,
  mailboxSchema,
  mailboxSyncSince,
  invitationSchema,
  memberAccessSchema,
  cnpjSchema,
} from '@apmail/shared';
import { lookupCompany } from '../lib/company-lookup.js';
import { saveMailboxAccess } from './tenants.js';
import {
  ApiError,
  requireSuperAdmin,
  notFound,
  forbidden,
  type RequestContext,
} from '../authz/context.js';
import { newToken, hashToken } from '../plugins/auth.js';
import type { Resources } from './resources.js';
import { registerPlatformStorage } from './platform-storage.js';
import { registerPlatformManagement } from './platform-management.js';
import { registerPlatformMetering } from './platform-metering.js';
import { assertProfileGrant } from './access-profiles.js';
const idOf = (params: unknown) => z.object({ id: z.uuid() }).parse(params).id;
const pageSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce
    .number()
    .int()
    .refine((n) => [10, 20, 30, 50, 100].includes(n))
    .default(10),
  search: z.string().trim().max(120).default(''),
  tenant_id: z.uuid().optional(),
});
export async function registerSuperAdmin(app: FastifyInstance, r: Resources) {
  app.get(
    '/api/superadmin/company-lookup/:cnpj',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req) => {
      requireSuperAdmin(req.ctx);
      const { cnpj } = z.object({ cnpj: cnpjSchema }).parse(req.params);
      return lookupCompany(cnpj);
    },
  );
  app.get('/api/superadmin/tenants/:id/access-profiles', async (req) => {
    requireSuperAdmin(req.ctx);
    return r.db
      .selectFrom('access_profiles')
      .selectAll()
      .where('tenant_id', '=', idOf(req.params))
      .orderBy('name')
      .execute();
  });
  await registerPlatformMetering(app, r);
  await registerPlatformStorage(app, r);
  await registerPlatformManagement(app, r, record);
  app.get('/api/superadmin/users/:id/access', async (req) => {
    requireSuperAdmin(req.ctx);
    const id = idOf(req.params),
      { tenant_id } = z.object({ tenant_id: z.uuid() }).parse(req.query);
    const member = await r.db
      .selectFrom('tenant_members')
      .select(['role', 'capabilities', 'access_profile_id', 'global_mail_assignee_filter'])
      .where('tenant_id', '=', tenant_id)
      .where('user_id', '=', id)
      .where('status', '!=', 'removed')
      .executeTakeFirst();
    if (!member) throw notFound();
    const roles = await r.db
      .selectFrom('mailbox_members as m')
      .select([
        'm.mailbox_id',
        'm.role',
        'm.restrict_to_folders',
        sql<
          string[]
        >`coalesce((select array_agg(p.folder_id) from folder_permissions p where p.tenant_id=${tenant_id} and p.mailbox_id=m.mailbox_id and p.user_id=${id}),'{}'::uuid[])`.as(
          'folder_ids',
        ),
      ])
      .where('m.tenant_id', '=', tenant_id)
      .where('m.user_id', '=', id)
      .execute();
    return {
      tenant_role: member.role,
      capabilities: member.capabilities,
      access_profile_id: member.access_profile_id,
      global_mail_assignee_filter: member.global_mail_assignee_filter,
      mailbox_roles: roles,
    };
  });
  app.put('/api/superadmin/users/:id/access', async (req) => {
    const c = requireSuperAdmin(req.ctx),
      id = idOf(req.params),
      b = memberAccessSchema.extend({ tenant_id: z.uuid() }).parse(req.body);
    if (id === c.userId) throw forbidden();
    if (
      await r.db
        .selectFrom('platform_admins')
        .select('user_id')
        .where('user_id', '=', id)
        .executeTakeFirst()
    )
      throw new ApiError(
        409,
        'platform_only',
        'Contas superadmin não recebem acesso operacional às empresas.',
      );
    await r.db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('tenants')
        .select('id')
        .where('id', '=', b.tenant_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const member = await tx
        .selectFrom('tenant_members')
        .select(['role', 'access_profile_id'])
        .where('tenant_id', '=', b.tenant_id)
        .where('user_id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!member) throw notFound();
      await assertProfileGrant(
        tx,
        { ...c, tenantId: b.tenant_id },
        b.access_profile_id,
        b.tenant_role,
      );
      await tx
        .updateTable('tenant_members')
        .set({
          role: b.tenant_role,
          access_profile_id: b.access_profile_id ?? null,
          global_mail_assignee_filter: b.global_mail_assignee_filter,
          ...(member.role !== b.tenant_role ||
          member.access_profile_id !== (b.access_profile_id ?? null)
            ? { custom_permissions: null }
            : {}),
          capabilities: b.tenant_role === 'supervisor' ? b.capabilities : [],
        })
        .where('tenant_id', '=', b.tenant_id)
        .where('user_id', '=', id)
        .execute();
      for (const box of b.mailbox_roles) {
        const found = await tx
          .selectFrom('mailboxes')
          .select('id')
          .where('id', '=', box.mailbox_id)
          .where('tenant_id', '=', b.tenant_id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        if (!found) throw notFound();
        await saveMailboxAccess(
          tx,
          b.tenant_id,
          box.mailbox_id,
          id,
          box.role,
          box.restrict_to_folders,
          box.folder_ids,
        );
      }
    });
    r.io.in('user:' + id).disconnectSockets(true);
    await record(c, 'platform.member_access_updated', b.tenant_id, {
      user_id: id,
      tenant_role: b.tenant_role,
      capabilities: b.capabilities,
      global_mail_assignee_filter: b.global_mail_assignee_filter,
      mailbox_ids: b.mailbox_roles.map((box) => box.mailbox_id),
    });
    return { ok: true };
  });
  app.get('/api/superadmin/tenants/:id/mailboxes', async (req) => {
    requireSuperAdmin(req.ctx);
    return r.db
      .selectFrom('mailboxes')
      .select(['id', 'name', 'email_address', 'status'])
      .where('tenant_id', '=', idOf(req.params))
      .where('deleted_at', 'is', null)
      .orderBy('name')
      .execute();
  });
  app.get('/api/superadmin/tenants/:id/folders/:mailboxId', async (req) => {
    requireSuperAdmin(req.ctx);
    const p = z.object({ id: z.uuid(), mailboxId: z.uuid() }).parse(req.params);
    const rows = await r.db
      .selectFrom('folders')
      .select(['id', 'name', 'parent_id'])
      .where('tenant_id', '=', p.id)
      .where('mailbox_id', '=', p.mailboxId)
      .where('deleted_at', 'is', null)
      .orderBy('name')
      .execute();
    const tree = (parent: string | null): unknown[] =>
      rows.filter((f) => f.parent_id === parent).map((f) => ({ ...f, children: tree(f.id) }));
    return tree(null);
  });
  app.post('/api/superadmin/invitations', async (req, reply) => {
    const c = requireSuperAdmin(req.ctx),
      b = invitationSchema
        .extend({
          tenant_id: z.uuid(),
          tenant_role: z.enum(['owner', 'admin', 'member', 'supervisor']),
        })
        .parse(req.body);
    const tenant = await r.db
      .selectFrom('tenants')
      .select(['id', 'name'])
      .where('id', '=', b.tenant_id)
      .where('deleted_at', 'is', null)
      .where('suspended_at', 'is', null)
      .executeTakeFirst();
    if (!tenant) throw notFound();
    for (const entry of b.mailbox_roles) {
      const box = await r.db
        .selectFrom('mailboxes')
        .select('id')
        .where('id', '=', entry.mailbox_id)
        .where('tenant_id', '=', tenant.id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (!box) throw notFound();
    }
    const inviter = await r.db
      .selectFrom('users')
      .select(['full_name', 'email'])
      .where('id', '=', c.userId)
      .executeTakeFirstOrThrow();
    if (inviter.email === b.email) throw forbidden();
    if (
      await r.db
        .selectFrom('platform_admins as p')
        .innerJoin('users as u', 'u.id', 'p.user_id')
        .select('p.user_id')
        .where('u.email', '=', b.email)
        .executeTakeFirst()
    )
      throw new ApiError(
        409,
        'platform_only',
        'Contas superadmin não recebem convites para acesso operacional.',
      );
    const token = newToken(),
      invite = await r.db
        .insertInto('invitations')
        .values({
          tenant_id: tenant.id,
          email: b.email,
          tenant_role: b.tenant_role,
          capabilities: b.tenant_role === 'supervisor' ? b.capabilities : [],
          mailbox_roles: asJson(b.mailbox_roles),
          sender_context: 'platform',
          invited_by: c.userId,
          token_hash: hashToken(token),
          expires_at: new Date(Date.now() + 7 * 86400000),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    await r.queues['system-email'].add(
      'invite',
      {
        to: b.email,
        invitation_id: invite.id,
        data: {
          link: r.env.APP_URL + '/accept-invite?token=' + token,
          tenant_name: tenant.name,
          inviter_name: inviter.full_name,
        },
      },
      { attempts: 3, backoff: { type: 'exponential', delay: 1000 }, removeOnComplete: true },
    );
    await record(c, 'platform.user_invited', tenant.id, {
      email: b.email,
      tenant_role: b.tenant_role,
    });
    return reply.code(201).send(invite);
  });
  app.get('/api/superadmin/users/:id/memberships', async (req) => {
    requireSuperAdmin(req.ctx);
    const id = idOf(req.params);
    return r.db
      .selectFrom('tenant_members as m')
      .innerJoin('tenants as t', 't.id', 'm.tenant_id')
      .select(['m.tenant_id', 'm.role', 'm.status', 't.name'])
      .where('m.user_id', '=', id)
      .where('m.status', '!=', 'removed')
      .where('t.deleted_at', 'is', null)
      .orderBy('t.name')
      .execute();
  });
  app.put('/api/superadmin/users/:id/status', async (req) => {
    const c = requireSuperAdmin(req.ctx),
      id = idOf(req.params),
      b = z.object({ tenant_id: z.uuid(), status: z.enum(['active', 'disabled']) }).parse(req.body);
    const changed = await r.db
      .updateTable('tenant_members')
      .set({ status: b.status })
      .where('tenant_id', '=', b.tenant_id)
      .where('user_id', '=', id)
      .where('status', '!=', 'removed')
      .returning('id')
      .executeTakeFirst();
    if (!changed) throw notFound();
    r.io.in('user:' + id).disconnectSockets(true);
    await record(c, 'platform.member_status_changed', b.tenant_id, {
      user_id: id,
      status: b.status,
    });
    return { ok: true };
  });
  async function record(
    c: RequestContext,
    action: string,
    tenantId: string | null = null,
    metadata: Record<string, unknown> = {},
  ) {
    const safe = safeAuditMetadata(JSON.parse(JSON.stringify(metadata)) as Json);
    await r.db
      .insertInto('platform_audit')
      .values({
        actor_id: c.userId,
        tenant_id: tenantId,
        action,
        request_id: c.requestId,
        metadata: asJson(safe),
      })
      .execute();
    if (tenantId)
      await audit(r.db, {
        tenantId,
        actorId: c.userId,
        action,
        entityType: 'platform',
        metadata: safe,
        ip: c.ip,
      });
  }
  app.get('/api/superadmin/tenants', async (req) => {
    const c = requireSuperAdmin(req.ctx),
      q = pageSchema.parse(req.query);
    let query = r.db.selectFrom('tenants as t').where('t.deleted_at', 'is', null);
    if (q.search)
      query = query.where('t.name', 'ilike', '%' + q.search.replace(/[%_\\]/g, '\\$&') + '%');
    const columns = {
      name: sql`t.name`,
      slug: sql`t.slug`,
      created_at: sql`t.created_at`,
      suspended_at: sql`case when t.suspended_at is null then 'Ativa' else 'Suspensa' end`,
      users: sql`(select count(*) from tenant_members m where m.tenant_id=t.id and m.status='active')`,
      mailboxes: sql`(select count(*) from mailboxes b where b.tenant_id=t.id and b.deleted_at is null)`,
    };
    query = query.where(columnFilters(req.query, columns));
    const count = await query
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    const items = await query
      .select([
        't.id',
        't.name',
        't.slug',
        't.created_at',
        't.suspended_at',
        sql<number>`(select count(*)::int from tenant_members m where m.tenant_id=t.id and m.status='active' and not exists(select 1 from platform_admins p where p.user_id=m.user_id))`.as(
          'users',
        ),
        sql<number>`(select count(*)::int from mailboxes b where b.tenant_id=t.id and b.deleted_at is null)`.as(
          'mailboxes',
        ),
      ])
      .orderBy(columnOrder(req.query, columns, sql`t.created_at desc`))
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize)
      .execute();
    await record(c, 'platform.tenants_viewed');
    return { items, total: Number(count.n), page: q.page, pageSize: q.pageSize };
  });
  app.post('/api/superadmin/tenants', async (req, reply) => {
    const c = requireSuperAdmin(req.ctx),
      b = tenantSchema.extend({ owner_email: emailSchema }).parse(req.body);
    // Existing owners can be linked immediately; new owners receive a global SMTP invitation.
    const token = newToken();
    const result = await r.db.transaction().execute(async (tx) => {
      const tenant = await tx
        .insertInto('tenants')
        .values({ name: b.name, slug: b.slug, company_details: asJson(b.company_details ?? {}) })
        .returning(['id', 'name'])
        .executeTakeFirstOrThrow();
      const owner = await tx
        .selectFrom('users')
        .select('id')
        .where('email', '=', b.owner_email)
        .executeTakeFirst();
      if (owner) {
        if (
          await tx
            .selectFrom('platform_admins')
            .select('user_id')
            .where('user_id', '=', owner.id)
            .executeTakeFirst()
        )
          throw new ApiError(
            409,
            'platform_only',
            'Escolha uma conta de proprietário que não seja superadmin.',
          );
        await tx
          .insertInto('tenant_members')
          .values({ tenant_id: tenant.id, user_id: owner.id, role: 'owner' })
          .execute();
        await tx
          .updateTable('users')
          .set({ current_tenant_id: tenant.id })
          .where('id', '=', owner.id)
          .where('current_tenant_id', 'is', null)
          .execute();
        return { tenant, invitation: null };
      }
      const invitation = await tx
        .insertInto('invitations')
        .values({
          tenant_id: tenant.id,
          email: b.owner_email,
          tenant_role: 'owner',
          invited_by: c.userId,
          token_hash: hashToken(token),
          expires_at: new Date(Date.now() + 7 * 86400000),
          mailbox_roles: asJson([]),
          sender_context: 'platform',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { tenant, invitation };
    });
    if (result.invitation)
      await r.queues['system-email'].add(
        'invite',
        {
          to: b.owner_email,
          invitation_id: result.invitation.id,
          data: {
            link: r.env.APP_URL + '/accept-invite?token=' + token,
            tenant_name: result.tenant.name,
            inviter_name: 'Administração APMail',
          },
        },
        { attempts: 3, backoff: { type: 'exponential', delay: 1000 }, removeOnComplete: true },
      );
    await record(c, 'platform.tenant_created', result.tenant.id, { owner_email: b.owner_email });
    return reply.code(201).send(result.tenant);
  });
  app.patch('/api/superadmin/tenants/:id', async (req) => {
    const c = requireSuperAdmin(req.ctx),
      id = idOf(req.params),
      b = tenantSchema
        .partial()
        .extend({ suspended: z.boolean().optional() })
        .refine((v) => Object.keys(v).length > 0, 'Informe uma alteração.')
        .parse(req.body);
    const row = await r.db
      .updateTable('tenants')
      .set({
        ...(b.name !== undefined ? { name: b.name } : {}),
        ...(b.slug !== undefined ? { slug: b.slug } : {}),
        ...(b.company_details !== undefined
          ? { company_details: sql`company_details || ${JSON.stringify(b.company_details)}::jsonb` }
          : {}),
        ...(b.suspended !== undefined ? { suspended_at: b.suspended ? new Date() : null } : {}),
      })
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (!row) throw notFound();
    if (b.suspended !== undefined) r.io.in('tenant:' + id).disconnectSockets(true);
    await record(
      c,
      b.suspended === undefined
        ? 'platform.tenant_updated'
        : b.suspended
          ? 'platform.tenant_suspended'
          : 'platform.tenant_resumed',
      id,
      { name: b.name, slug: b.slug, company_details: b.company_details },
    );
    return { ok: true };
  });
  app.get('/api/superadmin/users', async (req) => {
    requireSuperAdmin(req.ctx);
    const q = pageSchema.extend({ tenant_id: z.uuid() }).parse(req.query);
    let query = r.db.selectFrom('users');
    if (q.tenant_id)
      query = query
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('tenant_members as m')
              .select('m.user_id')
              .whereRef('m.user_id', '=', 'users.id')
              .where('m.status', '!=', 'removed')
              .where('m.tenant_id', '=', q.tenant_id!),
          ),
        )
        .where(sql<boolean>`not exists(select 1 from platform_admins p where p.user_id=users.id)`);
    if (q.search)
      query = query.where((eb) =>
        eb.or([
          eb('email', 'ilike', '%' + q.search + '%'),
          eb('full_name', 'ilike', '%' + q.search + '%'),
        ]),
      );
    const columns = {
      full_name: sql`users.full_name`,
      email: sql`users.email`,
      created_at: sql`users.created_at`,
      last_login_at: sql`users.last_login_at`,
      tenant_role: localizedColumn(
        sql`(select m.role from tenant_members m where m.user_id=users.id and m.tenant_id=${q.tenant_id}::uuid)`,
        {
          owner: 'Proprietário',
          admin: 'Administrador',
          member: 'Membro',
          supervisor: 'Supervisor',
        },
      ),
      member_status: localizedColumn(
        sql`(select m.status from tenant_members m where m.user_id=users.id and m.tenant_id=${q.tenant_id}::uuid)`,
        { active: 'Ativo', disabled: 'Desativado' },
      ),
    };
    query = query.where(columnFilters(req.query, columns));
    const count = await query
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    const items = await query
      .select(['id', 'email', 'full_name', 'created_at', 'last_login_at'])
      .select(
        sql<boolean>`exists(select 1 from platform_admins p where p.user_id=users.id)`.as(
          'platform_admin',
        ),
      )
      .select(
        sql<
          string | null
        >`(select m.role from tenant_members m where m.user_id=users.id and m.tenant_id=${q.tenant_id ?? null}::uuid)`.as(
          'tenant_role',
        ),
      )
      .select(
        sql<
          string | null
        >`(select m.status from tenant_members m where m.user_id=users.id and m.tenant_id=${q.tenant_id ?? null}::uuid)`.as(
          'member_status',
        ),
      )
      .orderBy(columnOrder(req.query, columns, sql`created_at desc`))
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize)
      .execute();
    return { items, total: Number(count.n), page: q.page, pageSize: q.pageSize };
  });
  app.get('/api/superadmin/mailboxes', async (req) => {
    requireSuperAdmin(req.ctx);
    const q = pageSchema.extend({ tenant_id: z.uuid() }).parse(req.query);
    let query = r.db
      .selectFrom('mailboxes as b')
      .innerJoin('tenants as t', 't.id', 'b.tenant_id')
      .where('b.deleted_at', 'is', null);
    if (q.tenant_id) query = query.where('b.tenant_id', '=', q.tenant_id);
    if (q.search)
      query = query.where((eb) =>
        eb.or([
          eb('b.email_address', 'ilike', '%' + q.search + '%'),
          eb('b.name', 'ilike', '%' + q.search + '%'),
        ]),
      );
    const columns = {
      name: sql`b.name`,
      email_address: sql`b.email_address`,
      tenant_name: sql`t.name`,
      status: sql`b.status`,
      created_at: sql`b.created_at`,
      last_synced_at: sql`b.last_synced_at`,
    };
    query = query.where(columnFilters(req.query, columns));
    const count = await query
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    const items = await query
      .select([
        'b.id',
        'b.tenant_id',
        'b.name',
        'b.email_address',
        'b.status',
        'b.last_synced_at',
        't.name as tenant_name',
      ])
      .orderBy(columnOrder(req.query, columns, sql`b.created_at desc`))
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize)
      .execute();
    return { items, total: Number(count.n), page: q.page, pageSize: q.pageSize };
  });
  app.post('/api/superadmin/mailboxes', async (req, reply) => {
    const input = req.body as Record<string, unknown>;
    const c = requireSuperAdmin(req.ctx),
      b = mailboxSchema.extend({ tenant_id: z.uuid() }).parse(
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
    const { password, members: _members, sync_days, tenant_id, ...data } = b;
    void _members;
    const tenant = await r.db
      .selectFrom('tenants')
      .select('id')
      .where('id', '=', tenant_id)
      .where('deleted_at', 'is', null)
      .where('suspended_at', 'is', null)
      .executeTakeFirst();
    if (!tenant) throw notFound();
    await assertMailboxSlot(r.db, tenant_id);
    if (b.receiving_protocol !== 'local') await assertMailboxConnection(r.env, b);
    const box = await r.db.transaction().execute(async (tx) => {
      const row = await tx
        .insertInto('mailboxes')
        .values({
          ...data,
          tenant_id,
          created_by: c.userId,
          ...(data.receiving_protocol === 'local' ? { status: 'active' as const } : {}),
          sync_since: mailboxSyncSince(sync_days),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (data.receiving_protocol !== 'local')
        await writeMailboxCredential(
          tx,
          tenant_id,
          row.id,
          password,
          r.env.CREDENTIALS_ENCRYPTION_KEY,
        );
      if (data.receiving_protocol !== 'imap') await ensureLocalFolders(tx, tenant_id, row.id);
      return row;
    });
    if (data.receiving_protocol !== 'local')
      await r.queues['mailbox-connection'].add('connect', { mailbox_id: box.id });
    await record(c, 'platform.mailbox_created', tenant_id, { mailbox_id: box.id });
    return reply.code(201).send(box);
  });
  app.put('/api/superadmin/mailboxes/:id/credentials', async (req) => {
    const c = requireSuperAdmin(req.ctx),
      id = idOf(req.params),
      b = z.object({ password: z.string().min(1).max(256) }).parse(req.body);
    const box = await r.db
      .selectFrom('mailboxes')
      .selectAll()
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!box) throw notFound();
    if (box.receiving_protocol === 'local')
      throw new ApiError(
        409,
        'local_mailbox',
        'Caixas de arquivo não possuem credenciais de provedor.',
      );
    await assertMailboxConnection(r.env, { ...box, password: b.password });
    await r.db.transaction().execute(async (tx) => {
      await writeMailboxCredential(
        tx,
        box.tenant_id,
        id,
        b.password,
        r.env.CREDENTIALS_ENCRYPTION_KEY,
      );
      await tx
        .updateTable('mailboxes')
        .set({
          status: sql`case when status='disabled' then 'disabled'::mailbox_status else 'pending'::mailbox_status end`,
          connection_revision: sql`connection_revision+1`,
          connection_failures: 0,
          connection_error_kind: null,
          connection_failed_at: null,
          connection_alerted_at: null,
          next_connection_attempt_at: null,
          last_error: null,
        })
        .where('id', '=', id)
        .where('tenant_id', '=', box.tenant_id)
        .execute();
    });
    if (box.status !== 'disabled')
      await r.queues['mailbox-connection'].add('connect', { mailbox_id: id });
    r.io.to('tenant:' + box.tenant_id).emit('mailboxes:changed', {});
    await record(c, 'platform.mailbox_credentials_replaced', box.tenant_id, { mailbox_id: id });
    return { ok: true };
  });
  app.post('/api/superadmin/support', async (req) => {
    requireSuperAdmin(req.ctx);
    throw new ApiError(403, 'platform_only', 'O superadmin atua somente na gestão da plataforma.');
  });
  app.delete('/api/superadmin/support', async (req) => {
    const c = requireSuperAdmin(req.ctx);
    const ended = await r.db
      .updateTable('support_sessions')
      .set({ ended_at: new Date() })
      .where('session_hash', '=', c.sessionHash)
      .where('ended_at', 'is', null)
      .returning(['id', 'tenant_id'])
      .execute();
    for (const support of ended)
      await record(c, 'platform.support_ended', support.tenant_id, { support_id: support.id });
    r.io.in('session:' + c.sessionHash).disconnectSockets(true);
    return { ok: true };
  });
  app.get('/api/superadmin/audit', async (req) => {
    requireSuperAdmin(req.ctx);
    const q = pageSchema.parse(req.query);
    let query = r.db.selectFrom('platform_audit');
    if (q.tenant_id) query = query.where('tenant_id', '=', q.tenant_id);
    if (q.search) query = query.where('action', 'ilike', '%' + q.search + '%');
    const columns = {
      action: sql`platform_audit.action`,
      actor_name: sql`(select full_name from users u where u.id=platform_audit.actor_id)`,
      created_at: sql`platform_audit.created_at`,
      tenant_id: sql`platform_audit.tenant_id`,
      metadata: sql`platform_audit.metadata`,
    };
    query = query.where(columnFilters(req.query, columns));
    const count = await query
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    const items = await query
      .leftJoin('users as u', 'u.id', 'platform_audit.actor_id')
      .select([
        'platform_audit.id',
        'platform_audit.tenant_id',
        'platform_audit.action',
        'platform_audit.metadata',
        'platform_audit.created_at',
        'u.full_name as actor_name',
      ])
      .orderBy(columnOrder(req.query, columns, sql`platform_audit.created_at desc`))
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize)
      .execute();
    return { items, total: Number(count.n), page: q.page, pageSize: q.pageSize };
  });
  app.get('/api/superadmin/logs', async (req) => {
    requireSuperAdmin(req.ctx);
    const q = pageSchema.parse(req.query);
    let query = r.db.selectFrom('operational_logs');
    if (q.tenant_id) query = query.where('tenant_id', '=', q.tenant_id);
    if (q.search)
      query = query.where((eb) =>
        eb.or([
          eb('service', 'ilike', '%' + q.search + '%'),
          eb('message', 'ilike', '%' + q.search + '%'),
          eb('level', 'ilike', '%' + q.search + '%'),
        ]),
      );
    const columns = {
      service: sql`service`,
      level: sql`level`,
      message: sql`message`,
      created_at: sql`created_at`,
      tenant_id: sql`tenant_id`,
      request_id: sql`request_id`,
    };
    query = query.where(columnFilters(req.query, columns));
    const count = await query
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    const items = await query
      .select([
        'id',
        'tenant_id',
        'service',
        'level',
        'message',
        'request_id',
        'metadata',
        'created_at',
      ])
      .orderBy(columnOrder(req.query, columns, sql`created_at desc`))
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize)
      .execute();
    return { items, total: Number(count.n), page: q.page, pageSize: q.pageSize };
  });
  app.get('/api/superadmin/health', async (req) => {
    requireSuperAdmin(req.ctx);
    await sql`select 1`.execute(r.db);
    const entries = await Promise.all(
      Object.entries(r.queues).map(async ([name, queue]) => [name, await queueHealthCounts(queue)]),
    );
    return {
      database: 'ok',
      redis: (await r.redis.ping()) === 'PONG' ? 'ok' : 'error',
      queues: Object.fromEntries(entries),
      worker_last_heartbeat: await r.redis.get('worker:heartbeat'),
      global_smtp_configured: !!(process.env.SYSTEM_SMTP_HOST && process.env.SYSTEM_MAIL_FROM),
    };
  });
}
