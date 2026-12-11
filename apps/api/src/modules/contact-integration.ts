import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { asJson, audit, lockStorageTenant, type DB } from '@apmail/db';
import { emailSchema, phoneSchema, type ContactIntegration } from '@apmail/shared';
import { ApiError } from '../authz/context.js';
import type { Resources } from './resources.js';
import { integrationApiAccess } from './integration-api-access.js';

/*
 * Contacts mirrored from an external system of record (first: Curciol). The external system pushes the
 * whole current state of one record; APMail links it to one tenant-wide contact:
 *  - an existing link is reused; otherwise a tenant-wide contact that already has one of the addresses
 *    is linked (a prospect typed in APMail becomes the client); otherwise a contact is created;
 *  - addresses and phones typed in APMail are kept; only values previously sent by the integration
 *    (contact_external_links.emails/phones) are replaced;
 *  - an address that belongs to another contact is a conflict and is skipped, except when it is the
 *    primary address here and only a secondary one of another integrated contact;
 *  - pushing the same payload again changes nothing (payload_hash).
 * Deleting the external record unlinks the contact, which becomes a regular, editable contact.
 */

type Database = Kysely<DB> | Transaction<DB>;
type Scope = { id: string; tenantId: string };

const text = (max: number) => z.string().trim().max(max).default('');
const itemSchema = z.object({
  name: z.string().trim().max(400),
  company: z.string().trim().max(400).optional(),
  emails: z
    .array(
      z.object({
        email: z.string().max(400),
        label: text(400),
        is_primary: z.boolean().optional(),
      }),
    )
    .max(200)
    .default([]),
  phones: z
    .array(
      z.object({
        number: z.string().max(100),
        label: text(400),
        is_primary: z.boolean().optional(),
      }),
    )
    .max(200)
    .default([]),
});
const sourceSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'Origem inválida.');
const externalIdSchema = z.string().trim().min(1).max(100);
const labelSchema = z.string().trim().min(1).max(60);
const pushSchema = itemSchema.extend({ source_label: labelSchema });
const batchSchema = z.object({
  source_label: labelSchema,
  items: z
    .array(
      itemSchema.partial({ name: true }).extend({
        external_id: externalIdSchema,
        deleted: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(50),
});

export type ContactPushStatus =
  'created' | 'updated' | 'linked' | 'unchanged' | 'skipped' | 'unlinked' | 'not_found' | 'error';
type Issue = { field: 'name' | 'email' | 'phone'; value: string; reason: string };
export type ContactPushResult = {
  externalId: string;
  status: ContactPushStatus;
  contactId: string | null;
  ignored: Issue[];
  conflicts: { email: string; contactId: string; reason: string }[];
  message?: string;
};

function normalize(input: z.infer<typeof itemSchema>) {
  const ignored: Issue[] = [];
  const name = input.name.replace(/\s+/g, ' ').trim().slice(0, 200);
  const emails: { email: string; label: string; is_primary: boolean }[] = [];
  for (const item of input.emails) {
    const parsed = emailSchema.safeParse(item.email.trim().toLowerCase());
    if (!parsed.success) {
      if (item.email.trim())
        ignored.push({ field: 'email', value: item.email.trim(), reason: 'E-mail inválido.' });
      continue;
    }
    const found = emails.find((e) => e.email === parsed.data);
    if (found) {
      found.is_primary ||= !!item.is_primary;
      found.label ||= item.label.slice(0, 80);
      continue;
    }
    emails.push({
      email: parsed.data,
      label: item.label.slice(0, 80),
      is_primary: !!item.is_primary,
    });
  }
  const phones: { number: string; label: string; is_primary: boolean }[] = [];
  for (const item of input.phones) {
    if (!item.number.replace(/\D/g, '')) continue;
    const parsed = phoneSchema.safeParse(item.number);
    if (!parsed.success) {
      ignored.push({ field: 'phone', value: item.number.trim(), reason: 'Telefone inválido.' });
      continue;
    }
    const found = phones.find((p) => p.number === parsed.data);
    if (found) {
      found.is_primary ||= !!item.is_primary;
      found.label ||= item.label.slice(0, 80);
      continue;
    }
    phones.push({
      number: parsed.data,
      label: item.label.slice(0, 80),
      is_primary: !!item.is_primary,
    });
  }
  for (const list of [emails, phones]) {
    const primary = list.findIndex((i) => i.is_primary);
    list.forEach((i, index) => (i.is_primary = index === (primary < 0 ? 0 : primary)));
  }
  return { name, company: input.company?.slice(0, 200), emails, phones, ignored };
}

async function unlink(tx: Transaction<DB>, tenantId: string, contactId: string) {
  await tx
    .deleteFrom('contact_external_links')
    .where('tenant_id', '=', tenantId)
    .where('contact_id', '=', contactId)
    .execute();
}

/** Applies the current state of one external record. Runs inside the caller's transaction. */
export async function pushExternalContact(
  tx: Transaction<DB>,
  scope: Scope,
  source: string,
  sourceLabel: string,
  externalId: string,
  input: z.infer<typeof itemSchema> & { deleted?: boolean },
): Promise<ContactPushResult> {
  const tenantId = scope.tenantId;
  await lockStorageTenant(tx, tenantId);
  const link = await tx
    .selectFrom('contact_external_links')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('source', '=', source)
    .where('external_id', '=', externalId)
    .executeTakeFirst();
  const result: ContactPushResult = {
    externalId,
    status: 'unchanged',
    contactId: link?.contact_id ?? null,
    ignored: [],
    conflicts: [],
  };
  const unlinkResult = async (status: ContactPushStatus, message?: string) => {
    if (link) {
      await unlink(tx, tenantId, link.contact_id);
      await audit(tx, {
        tenantId,
        actorId: null,
        action: 'contact.integration_unlinked',
        entityType: 'contact',
        entityId: link.contact_id,
        metadata: { source, external_id: externalId },
      });
    }
    return {
      ...result,
      status: link ? 'unlinked' : status,
      ...(message ? { message } : {}),
    } as ContactPushResult;
  };
  if (input.deleted) return unlinkResult('not_found');

  const data = normalize(input);
  result.ignored = data.ignored;
  if (data.name.length < 2) {
    result.ignored.push({ field: 'name', value: data.name, reason: 'Nome com menos de 2 letras.' });
    return { ...(await unlinkResult('skipped')), message: 'Informe o nome.' };
  }
  const hash = createHash('sha256')
    .update(
      JSON.stringify([sourceLabel, data.name, data.company ?? null, data.emails, data.phones]),
    )
    .digest('hex');
  if (link && link.payload_hash === hash) {
    await tx
      .updateTable('contact_external_links')
      .set({ synced_at: new Date(), source_label: sourceLabel })
      .where('tenant_id', '=', tenantId)
      .where('contact_id', '=', link.contact_id)
      .execute();
    return result;
  }

  // Tenant-wide contacts that already have one of the addresses, and their links.
  const owners = data.emails.length
    ? await tx
        .selectFrom('contact_emails as e')
        .innerJoin('contacts as c', (j) =>
          j.onRef('c.id', '=', 'e.contact_id').onRef('c.tenant_id', '=', 'e.tenant_id'),
        )
        .leftJoin('contact_external_links as l', (j) =>
          j.onRef('l.contact_id', '=', 'c.id').onRef('l.tenant_id', '=', 'c.tenant_id'),
        )
        .select([
          'e.email',
          'e.is_primary',
          'c.id as contact_id',
          'l.source',
          'l.external_id',
          'l.emails as managed',
        ])
        .where('e.tenant_id', '=', tenantId)
        .where('c.scope', '=', 'tenant')
        .where(
          'e.email',
          'in',
          data.emails.map((e) => e.email),
        )
        .execute()
    : [];
  let contactId = link?.contact_id ?? null;
  let status: ContactPushStatus = link ? 'updated' : 'created';
  if (!contactId) {
    const free = owners.filter((o) => !o.external_id);
    const primary = data.emails.find((e) => e.is_primary)?.email;
    const pick =
      free.find((o) => o.email === primary) ??
      free.sort((a, b) => a.contact_id.localeCompare(b.contact_id))[0];
    if (pick) {
      contactId = pick.contact_id;
      status = 'linked';
    }
  }
  const accepted: typeof data.emails = [];
  const taken: { contactId: string; email: string; managed: string[] }[] = [];
  for (const email of data.emails) {
    const owner = owners.find((o) => o.email === email.email);
    if (!owner || owner.contact_id === contactId) {
      accepted.push(email);
      continue;
    }
    if (owner.external_id && email.is_primary && !owner.is_primary) {
      taken.push({ contactId: owner.contact_id, email: email.email, managed: owner.managed ?? [] });
      accepted.push(email);
      continue;
    }
    result.conflicts.push({
      email: email.email,
      contactId: owner.contact_id,
      reason: owner.external_id
        ? `E-mail já vinculado a outro cadastro integrado (${owner.external_id}).`
        : 'E-mail já pertence a outro contato do APMail.',
    });
  }
  if (!accepted.length)
    return unlinkResult(
      'skipped',
      data.emails.length
        ? 'Nenhum e-mail disponível: todos pertencem a outros contatos.'
        : 'Sem e-mail válido.',
    );
  if (accepted.length && !accepted.some((e) => e.is_primary)) accepted[0]!.is_primary = true;

  for (const item of taken) {
    await tx
      .deleteFrom('contact_emails')
      .where('tenant_id', '=', tenantId)
      .where('contact_id', '=', item.contactId)
      .where('email', '=', item.email)
      .execute();
    await tx
      .updateTable('contact_external_links')
      .set({
        emails: item.managed.filter((e) => e !== item.email),
        payload_hash: '0'.repeat(64),
      })
      .where('tenant_id', '=', tenantId)
      .where('contact_id', '=', item.contactId)
      .execute();
    await tx
      .updateTable('contacts')
      .set({ version: sql`version+1`, updated_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', item.contactId)
      .execute();
  }

  const managedEmails = link?.emails ?? [];
  const managedPhones = link?.phones ?? [];
  const current = contactId
    ? await tx
        .selectFrom('contacts')
        .select(['phones', 'company'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', contactId)
        .executeTakeFirstOrThrow()
    : null;
  const localPhones = (
    (current?.phones ?? []) as { number: string; label: string; is_primary?: boolean }[]
  ).filter(
    (p) => !managedPhones.includes(p.number) && !data.phones.some((n) => n.number === p.number),
  );
  const phones = [
    ...data.phones,
    ...localPhones.map((p) => ({ ...p, is_primary: data.phones.length ? false : !!p.is_primary })),
  ].slice(0, 100);
  if (phones.length && !phones.some((p) => p.is_primary)) phones[0]!.is_primary = true;
  const values = {
    name: data.name,
    ...(data.company !== undefined ? { company: data.company } : {}),
    phones: asJson(phones),
    phone: phones.find((p) => p.is_primary)?.number ?? '',
    updated_at: new Date(),
  };
  if (contactId) {
    await tx
      .updateTable('contacts')
      .set({ ...values, version: sql`version+1` })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', contactId)
      .execute();
  } else {
    const token = await tx
      .selectFrom('integration_api_tokens')
      .select('created_by')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', scope.id)
      .executeTakeFirstOrThrow();
    contactId = (
      await tx
        .insertInto('contacts')
        .values({
          ...values,
          tenant_id: tenantId,
          created_by: token.created_by,
          scope: 'tenant',
          owner_user_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  }

  // Addresses: drop the ones the integration sent before and no longer sends; keep typed ones.
  const keep = new Set(accepted.map((e) => e.email));
  const stale = managedEmails.filter((e) => !keep.has(e));
  if (stale.length)
    await tx
      .deleteFrom('contact_emails')
      .where('tenant_id', '=', tenantId)
      .where('contact_id', '=', contactId)
      .where('email', 'in', stale)
      .execute();
  await tx
    .updateTable('contact_emails')
    .set({ is_primary: false })
    .where('tenant_id', '=', tenantId)
    .where('contact_id', '=', contactId)
    .execute();
  const existing = new Set(
    (
      await tx
        .selectFrom('contact_emails')
        .select('email')
        .where('tenant_id', '=', tenantId)
        .where('contact_id', '=', contactId)
        .execute()
    ).map((e) => e.email),
  );
  for (const email of accepted) {
    if (existing.has(email.email))
      await tx
        .updateTable('contact_emails')
        .set({ label: email.label, is_primary: email.is_primary })
        .where('tenant_id', '=', tenantId)
        .where('contact_id', '=', contactId)
        .where('email', '=', email.email)
        .execute();
    else
      await tx
        .insertInto('contact_emails')
        .values({
          tenant_id: tenantId,
          contact_id: contactId,
          email: email.email,
          label: email.label,
          is_primary: email.is_primary,
          agenda_user_id: null,
        })
        .execute();
  }
  const linkValues = {
    source_label: sourceLabel,
    emails: accepted.map((e) => e.email),
    phones: data.phones.map((p) => p.number),
    payload_hash: hash,
    token_id: scope.id,
    synced_at: new Date(),
  };
  if (link)
    await tx
      .updateTable('contact_external_links')
      .set(linkValues)
      .where('tenant_id', '=', tenantId)
      .where('contact_id', '=', contactId)
      .execute();
  else
    await tx
      .insertInto('contact_external_links')
      .values({
        ...linkValues,
        tenant_id: tenantId,
        contact_id: contactId,
        source,
        external_id: externalId,
      })
      .execute();
  await audit(tx, {
    tenantId,
    actorId: null,
    action: status === 'created' ? 'contact.created' : 'contact.updated',
    entityType: 'contact',
    entityId: contactId,
    metadata: {
      integration: source,
      external_id: externalId,
      status,
      email_count: accepted.length,
      conflicts: result.conflicts.length,
    },
  });
  return { ...result, status, contactId };
}

/** Integration data of a contact, with the company rule that makes it read-only. */
export async function contactIntegration(
  db: Database,
  tenantId: string,
  contactId: string,
): Promise<ContactIntegration | null> {
  const row = await db
    .selectFrom('contact_external_links as l')
    .innerJoin('tenants as t', 't.id', 'l.tenant_id')
    .select([
      'l.source',
      'l.source_label',
      'l.external_id',
      'l.synced_at',
      'l.emails',
      sql<boolean>`coalesce((t.settings->>'contacts_integrated_readonly')::boolean,false)`.as(
        'readonly',
      ),
    ])
    .where('l.tenant_id', '=', tenantId)
    .where('l.contact_id', '=', contactId)
    .executeTakeFirst();
  return row ? { ...row, synced_at: new Date(row.synced_at).toISOString() } : null;
}

/** Blocks changes to an integrated contact when the company keeps them read-only. */
export async function assertContactEditable(db: Database, tenantId: string, contactId: string) {
  const integration = await contactIntegration(db, tenantId, contactId);
  if (integration?.readonly)
    throw new ApiError(
      403,
      'contact_integrated',
      `Contato integrado ao ${integration.source_label}. Altere o cadastro no ${integration.source_label}.`,
    );
}

export function registerContactIntegration(app: FastifyInstance, r: Resources) {
  const access = integrationApiAccess(app, r);
  const rateLimit = {
    max: 600,
    timeWindow: '1 minute',
    keyGenerator: (req: FastifyRequest) => 'integration-contacts:' + access.scope(req).id,
  };
  const options = { onRequest: access.requirePermission('contacts:write'), config: { rateLimit } };
  const params = z.object({ source: sourceSchema, externalId: externalIdSchema });
  const notify = (tenantId: string) => r.io.to('tenant:' + tenantId).emit('directory:changed', {});
  const run = async (scope: Scope, fn: (tx: Transaction<DB>) => Promise<ContactPushResult>) => {
    const out = await r.db.transaction().execute(fn);
    if (!['unchanged', 'skipped', 'not_found'].includes(out.status)) notify(scope.tenantId);
    return out;
  };

  app.get('/api/integrations/contacts/:source/:externalId', options, async (req) => {
    const p = params.parse(req.params),
      scope = access.scope(req);
    const link = await r.db
      .selectFrom('contact_external_links as l')
      .innerJoin('contacts as c', (j) =>
        j.onRef('c.id', '=', 'l.contact_id').onRef('c.tenant_id', '=', 'l.tenant_id'),
      )
      .select(['l.contact_id', 'c.name', 'l.emails', 'l.phones', 'l.synced_at'])
      .where('l.tenant_id', '=', scope.tenantId)
      .where('l.source', '=', p.source)
      .where('l.external_id', '=', p.externalId)
      .executeTakeFirst();
    if (!link)
      return { success: true, data: { linked: false, externalId: p.externalId, contactId: null } };
    const emails = await r.db
      .selectFrom('contact_emails')
      .select(['email', 'label', 'is_primary'])
      .where('tenant_id', '=', scope.tenantId)
      .where('contact_id', '=', link.contact_id)
      .orderBy('is_primary', 'desc')
      .orderBy('email')
      .execute();
    return {
      success: true,
      data: {
        linked: true,
        externalId: p.externalId,
        contactId: link.contact_id,
        name: link.name,
        emails: emails.map((e) => ({ ...e, managed: link.emails.includes(e.email) })),
        syncedAt: new Date(link.synced_at).toISOString(),
      },
    };
  });

  app.put('/api/integrations/contacts/:source/:externalId', options, async (req) => {
    const p = params.parse(req.params),
      scope = access.scope(req),
      body = pushSchema.parse(req.body);
    const data = await run(scope, (tx) =>
      pushExternalContact(tx, scope, p.source, body.source_label, p.externalId, body),
    );
    return { success: true, data };
  });

  app.delete('/api/integrations/contacts/:source/:externalId', options, async (req) => {
    const p = params.parse(req.params),
      scope = access.scope(req);
    const data = await run(scope, (tx) =>
      pushExternalContact(tx, scope, p.source, 'Integração', p.externalId, {
        name: '',
        emails: [],
        phones: [],
        deleted: true,
      }),
    );
    return { success: true, data };
  });

  app.post(
    '/api/integrations/contacts/:source',
    { ...options, bodyLimit: 2 * 1024 * 1024 },
    async (req) => {
      const { source } = z.object({ source: sourceSchema }).parse(req.params),
        scope = access.scope(req),
        body = batchSchema.parse(req.body);
      const items: ContactPushResult[] = [];
      let changed = false;
      for (const item of body.items) {
        try {
          const out = await r.db.transaction().execute((tx) =>
            pushExternalContact(tx, scope, source, body.source_label, item.external_id, {
              ...item,
              name: item.name ?? '',
            }),
          );
          changed ||= !['unchanged', 'skipped', 'not_found'].includes(out.status);
          items.push(out);
        } catch (error) {
          req.log.warn({ err: error, externalId: item.external_id }, 'contact push failed');
          items.push({
            externalId: item.external_id,
            status: 'error',
            contactId: null,
            ignored: [],
            conflicts: [],
            message: 'Falha ao gravar o contato. Tente novamente.',
          });
        }
      }
      if (changed) notify(scope.tenantId);
      return { success: true, data: { items } };
    },
  );
}
