import { beforeAll, afterAll, expect, it } from 'vitest';
import { randomUUID, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Redis } from 'ioredis';
import { Emitter } from '@socket.io/redis-emitter';
import pino from 'pino';
import {
  createDb,
  createQueues,
  migrate,
  ensureLocalFolders,
  Storage,
  writeMailboxCredential,
  type DB,
} from '@apmail/db';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { socketRedisKey } from '@apmail/shared';
import type { Selectable } from 'kysely';
import { envSchema } from '../../src/env.js';
import { ingestMessage } from '../../src/imap/ingest-message.js';
import { handlePop3Sync } from '../../src/handlers/pop3-sync.js';
import { archiveCompletedMail } from '../../src/handlers/archive-completed-mail.js';
const url = process.env.DATABASE_URL_TEST!,
  redisUrl = process.env.REDIS_URL_TEST!;
if (
  !url ||
  !new URL(url).pathname.endsWith('_test') ||
  !['localhost', '127.0.0.1'].includes(new URL(url).hostname)
)
  throw Error('Dedicated local test database required');
if (
  !redisUrl ||
  !['localhost', '127.0.0.1'].includes(new URL(redisUrl).hostname) ||
  new URL(redisUrl).pathname !== '/9'
)
  throw Error('Dedicated local Redis /9 required');
const db = createDb(url),
  redis = new Redis(redisUrl, { maxRetriesPerRequest: null }),
  queues = createQueues(redisUrl);
const tenant = randomUUID(),
  owner = randomUUID(),
  boxId = randomUUID(),
  key = randomBytes(32).toString('base64');
const storagePath = join(tmpdir(), 'apmail-service-' + tenant);
const r = {
  db,
  redis,
  queues: queues.queues,
  storage: new Storage(storagePath, db),
  log: pino({ level: 'silent' }),
  io: new Emitter(redis, { key: socketRedisKey(redisUrl) }),
  env: envSchema.parse({
    NODE_ENV: 'test',
    DATABASE_URL: url,
    REDIS_URL: redisUrl,
    APP_URL: 'http://localhost:5173',
    SESSION_SECRET: key,
    CREDENTIALS_ENCRYPTION_KEY: key,
    STORAGE_DIR: storagePath,
  }),
};
let box: Selectable<DB['mailboxes']>,
  inbox: Selectable<DB['folders']>,
  uid = 0;
beforeAll(async () => {
  await migrate(url);
  await db.transaction().execute(async (tx) => {
    await tx
      .insertInto('tenants')
      .values({ id: tenant, name: 'Ingest service QA', slug: tenant })
      .execute();
    await tx
      .insertInto('users')
      .values({
        id: owner,
        email: owner + '@ingest.test',
        full_name: 'QA',
        password_hash: 'fixture',
      })
      .execute();
    await tx.insertInto('tenant_members').values({ tenant_id: tenant, user_id: owner }).execute();
    box = await tx
      .insertInto('mailboxes')
      .values({
        id: boxId,
        tenant_id: tenant,
        name: 'Individual',
        email_address: 'inbound@ingest.test',
        username: 'qa',
        imap_host: 'localhost',
        smtp_host: 'localhost',
        box_type: 'individual',
        owner_user_id: owner,
        queues_enabled: false,
        import_started_at: new Date('2026-01-01'),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await tx
      .insertInto('mailbox_members')
      .values({ tenant_id: tenant, mailbox_id: boxId, user_id: owner, role: 'editor' })
      .execute();
    inbox = await ensureLocalFolders(tx, tenant, boxId);
  });
});
afterAll(async () => {
  await queues.close();
  await redis.quit();
  await db.destroy();
});
async function incoming(
  options: {
    kind?: 'archive' | 'pop3';
    historical?: boolean;
    header?: string;
    extra?: string;
    internalDate?: Date;
  } = {},
) {
  const header = options.header ?? '<' + randomUUID() + '@ingest.test>';
  const raw = Buffer.from(
    'From: Customer <customer@ingest.test>\r\nTo: inbound@ingest.test\r\nMessage-ID: ' +
      header +
      '\r\nDate: Fri, 06 Nov 2026 12:00:00 GMT\r\nSubject: Service ' +
      header +
      '\r\n' +
      (options.extra ?? '') +
      'Content-Type: text/plain; charset=utf-8\r\n\r\nRequest\r\n',
  );
  const id = ++uid;
  const thread = await ingestMessage(
    r,
    box,
    inbox,
    {
      uid: id,
      seq: id,
      source: raw,
      size: raw.length,
      flags: new Set(),
      internalDate: options.internalDate ?? new Date('2026-11-06T12:00:00Z'),
    },
    options.kind
      ? { kind: options.kind, historical: options.historical ?? false, key: tenant + '-' + id }
      : undefined,
  );
  return db.selectFrom('threads').selectAll().where('id', '=', thread).executeTakeFirstOrThrow();
}
it('new live IMAP and POP inbound assign only the owner without starting service even with queues hidden', async () => {
  for (const kind of [undefined, 'pop3'] as const) {
    const thread = await incoming({ kind });
    expect(thread.assigned_to).toBe(owner);
    expect(thread.service_started_at).toBeNull();
    expect(thread.queue_status).toBe('to_reply');
  }
});
it('transports POP3 to the destination once, retaining MIME and blocking cycles', async () => {
  const raw = [
    'From: Customer <customer@ingest.test>',
    'To: source@transport.test',
    `Message-ID: <${randomUUID()}@transport.test>`,
    'Date: Fri, 06 Nov 2026 12:00:00 GMT',
    'Subject: POP transport',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="test"',
    '',
    '--test',
    'Content-Type: text/plain',
    '',
    'The original body',
    '--test',
    'Content-Type: text/plain; name="example.txt"',
    'Content-Disposition: attachment; filename="example.txt"',
    '',
    'attachment contents',
    '--test--',
    '',
  ].join('\r\n');
  const commands: string[] = [];
  const server = createServer((socket) => {
    socket.write('+OK test\r\n');
    const lines = createInterface({ input: socket });
    lines.on('line', (line) => {
      const command = line.split(' ')[0]!;
      commands.push(command);
      switch (command) {
        case 'USER':
        case 'PASS':
          socket.write('+OK\r\n');
          break;
        case 'UIDL':
          socket.write('+OK\r\n1 fixture\r\n.\r\n');
          break;
        case 'LIST':
          socket.write(`+OK\r\n1 ${Buffer.byteLength(raw)}\r\n.\r\n`);
          break;
        case 'RETR':
          socket.write(`+OK\r\n${raw}.\r\n`);
          break;
        case 'QUIT':
          socket.end('+OK\r\n');
          break;
        default:
          socket.write('-ERR unsupported\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (typeof address !== 'object' || !address) throw new Error('POP3 fixture unavailable');
    const setup = {
      tenant_id: tenant,
      username: 'qa',
      imap_host: '127.0.0.1',
      smtp_host: '127.0.0.1',
      receiving_protocol: 'pop3' as const,
    };
    const dest = await db
      .insertInto('mailboxes')
      .values({ ...setup, name: 'Destination', email_address: 'dest@transport.test' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const source = await db
      .insertInto('mailboxes')
      .values({
        ...setup,
        name: 'Source',
        email_address: 'source@transport.test',
        imap_port: address.port,
        imap_secure: false,
        status: 'active',
        box_type: 'transport',
        transport_destination_id: dest.id,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await writeMailboxCredential(db, tenant, source.id, 'fixture', key);
    await expect(
      db
        .updateTable('mailboxes')
        .set({ box_type: 'transport', transport_destination_id: source.id })
        .where('id', '=', dest.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      db
        .updateTable('mailboxes')
        .set({ transport_destination_id: source.id })
        .where('id', '=', source.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
    const resources = {
      ...r,
      env: { ...r.env, NODE_ENV: 'development' as const, ALLOW_INSECURE_TLS_HOSTS: '127.0.0.1' },
    };
    await handlePop3Sync(resources, source);
    await handlePop3Sync(resources, source);
    const messages = await db
      .selectFrom('messages')
      .selectAll()
      .where('mailbox_id', 'in', [source.id, dest.id])
      .execute();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      mailbox_id: dest.id,
      transport_origin_address: source.email_address,
      from_address: 'customer@ingest.test',
      subject: 'POP transport',
      message_at: new Date('2026-11-06T12:00:00Z'),
    });
    expect(messages[0]!.body_text).toContain('The original body');
    const attachments = await db
      .selectFrom('attachments')
      .select('filename')
      .where('message_id', '=', messages[0]!.id)
      .execute();
    expect(attachments).toEqual([{ filename: 'example.txt' }]);
    expect(commands.filter((command) => command === 'RETR')).toHaveLength(1);
    expect(commands).not.toContain('DELE');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
it('archives old completed POP conversations from their last receipt and keeps their status', async () => {
  const pop = await db
    .insertInto('mailboxes')
    .values({
      tenant_id: tenant,
      name: 'Arquivo QA',
      email_address: 'arquivo@ingest.test',
      username: 'qa',
      imap_host: 'localhost',
      smtp_host: 'localhost',
      receiving_protocol: 'pop3',
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await ensureLocalFolders(db, tenant, pop.id);
  await db
    .updateTable('tenants')
    .set({ settings: { archive_completed_after_days: 30 } })
    .where('id', '=', tenant)
    .execute();
  const add = async (daysAgo: number, status: 'done' | 'to_reply') => {
    const date = new Date(Date.now() - daysAgo * 86400000);
    const thread = await db
      .insertInto('threads')
      .values({
        tenant_id: tenant,
        mailbox_id: pop.id,
        queue_status: status,
        last_inbound_at: date,
        manual_done_at: status === 'done' ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('messages')
      .values({
        tenant_id: tenant,
        mailbox_id: pop.id,
        thread_id: thread.id,
        folder_id: folder.id,
        direction: 'inbound',
        message_id_header: randomUUID(),
        message_at: date,
      })
      .execute();
    return thread.id;
  };
  const old = await add(31, 'done'),
    recent = await add(29, 'done'),
    pending = await add(40, 'to_reply');
  await archiveCompletedMail(r);
  await archiveCompletedMail(r);
  const archive = await db
    .selectFrom('folders')
    .select('id')
    .where('mailbox_id', '=', pop.id)
    .where('name', '=', 'Arquivados')
    .executeTakeFirstOrThrow();
  const messages = await db
    .selectFrom('messages')
    .select(['thread_id', 'folder_id'])
    .where('mailbox_id', '=', pop.id)
    .execute();
  expect(new Map(messages.map((m) => [m.thread_id, m.folder_id]))).toEqual(
    new Map([
      [old, archive.id],
      [recent, folder.id],
      [pending, folder.id],
    ]),
  );
  const thread = await db
    .selectFrom('threads')
    .select(['queue_status', 'auto_archived_at'])
    .where('id', '=', old)
    .executeTakeFirstOrThrow();
  expect(thread.queue_status).toBe('done');
  expect(thread.auto_archived_at).toBeInstanceOf(Date);
});
it('old IMAP history and archive imports keep existing assignments untouched', async () => {
  for (const options of [
    { internalDate: new Date('2025-12-01') },
    { kind: 'archive' as const, historical: false },
    { kind: 'pop3' as const, historical: true },
  ]) {
    const thread = await incoming(options);
    expect(thread.assigned_to).toBeNull();
    expect(thread.service_started_at).toBeNull();
  }
});
it('automated messages and second-folder copies do not retroactively claim service ownership', async () => {
  expect((await incoming({ extra: 'Auto-Submitted: auto-generated\r\n' })).assigned_to).toBeNull();
  const header = '<' + randomUUID() + '@ingest.test>',
    first = await incoming({ header });
  await db
    .updateTable('threads')
    .set({ assigned_to: null, assigned_at: null })
    .where('id', '=', first.id)
    .execute();
  const copy = await incoming({ header });
  expect(copy.id).toBe(first.id);
  expect(copy.assigned_to).toBeNull();
});
