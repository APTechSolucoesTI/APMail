import { beforeAll, afterAll, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { createDb, migrate } from '@apmail/db';
import { Redis } from 'ioredis';
import { buildApp } from '../../src/app.js';
import { envSchema } from '../../src/env.js';
import { hashToken } from '../../src/plugins/auth.js';

const url = process.env.DATABASE_URL_TEST!;
if (!url || !new URL(url).pathname.endsWith('_test')) throw Error('Banco TEST obrigatório');
const db = createDb(url);
const redis = new Redis(process.env.REDIS_URL_TEST!);
const tenant = randomUUID(),
  foreignTenant = randomUUID();
const origin = 'http://localhost:5173';
const config = envSchema.parse({
  NODE_ENV: 'test',
  DATABASE_URL: url,
  REDIS_URL: process.env.REDIS_URL_TEST,
  APP_URL: origin,
  SESSION_SECRET: randomBytes(32).toString('base64'),
  CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
});
const app = await buildApp(config);
type User = { id: string; email: string; cookie: string };
let owner: User, foreignOwner: User, secret: string;

async function user(tid = tenant, role: 'owner' | 'member' = 'member'): Promise<User> {
  const id = randomUUID(),
    email = id + '@contacts-sync.test';
  await db
    .insertInto('users')
    .values({ id, email, full_name: 'Pessoa QA', password_hash: 'fixture', current_tenant_id: tid })
    .execute();
  await db.insertInto('tenant_members').values({ tenant_id: tid, user_id: id, role }).execute();
  const raw = randomBytes(32).toString('base64url');
  await db
    .insertInto('sessions')
    .values({ user_id: id, token_hash: hashToken(raw), expires_at: new Date(Date.now() + 3600000) })
    .execute();
  return { id, email, cookie: 'apmail_session=' + encodeURIComponent(app.signCookie(raw)) };
}
function web(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  payload?: unknown,
  who = owner,
) {
  return app.inject({
    method,
    url: '/api' + path,
    headers: {
      cookie: who.cookie,
      origin,
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
}
async function token(permissions: string[], who = owner) {
  const created = await web(
    'POST',
    '/integrations/api-tokens',
    { name: 'Curciol QA', expires_in_days: null },
    who,
  );
  expect(created.statusCode, created.body).toBe(201);
  const key = created.json<{ id: string; token: string }>();
  const configured = await web(
    'PUT',
    '/integrations/api-tokens/' + key.id + '/access',
    { permissions, user_ids: [] },
    who,
  );
  expect(configured.statusCode, configured.body).toBe(200);
  return key.token;
}
function api(
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  path: string,
  payload?: unknown,
  key = secret,
) {
  return app.inject({
    method,
    url: '/api/integrations/contacts/' + path,
    headers: {
      authorization: 'Bearer ' + key,
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
}
const push = (id: string, body: Record<string, unknown>, key = secret) =>
  api('PUT', 'curciol/' + id, { source_label: 'Curciol', ...body }, key);
const data = (r: { json: <T>() => T }) =>
  r.json<{
    data: {
      status: string;
      contactId: string;
      conflicts: { email: string }[];
      ignored: { field: string }[];
    };
  }>().data;
async function emails(contactId: string) {
  return (
    await db
      .selectFrom('contact_emails')
      .select(['email', 'is_primary'])
      .where('contact_id', '=', contactId)
      .orderBy('email')
      .execute()
  ).map((e) => (e.is_primary ? '*' : '') + e.email);
}

beforeAll(async () => {
  await migrate(url);
  await app.ready();
  await db
    .insertInto('tenants')
    .values([
      { id: tenant, name: 'Curciol QA', slug: 'contacts-sync-' + tenant },
      { id: foreignTenant, name: 'Outra QA', slug: 'contacts-sync-' + foreignTenant },
    ])
    .execute();
  owner = await user(tenant, 'owner');
  foreignOwner = await user(foreignTenant, 'owner');
  secret = await token(['contacts:write']);
}, 30000);
afterAll(async () => {
  await app.close();
  await redis.quit();
  await db.destroy();
});

it('exige a permissão contacts:write e não aceita chave sem a rota', async () => {
  const other = await token([]);
  expect((await push('1', { name: 'Sem rota', emails: [] }, other)).statusCode).toBe(403);
  expect(
    (await push('1', { name: 'Sem chave', emails: [] }, 'apmail_api_' + 'x'.repeat(43))).statusCode,
  ).toBe(401);
});

it('cria, atualiza de forma idempotente e preserva e-mails digitados no APMail', async () => {
  const first = await push('100', {
    name: 'Maria  Cliente',
    emails: [
      { email: 'Maria@Cliente.test', label: 'Principal', is_primary: true },
      { email: 'invalido@', label: '' },
      { email: 'financeiro@cliente.test', label: 'Financeiro' },
    ],
    phones: [{ number: '(19) 99876-5432', label: '', is_primary: true }, { number: '123' }],
  });
  expect(first.statusCode, first.body).toBe(200);
  const created = data(first);
  expect(created.status).toBe('created');
  expect(created.ignored.map((i) => i.field).sort()).toEqual(['email', 'phone']);
  expect(await emails(created.contactId)).toEqual([
    'financeiro@cliente.test',
    '*maria@cliente.test',
  ]);
  const contact = await db
    .selectFrom('contacts')
    .selectAll()
    .where('id', '=', created.contactId)
    .executeTakeFirstOrThrow();
  expect(contact).toMatchObject({
    name: 'Maria Cliente',
    scope: 'tenant',
    phone: '+5519998765432',
    created_by: owner.id,
  });

  const again = data(
    await push('100', {
      name: 'Maria  Cliente',
      emails: [
        { email: 'Maria@Cliente.test', label: 'Principal', is_primary: true },
        { email: 'invalido@', label: '' },
        { email: 'financeiro@cliente.test', label: 'Financeiro' },
      ],
      phones: [{ number: '(19) 99876-5432', label: '', is_primary: true }, { number: '123' }],
    }),
  );
  expect(again.status).toBe('unchanged');

  // e-mail digitado no APMail com a preferência desligada
  const typed = await web('POST', '/contacts/' + created.contactId + '/emails', {
    email: 'pessoal@maria.test',
  });
  expect(typed.statusCode, typed.body).toBe(200);

  const updated = data(
    await push('100', {
      name: 'Maria Cliente Silva',
      emails: [{ email: 'maria@cliente.test', label: '', is_primary: true }],
      phones: [],
    }),
  );
  expect(updated.status).toBe('updated');
  expect(await emails(created.contactId)).toEqual(['*maria@cliente.test', 'pessoal@maria.test']);
  const detail = await web('GET', '/contacts/' + created.contactId);
  expect(detail.json()).toMatchObject({
    name: 'Maria Cliente Silva',
    integration: {
      source: 'curciol',
      source_label: 'Curciol',
      external_id: '100',
      readonly: false,
    },
  });
});

it('vincula o contato avulso que já tem o e-mail (prospect vira cliente)', async () => {
  const prospect = await web('POST', '/contacts', {
    name: 'Prospect Avulso',
    emails: [{ email: 'prospect@empresa.test', label: '', is_primary: true }],
    notes: 'Cadastrado no APMail',
  });
  expect(prospect.statusCode, prospect.body).toBe(201);
  const id = prospect.json<{ id: string }>().id;
  const linked = data(
    await push('200', {
      name: 'Empresa Cliente Ltda',
      emails: [
        { email: 'prospect@empresa.test', label: '', is_primary: true },
        { email: 'contas@empresa.test', label: 'Contas' },
      ],
    }),
  );
  expect(linked).toMatchObject({ status: 'linked', contactId: id });
  expect(await emails(id)).toEqual(['contas@empresa.test', '*prospect@empresa.test']);
  const contact = await db
    .selectFrom('contacts')
    .select(['name', 'notes'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  expect(contact).toEqual({ name: 'Empresa Cliente Ltda', notes: 'Cadastrado no APMail' });
});

it('registra conflito sem tirar e-mail de contato avulso ou de outro cadastro', async () => {
  const avulso = await web('POST', '/contacts', {
    name: 'Outro Avulso',
    emails: [{ email: 'compartilhado@escritorio.test', label: '', is_primary: true }],
  });
  const avulsoId = avulso.json<{ id: string }>().id;
  await web('POST', '/contacts', {
    name: 'Terceiro Avulso',
    emails: [{ email: 'terceiro@escritorio.test', label: '', is_primary: true }],
  });
  // o principal define o avulso vinculado; o outro e-mail fica em conflito
  const out = data(
    await push('300', {
      name: 'Pessoa Com Conflito',
      emails: [
        { email: 'compartilhado@escritorio.test', label: '', is_primary: true },
        { email: 'terceiro@escritorio.test', label: '' },
      ],
    }),
  );
  expect(out.status).toBe('linked');
  expect(out.contactId).toBe(avulsoId);
  expect(out.conflicts.map((c) => c.email)).toEqual(['terceiro@escritorio.test']);

  // outro cadastro da Curciol com o mesmo e-mail como secundário: conflito
  const second = data(
    await push('301', {
      name: 'Segunda Pessoa',
      emails: [
        { email: 'segunda@escritorio.test', label: '', is_primary: true },
        { email: 'compartilhado@escritorio.test', label: '' },
      ],
    }),
  );
  expect(second.status).toBe('created');
  expect(second.conflicts.map((c) => c.email)).toEqual(['compartilhado@escritorio.test']);
  // somente e-mails em conflito: nada é criado
  const none = data(
    await push('302', {
      name: 'Só Conflito',
      emails: [{ email: 'compartilhado@escritorio.test' }],
    }),
  );
  expect(none.status).toBe('skipped');
  expect(none.contactId).toBeNull();
});

it('o principal de um cadastro vence o secundário de outro cadastro integrado', async () => {
  const a = data(
    await push('400', {
      name: 'Titular A',
      emails: [
        { email: 'a@familia.test', label: '', is_primary: true },
        { email: 'casa@familia.test', label: '' },
      ],
    }),
  );
  const b = data(
    await push('401', {
      name: 'Titular B',
      emails: [{ email: 'casa@familia.test', label: '', is_primary: true }],
    }),
  );
  expect(b.status).toBe('created');
  expect(b.conflicts).toEqual([]);
  expect(await emails(a.contactId)).toEqual(['*a@familia.test']);
  expect(await emails(b.contactId)).toEqual(['*casa@familia.test']);
  // o cadastro A, reenviado, agora registra o conflito em vez de retomar o e-mail
  const again = data(
    await push('400', {
      name: 'Titular A',
      emails: [
        { email: 'a@familia.test', label: '', is_primary: true },
        { email: 'casa@familia.test', label: '' },
      ],
    }),
  );
  expect(again.status).toBe('updated');
  expect(again.conflicts.map((c) => c.email)).toEqual(['casa@familia.test']);
});

it('com a preferência ligada, contato integrado fica somente leitura e o avulso continua editável', async () => {
  const integrated = data(
    await push('500', {
      name: 'Cliente Travado',
      emails: [{ email: 'travado@cliente.test', is_primary: true }],
    }),
  );
  const loose = (
    await web('POST', '/contacts', {
      name: 'Avulso Livre',
      emails: [{ email: 'livre@avulso.test', label: '', is_primary: true }],
    })
  ).json<{ id: string }>().id;
  const settings = await web('PATCH', '/tenant', {
    settings: { contacts_integrated_readonly: true },
  });
  expect(settings.statusCode, settings.body).toBe(200);
  const detail = (await web('GET', '/contacts/' + integrated.contactId)).json<{
    version: number;
    integration: { readonly: boolean };
  }>();
  expect(detail.integration.readonly).toBe(true);
  const edit = await web('PUT', '/contacts/' + integrated.contactId, {
    name: 'Outro Nome',
    emails: [{ email: 'travado@cliente.test', label: '', is_primary: true }],
    expected_version: detail.version,
  });
  expect(edit.statusCode).toBe(403);
  expect(edit.json()).toMatchObject({ error: { code: 'contact_integrated' } });
  expect(
    (await web('POST', '/contacts/' + integrated.contactId + '/emails', { email: 'x@y.test' }))
      .statusCode,
  ).toBe(403);
  expect((await web('DELETE', '/contacts/' + integrated.contactId)).statusCode).toBe(403);
  // apelido individual continua permitido
  expect(
    (
      await web('PATCH', '/contacts/' + integrated.contactId + '/nickname', {
        nickname: 'Travadinho',
      })
    ).statusCode,
  ).toBe(200);
  const list = await web('GET', '/contacts?search=Travado');
  expect(
    list.json<{ items: { integration_label: string; integration_readonly: boolean }[] }>().items[0],
  ).toMatchObject({
    integration_label: 'Curciol',
    integration_readonly: true,
  });
  const looseDetail = (await web('GET', '/contacts/' + loose)).json<{ version: number }>();
  const looseEdit = await web('PUT', '/contacts/' + loose, {
    name: 'Avulso Livre Editado',
    emails: [{ email: 'livre@avulso.test', label: '', is_primary: true }],
    expected_version: looseDetail.version,
  });
  expect(looseEdit.statusCode, looseEdit.body).toBe(200);
  // a integração continua atualizando
  expect(
    data(
      await push('500', {
        name: 'Cliente Travado Novo',
        emails: [{ email: 'travado@cliente.test', is_primary: true }],
      }),
    ).status,
  ).toBe('updated');
  await web('PATCH', '/tenant', { settings: { contacts_integrated_readonly: false } });
});

it('exclusão na origem desvincula sem apagar o contato e o lote isola cada cadastro', async () => {
  const created = data(
    await push('600', {
      name: 'Ex Cliente',
      emails: [{ email: 'ex@cliente.test', is_primary: true }],
    }),
  );
  const removed = await api('DELETE', 'curciol/600');
  expect(removed.json()).toMatchObject({
    data: { status: 'unlinked', contactId: created.contactId },
  });
  expect(await emails(created.contactId)).toEqual(['*ex@cliente.test']);
  expect((await api('GET', 'curciol/600')).json()).toMatchObject({ data: { linked: false } });
  expect((await api('DELETE', 'curciol/600')).json()).toMatchObject({
    data: { status: 'not_found' },
  });

  const batch = await api('POST', 'curciol', {
    source_label: 'Curciol',
    items: [
      {
        external_id: '700',
        name: 'Lote Um',
        emails: [{ email: 'um@lote.test', is_primary: true }],
      },
      { external_id: '701', name: 'X', emails: [{ email: 'dois@lote.test' }] },
      {
        external_id: '702',
        name: 'Lote Sem Email',
        emails: [],
        phones: [{ number: '11 3333-4444' }],
      },
      { external_id: '600', deleted: true },
    ],
  });
  expect(batch.statusCode, batch.body).toBe(200);
  expect(
    batch.json<{ data: { items: { status: string }[] } }>().data.items.map((i) => i.status),
  ).toEqual(['created', 'skipped', 'skipped', 'not_found']);
  const link = await api('GET', 'curciol/700');
  expect(link.json()).toMatchObject({
    data: { linked: true, emails: [{ email: 'um@lote.test', managed: true }] },
  });
});

it('isola empresas: a chave de outra empresa não enxerga nem altera os vínculos', async () => {
  const foreignKey = await token(['contacts:write'], foreignOwner);
  expect((await api('GET', 'curciol/100', undefined, foreignKey)).json()).toMatchObject({
    data: { linked: false },
  });
  const out = data(
    await push(
      '100',
      { name: 'Outra Maria', emails: [{ email: 'maria@cliente.test', is_primary: true }] },
      foreignKey,
    ),
  );
  expect(out.status).toBe('created');
  const mine = await db
    .selectFrom('contact_external_links')
    .select(['tenant_id', 'contact_id'])
    .where('external_id', '=', '100')
    .where('tenant_id', 'in', [tenant, foreignTenant])
    .execute();
  expect(new Set(mine.map((m) => m.tenant_id))).toEqual(new Set([tenant, foreignTenant]));
});
