import { beforeAll, afterAll, it, expect } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImapFlow } from 'imapflow';
import { Redis } from 'ioredis';
import { Emitter } from '@socket.io/redis-emitter';
import pino from 'pino';
import { socketRedisKey } from '@apmail/shared';
import { createDb, createQueues, migrate, Storage, writeMailboxCredential } from '@apmail/db';
import { envSchema } from '../../src/env.js';
import { handleMailboxSync } from '../../src/handlers/mailbox-sync.js';
import { handlePushSeen } from '../../src/imap/seen-sync.js';
import { queueImapSeen } from '../../../api/src/modules/mail.js';

// Real IMAP server (GreenMail from docker-compose.dev.yml); never a customer account.
const databaseUrl = process.env.DATABASE_URL_TEST!,
  redisUrl = process.env.REDIS_URL_TEST!;
if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith('_test'))
  throw new Error('Banco de teste exclusivo obrigatório.');
const host = process.env.TEST_MAIL_HOST ?? 'localhost',
  port = Number(process.env.TEST_IMAP_PORT ?? 3143),
  account = 'suporte@apmail.local',
  password = 'Senha123';
const key = randomBytes(32).toString('base64'),
  suffix = randomUUID(),
  tenantId = randomUUID(),
  boxId = randomUUID(),
  folderPath = 'QA-Seen-' + suffix;
const env = envSchema.parse({
  NODE_ENV: 'development',
  DATABASE_URL: databaseUrl,
  REDIS_URL: redisUrl,
  APP_URL: 'http://localhost:5173',
  SESSION_SECRET: key,
  CREDENTIALS_ENCRYPTION_KEY: key,
  ALLOW_INSECURE_TLS_HOSTS: 'localhost,127.0.0.1,' + host,
  STORAGE_DIR: join(tmpdir(), 'apmail-seen-' + suffix),
});
const db = createDb(databaseUrl),
  queues = createQueues(redisUrl),
  redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
const r = {
  db,
  queues: queues.queues,
  redis,
  io: new Emitter(redis, { key: socketRedisKey(redisUrl) }),
  env,
  storage: new Storage(env.STORAGE_DIR, db),
  log: pino({ level: 'silent' }),
};
const subjects = ['ja-lido', 'nao-lido', 'outro-nao-lido'].map((s) => s + '-' + suffix);

async function provider<T>(work: (imap: ImapFlow) => Promise<T>): Promise<T> {
  const imap = new ImapFlow({
    host,
    port,
    secure: false,
    auth: { user: account, pass: password },
    logger: false,
  });
  await imap.connect();
  try {
    return await work(imap);
  } finally {
    await imap.logout().catch(() => undefined);
  }
}
const uidOf = async (imap: ImapFlow, subject: string) =>
  ((await imap.search({ subject }, { uid: true })) || [])[0]!;
const remoteSeen = (subject: string) =>
  provider(async (imap) => {
    const lock = await imap.getMailboxLock(folderPath);
    try {
      const uid = await uidOf(imap, subject);
      const [m] = await imap.fetchAll([uid], { uid: true, flags: true }, { uid: true });
      return m!.flags!.has('\\Seen');
    } finally {
      lock.release();
    }
  });
const setRemote = (subject: string, seen: boolean) =>
  provider(async (imap) => {
    const lock = await imap.getMailboxLock(folderPath);
    try {
      const uid = await uidOf(imap, subject);
      if (seen) await imap.messageFlagsAdd([uid], ['\\Seen'], { uid: true });
      else await imap.messageFlagsRemove([uid], ['\\Seen'], { uid: true });
    } finally {
      lock.release();
    }
  });
const local = async (subject: string) => {
  const row = await db
    .selectFrom('messages as m')
    .innerJoin('threads as t', 't.id', 'm.thread_id')
    .select([
      'm.thread_id',
      'm.imap_seen',
      'm.seen_sync_pending_at',
      't.last_read_at',
      'm.message_at',
    ])
    .where('m.mailbox_id', '=', boxId)
    .where('m.subject', '=', subject)
    .where('m.deleted_at', 'is', null)
    .executeTakeFirstOrThrow();
  return {
    ...row,
    unread: !row.last_read_at || row.last_read_at < row.message_at,
  };
};
const sync = async () => {
  // Force the flags reconciliation as well (servers without CONDSTORE).
  await db
    .updateTable('mailboxes')
    .set({ last_reconciled_at: null })
    .where('id', '=', boxId)
    .execute();
  expect(await handleMailboxSync(r, boxId, 'qa-' + randomUUID())).not.toBe('skipped');
};
const markLocally = async (subject: string, seen: boolean) => {
  const { thread_id } = await local(subject);
  await db
    .updateTable('threads')
    .set({ last_read_at: seen ? new Date() : null })
    .where('id', '=', thread_id)
    .execute();
  await queueImapSeen(r as never, tenantId, boxId, [thread_id], seen);
};

beforeAll(async () => {
  await migrate(databaseUrl);
  await provider(async (imap) => {
    await imap.mailboxCreate(folderPath);
    for (const [i, subject] of subjects.entries())
      await imap.append(
        folderPath,
        [
          'From: Cliente <cliente@cliente.local>',
          'To: ' + account,
          'Subject: ' + subject,
          'Message-ID: <' + subject + '@cliente.local>',
          'Date: ' + new Date(Date.UTC(2026, 10, 30, 10, i)).toUTCString(),
          'Content-Type: text/plain; charset=utf-8',
          '',
          'Mensagem de teste ' + subject,
        ].join('\r\n'),
        i === 0 ? ['\\Seen'] : [],
      );
  });
  await db
    .insertInto('tenants')
    .values({ id: tenantId, name: 'Seen QA', slug: 'seen-' + suffix })
    .execute();
  await db
    .insertInto('mailboxes')
    .values({
      id: boxId,
      tenant_id: tenantId,
      name: 'Seen QA',
      email_address: account,
      imap_host: host,
      imap_port: port,
      imap_secure: false,
      smtp_host: host,
      smtp_port: 3025,
      smtp_secure: false,
      username: account,
      status: 'active',
      sync_since: null,
    })
    .execute();
  await writeMailboxCredential(db, tenantId, boxId, password, key);
}, 60000);
afterAll(async () => {
  await provider((imap) => imap.mailboxDelete(folderPath)).catch(() => undefined);
  await queues.close();
  await redis.quit();
  await db.destroy();
});

it('importa o estado de leitura real do IMAP sem marcar nada como lido no provedor', async () => {
  await sync();
  const [read, unread] = [await local(subjects[0]!), await local(subjects[1]!)];
  expect(read.imap_seen).toBe(true);
  expect(read.unread).toBe(false);
  expect(unread.imap_seen).toBe(false);
  expect(unread.unread).toBe(true);
  // Downloading the content (BODY.PEEK) did not set \Seen.
  expect(await remoteSeen(subjects[1]!)).toBe(false);
  expect(await remoteSeen(subjects[2]!)).toBe(false);
}, 60000);

it('leitura e não lida no APMail vão para o provedor só como \\Seen', async () => {
  await markLocally(subjects[1]!, true);
  expect((await local(subjects[1]!)).seen_sync_pending_at).not.toBeNull();
  await handlePushSeen(r, boxId, 'qa-' + randomUUID());
  expect(await remoteSeen(subjects[1]!)).toBe(true);
  expect((await local(subjects[1]!)).seen_sync_pending_at).toBeNull();
  // Untouched messages keep their own state.
  expect(await remoteSeen(subjects[2]!)).toBe(false);
  await markLocally(subjects[1]!, false);
  await handlePushSeen(r, boxId, 'qa-' + randomUUID());
  expect(await remoteSeen(subjects[1]!)).toBe(false);
}, 60000);

it('mudanças feitas em outro cliente IMAP chegam ao APMail sem baixar o conteúdo de novo', async () => {
  const before = await db
    .selectFrom('messages')
    .select('id')
    .where('mailbox_id', '=', boxId)
    .where('deleted_at', 'is', null)
    .execute();
  await setRemote(subjects[0]!, false);
  await setRemote(subjects[2]!, true);
  await sync();
  expect((await local(subjects[0]!)).unread).toBe(true);
  expect((await local(subjects[2]!)).unread).toBe(false);
  const after = await db
    .selectFrom('messages')
    .select('id')
    .where('mailbox_id', '=', boxId)
    .where('deleted_at', 'is', null)
    .execute();
  expect(after.map((m) => m.id).sort()).toEqual(before.map((m) => m.id).sort());
}, 60000);

it('alteração local pendente vence a flag antiga do provedor e é gravada pelo próximo sync', async () => {
  // Remote says unseen; the local read was not stored yet (e.g. provider was offline).
  expect(await remoteSeen(subjects[0]!)).toBe(false);
  await markLocally(subjects[0]!, true);
  await sync();
  expect((await local(subjects[0]!)).unread).toBe(false);
  expect(await remoteSeen(subjects[0]!)).toBe(true);
  expect((await local(subjects[0]!)).seen_sync_pending_at).toBeNull();
}, 60000);
