import { beforeAll, afterAll, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createDb } from '../../src/client.js';
import { migrate } from '../../src/migrate.js';
import { operatorThreadPredicate } from '../../src/domain/service-access.js';

const url = process.env.DATABASE_URL_TEST!;
if (!url || !new URL(url).pathname.endsWith('_test'))
  throw Error('Dedicated test database required');
const db = createDb(url);
const tenant = randomUUID();
const users = { operator: randomUUID(), other: randomUUID(), admin: randomUUID() };
let box = '',
  folder = '';
beforeAll(async () => {
  await migrate(url);
  await db.insertInto('tenants').values({ id: tenant, name: 'QA', slug: tenant }).execute();
  for (const [name, id] of Object.entries(users)) {
    await db
      .insertInto('users')
      .values({ id, email: id + '@example.test', full_name: name, password_hash: 'x' })
      .execute();
    await db
      .insertInto('tenant_members')
      .values({ tenant_id: tenant, user_id: id, role: 'member' })
      .execute();
  }
  box = (
    await db
      .insertInto('mailboxes')
      .values({
        tenant_id: tenant,
        name: 'Contato',
        email_address: randomUUID() + '@example.test',
        receiving_protocol: 'imap',
        username: 'qa',
        imap_host: 'localhost',
        smtp_host: 'localhost',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
  for (const [user, role] of [
    [users.operator, 'editor'],
    [users.other, 'editor'],
    [users.admin, 'mailbox_admin'],
  ] as const)
    await db
      .insertInto('mailbox_members')
      .values({ tenant_id: tenant, mailbox_id: box, user_id: user, role })
      .execute();
  folder = (
    await db
      .insertInto('folders')
      .values({
        tenant_id: tenant,
        mailbox_id: box,
        name: 'INBOX',
        imap_path: 'INBOX',
        special_use: 'inbox',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
}, 30000);
afterAll(async () => db.destroy());

const thread = async (assigned: string | null = null) =>
  (
    await db
      .insertInto('threads')
      .values({ tenant_id: tenant, mailbox_id: box, subject: 'QA', assigned_to: assigned })
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
const message = (threadId: string, minute: number, seen: boolean | null, uid: number) =>
  db
    .insertInto('messages')
    .values({
      tenant_id: tenant,
      mailbox_id: box,
      thread_id: threadId,
      folder_id: folder,
      direction: 'inbound',
      source_kind: 'imap',
      message_id_header: '<' + randomUUID() + '@qa>',
      message_at: new Date(Date.UTC(2026, 11, 1, 12, minute)),
      from_address: 'cliente@example.test',
      imap_uid: String(uid),
      imap_seen: seen,
    } as never)
    .execute();
const apply = async (id: string) => {
  await sql`select apply_imap_read_state(${tenant}::uuid, ${[id]}::uuid[])`.execute(db);
  return (
    await db
      .selectFrom('threads')
      .select('last_read_at')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).last_read_at;
};

it('derives the shared read marker from provider \\Seen flags and respects pending local changes', async () => {
  const all = await thread();
  await message(all, 1, true, 1);
  await message(all, 2, true, 2);
  expect((await apply(all))?.toISOString()).toBe('2026-12-01T12:02:00.000Z');

  const partial = await thread();
  await message(partial, 1, true, 3);
  await message(partial, 2, false, 4);
  await message(partial, 3, true, 5);
  // Unread from the oldest unseen message on: the earlier one stays read.
  expect((await apply(partial))?.toISOString()).toBe('2026-12-01T12:01:59.999Z');

  const unknown = await thread();
  await message(unknown, 1, null, 6);
  expect(await apply(unknown)).toBeNull();

  const pending = await thread();
  await message(pending, 1, false, 7);
  await db
    .updateTable('threads')
    .set({ last_read_at: new Date('2026-12-01T13:00:00Z') })
    .where('id', '=', pending)
    .execute();
  await db
    .updateTable('messages')
    .set({ seen_sync_pending_at: new Date() })
    .where('thread_id', '=', pending)
    .execute();
  // A local read still being stored on the provider wins over the stale remote flag.
  expect((await apply(pending))?.toISOString()).toBe('2026-12-01T13:00:00.000Z');
});

it('applies the mailbox operator visibility: all, own, own plus unassigned', async () => {
  const mine = await thread(users.operator),
    others = await thread(users.other),
    unassigned = await thread(null);
  const visible = async (user: string) => {
    const rows = await db
      .selectFrom('threads as t')
      .select('t.id')
      .where('t.id', 'in', [mine, others, unassigned])
      .where(operatorThreadPredicate(tenant, user, sql`t.id`, sql`t.mailbox_id`))
      .execute();
    return new Set(rows.map((r) => r.id));
  };
  const policy = (value: 'all' | 'own' | 'own_unassigned') =>
    db.updateTable('mailboxes').set({ operator_visibility: value }).where('id', '=', box).execute();
  await policy('all');
  expect(await visible(users.operator)).toEqual(new Set([mine, others, unassigned]));
  await policy('own');
  expect(await visible(users.operator)).toEqual(new Set([mine]));
  await policy('own_unassigned');
  expect(await visible(users.operator)).toEqual(new Set([mine, unassigned]));
  // Mailbox admins are never restricted.
  expect(await visible(users.admin)).toEqual(new Set([mine, others, unassigned]));
  // Assigning the unassigned ticket to someone else hides it from the operator.
  await db
    .updateTable('threads')
    .set({ assigned_to: users.other })
    .where('id', '=', unassigned)
    .execute();
  expect(await visible(users.operator)).toEqual(new Set([mine]));
});
