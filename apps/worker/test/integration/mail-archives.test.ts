import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readFile, appendFile } from 'node:fs/promises';
import { sql } from 'kysely';
import { Redis } from 'ioredis';
import { Queue } from 'bullmq';
import { Emitter } from '@socket.io/redis-emitter';
import pino from 'pino';
import {
  createDb,
  migrate,
  Storage,
  createQueues,
  backupMime,
  registerSecurityFile,
} from '@apmail/db';
import { buildApp } from '../../../api/src/app.js';
import { envSchema as apiEnv } from '../../../api/src/env.js';
import { envSchema as workerEnv } from '../../src/env.js';
import { hashToken } from '../../../api/src/plugins/auth.js';
import { handleMailArchive, stopArchiveImports } from '../../src/handlers/mail-archive.js';
import { handlePstExport, cleanupPstExports } from '../../src/handlers/pst-export.js';
import * as ingestion from '../../src/imap/ingest-message.js';
import { purgeMailboxes } from '../../src/handlers/mailbox-purge.js';
import { cleanupMailArchiveFiles } from '../../src/handlers/mail-archive-maintenance.js';
import { readMailArchive, type ArchiveMessage } from '../../src/archives/read-mail-archive.js';
import { toMbox } from '../../../api/src/modules/mail-archive-exports.js';
import { createServer } from 'node:net';
import { ZipFile } from 'yazl';
import { writeMailboxCredential } from '@apmail/db';
import { handleMailboxSync } from '../../src/handlers/mailbox-sync.js';
import { handleMailAction } from '../../src/handlers/mail-actions.js';
import { syncFolders } from '../../src/imap/sync-folders.js';
import type { ImapFlow } from 'imapflow';
import type { WorkerResources } from '../../src/resources.js';
import { MAIL_ARCHIVE_CHUNK_BYTES, MAIL_ARCHIVE_FINGERPRINT_BYTES } from '@apmail/shared';
const url = process.env.DATABASE_URL_TEST!,
  redisUrl = process.env.REDIS_URL_TEST!;
if (!url || !new URL(url).pathname.endsWith('_test') || !redisUrl)
  throw new Error('QA exclusivo obrigatório.');
const db = createDb(url),
  tenant = randomUUID(),
  foreignTenant = randomUUID(),
  owner = randomUUID(),
  member = randomUUID(),
  foreignOwner = randomUUID(),
  key = randomBytes(32).toString('base64'),
  origin = 'http://localhost:5173';
const dir = await mkdtemp(join(tmpdir(), 'apmail-mail-archive-'));
const env = {
  DATABASE_URL: url,
  REDIS_URL: redisUrl,
  APP_URL: origin,
  SESSION_SECRET: key,
  CREDENTIALS_ENCRYPTION_KEY: key,
  STORAGE_DIR: dir,
  NODE_ENV: 'test',
  PST_EXPORT_COMMAND: process.env.PST_EXPORT_COMMAND_TEST ?? 'dotnet',
  PST_EXPORT_DLL: process.env.PST_EXPORT_DLL_TEST ?? '/opt/pst/Mail2Pst.Cli.dll',
};
const app = await buildApp(apiEnv.parse(env));
const connection = new Redis(redisUrl, { maxRetriesPerRequest: null }),
  resources = createQueues(redisUrl);
const r: WorkerResources = {
  db,
  redis: connection,
  queues: resources.queues,
  io: new Emitter(connection),
  log: pino({ level: 'silent' }),
  env: workerEnv.parse(env),
  storage: new Storage(dir, db),
};
const cookies = new Map<string, string>();
let box: string;
const call = async (
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  user = owner,
) => {
  const response = await request(method, path, body, user);
  // Mailbox access is explicit: tenant admins see a box only as mailbox members.
  if (method === 'POST' && path === '/mailboxes' && response.statusCode === 201) {
    const company = user === foreignOwner ? foreignTenant : tenant;
    await db
      .insertInto('mailbox_members')
      .values({
        tenant_id: company,
        mailbox_id: response.json().id,
        user_id: user,
        role: 'mailbox_admin',
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
  return response;
};
const request = (
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  user = owner,
) =>
  app.inject({
    method,
    url: '/api' + path,
    headers: {
      origin,
      cookie: cookies.get(user) ?? '',
      ...(body !== undefined
        ? {
            'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json',
          }
        : {}),
    },
    ...(body !== undefined ? { payload: Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {}),
  });
const mime = (id: string, body = 'Olá') =>
  Buffer.from(
    `From: Sender <sender@example.com>\r\nTo: qa@example.com\r\nDate: Wed, 07 Oct 2026 12:00:00 +0000\r\nMessage-ID: <${id}@qa.example>\r\nSubject: Backup ${id}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`,
  );
// Archive regression fixtures are synthetic. Antivirus/quarantine has its own integration suite.
async function verifyFixtureFiles(target: string) {
  const rows = await db
    .selectFrom('file_security')
    .selectAll()
    .where('tenant_id', '=', tenant)
    .where('mailbox_id', '=', target)
    .where('status', '=', 'pending')
    .execute();
  for (const row of rows) {
    let content: Buffer;
    try {
      content = await readFile(join(dir, row.storage_key));
    } catch (error) {
      // Earlier purge scenarios intentionally unlink their registered fixtures.
      // Missing files must never be marked clean by this test-only scanner.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    await db
      .updateTable('file_security')
      .set({
        status: 'clean',
        sha256: createHash('sha256').update(content).digest('hex'),
        scanned_at: new Date(),
      })
      .where('id', '=', row.id)
      .execute();
  }
}
async function ensureOwnerMember(target: string) {
  await db
    .insertInto('mailbox_members')
    .values({ tenant_id: tenant, mailbox_id: target, user_id: owner, role: 'mailbox_admin' })
    .onConflict((oc) => oc.doNothing())
    .execute();
}
async function upload(
  raw: Buffer,
  filename = 'qa.eml',
  target = box,
  folderOrder: 'original' | 'alphabetical' = 'original',
) {
  await ensureOwnerMember(target);
  const created = await call('POST', '/mailboxes/' + target + '/archive-imports', {
    filename,
    size_bytes: raw.length,
    folder_order: folderOrder,
  });
  expect(created.statusCode, created.body).toBe(201);
  const task = created.json();
  const result = await call('POST', `/mailboxes/${target}/archive-imports/${task.id}/upload`, raw);
  expect(result.statusCode, result.body).toBe(200);
  await verifyFixtureFiles(target);
  return task.id as string;
}
it('persists archive order through upload and retry, appends only new folders in the chosen order', async () => {
  const makeZip = async () => {
    const zip = new ZipFile(),
      chunks: Buffer[] = [];
    const output = (async () => {
      for await (const chunk of zip.outputStream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    })();
    zip.addBuffer(mime('order-zulu'), 'Zulu/a.eml');
    zip.addBuffer(mime('order-alpha'), 'Alpha/b.eml');
    zip.end();
    return output;
  };
  const raw = await makeZip();
  for (const folderOrder of ['original', 'alphabetical'] as const) {
    const mailbox = await db
      .insertInto('mailboxes')
      .values({
        tenant_id: tenant,
        name: 'Order QA',
        imap_host: 'localhost',
        smtp_host: 'localhost',
        username: 'qa',
        email_address: randomUUID() + '@qa.example',
        receiving_protocol: 'pop3',
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const existing = await db
      .insertInto('folders')
      .values({
        tenant_id: tenant,
        mailbox_id: mailbox.id,
        name: 'Existing',
        imap_path: 'existing',
        is_local: true,
        sort_order: 42,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const id = await upload(raw, 'ordered.zip', mailbox.id, folderOrder);
    expect(await state(id)).toMatchObject({ folder_order: folderOrder, mark_read: true });
    const fail = vi
      .spyOn(ingestion, 'ingestMessage')
      .mockRejectedValueOnce(
        Object.assign(new Error('QA checkpoint interruption'), { code: 'EIO' }),
      );
    await handleMailArchive(r, id, 'archive-order-interrupted-' + folderOrder);
    fail.mockRestore();
    const checkpoint = await state(id);
    // Systemic failure: automatic retry scheduled, checkpoint kept.
    expect(checkpoint).toMatchObject({
      state: 'queued',
      folder_order: folderOrder,
      retry_count: 1,
    });
    expect(checkpoint.next_retry_at).not.toBeNull();
    expect(checkpoint.analyzed_at).not.toBeNull();
    expect(
      (await call('POST', `/mailboxes/${mailbox.id}/archive-imports/${id}/resume`)).statusCode,
    ).toBe(200);
    await handleMailArchive(r, id, 'archive-order-' + folderOrder);
    expect(await state(id)).toMatchObject({ state: 'completed', folder_order: folderOrder });
    const folders = await db
      .selectFrom('folders')
      .select(['name', 'sort_order'])
      .where('mailbox_id', '=', mailbox.id)
      .where('name', 'in', ['Zulu', 'Alpha', 'Existing'])
      .orderBy('sort_order')
      .execute();
    expect(folders.map((f) => f.name)).toEqual([
      'Existing',
      ...(folderOrder === 'original' ? ['Zulu', 'Alpha'] : ['Alpha', 'Zulu']),
    ]);
    expect(folders[0]!.sort_order).toBe(existing.sort_order);
    expect((await state(id)).folder_manifest).toEqual(['Zulu', 'Alpha']);
    expect((await state(id)).analyzed_at).toEqual(checkpoint.analyzed_at);
  }
}, 30000);

it('marks new imported threads read only for authorized existing users, preserves unread and future incoming mail', async () => {
  const mailbox = await db
    .insertInto('mailboxes')
    .values({
      tenant_id: tenant,
      name: 'Read QA',
      imap_host: 'localhost',
      smtp_host: 'localhost',
      username: 'qa',
      email_address: randomUUID() + '@qa.example',
      receiving_protocol: 'local',
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await db
    .insertInto('mailbox_members')
    .values({ tenant_id: tenant, mailbox_id: mailbox.id, user_id: member, role: 'viewer' })
    .execute();
  const raw = mime('import-read');
  const id = await upload(raw, 'read.eml', mailbox.id);
  await handleMailArchive(r, id, 'archive-read');
  const message = await db
    .selectFrom('messages')
    .selectAll()
    .where('mailbox_id', '=', mailbox.id)
    .executeTakeFirstOrThrow();
  // The read marker is shared by the whole mailbox (threads.last_read_at).
  const readAt = async (thread: string) =>
    await db
      .selectFrom('threads')
      .select(['last_read_at', 'last_inbound_at'])
      .where('id', '=', thread)
      .executeTakeFirstOrThrow();
  const imported = await readAt(message.thread_id);
  expect(new Date(imported.last_read_at!).getTime()).toBe(new Date(message.message_at).getTime());
  const folder = await db
    .selectFrom('folders')
    .selectAll()
    .where('id', '=', message.folder_id)
    .executeTakeFirstOrThrow();
  const reply = Buffer.from(
    mime('live-after-import')
      .toString()
      .replace('Date: Wed, 07 Oct 2026 12:00:00 +0000', 'Date: Thu, 08 Oct 2026 12:00:00 +0000')
      .replace('Subject:', 'In-Reply-To: <import-read@qa.example>\r\nSubject:'),
  );
  await ingestion.ingestMessage(
    r,
    mailbox,
    folder,
    { seq: 2, uid: 2, source: reply, size: reply.length, flags: new Set() },
    { kind: 'pop3', key: 'future-live', historical: false },
  );
  const live = await readAt(message.thread_id);
  expect(new Date(live.last_inbound_at!).getTime()).toBeGreaterThan(
    new Date(live.last_read_at!).getTime(),
  );
  const importedReply = Buffer.from(
    mime('import-later')
      .toString()
      .replace('Date: Wed, 07 Oct 2026 12:00:00 +0000', 'Date: Fri, 09 Oct 2026 12:00:00 +0000')
      .replace('Subject:', 'In-Reply-To: <import-read@qa.example>\r\nSubject:'),
  );
  const next = await upload(importedReply, 'later.eml', mailbox.id);
  await handleMailArchive(r, next, 'archive-read-preserve');
  // An imported message never hides live mail that is still unread.
  expect((await readAt(message.thread_id)).last_read_at).toEqual(live.last_read_at);
  const restricted = await upload(mime('import-restricted'), 'restricted.eml', mailbox.id);
  await handleMailArchive(r, restricted, 'archive-restricted-read');
  const restrictedMessage = await db
    .selectFrom('messages')
    .select(['thread_id', 'message_at'])
    .where('mailbox_id', '=', mailbox.id)
    .where('message_id_header', '=', '<import-restricted@qa.example>')
    .executeTakeFirstOrThrow();
  expect(new Date((await readAt(restrictedMessage.thread_id)).last_read_at!).getTime()).toBe(
    new Date(restrictedMessage.message_at).getTime(),
  );
}, 30000);
async function state(id: string) {
  return db
    .selectFrom('mail_archive_imports')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}
const fingerprint = (raw: Buffer) =>
  createHash('sha256')
    .update(raw.subarray(0, MAIL_ARCHIVE_FINGERPRINT_BYTES))
    .update(raw.subarray(Math.max(0, raw.length - MAIL_ARCHIVE_FINGERPRINT_BYTES)))
    .digest('hex');
const block = (id: string, bytes: Buffer, offset: number, user = owner, target = box) =>
  app.inject({
    method: 'PATCH',
    url: `/api/mailboxes/${target}/archive-imports/${id}/upload`,
    headers: {
      origin,
      cookie: cookies.get(user) ?? '',
      'content-type': 'application/octet-stream',
      'upload-offset': String(offset),
    },
    payload: bytes,
  });
beforeAll(async () => {
  await migrate(url);
  await app.ready();
  await db
    .insertInto('tenants')
    .values([
      { id: tenant, name: 'Archive QA', slug: 'archive-' + tenant },
      { id: foreignTenant, name: 'Foreign Archive QA', slug: 'archive-' + foreignTenant },
    ])
    .execute();
  for (const [user, company, role] of [
    [owner, tenant, 'owner'],
    [member, tenant, 'member'],
    [foreignOwner, foreignTenant, 'owner'],
  ] as const) {
    await db
      .insertInto('users')
      .values({
        id: user,
        email: user + '@qa.example',
        full_name: 'QA',
        password_hash: 'fixture',
        current_tenant_id: company,
      })
      .execute();
    await db
      .insertInto('tenant_members')
      .values({ tenant_id: company, user_id: user, role })
      .execute();
    const token = randomBytes(32).toString('base64url');
    await db
      .insertInto('sessions')
      .values({
        user_id: user,
        token_hash: hashToken(token),
        expires_at: new Date(Date.now() + 3600000),
      })
      .execute();
    cookies.set(user, 'apmail_session=' + encodeURIComponent(app.signCookie(token)));
  }
  const result = await call('POST', '/mailboxes', {
    receiving_protocol: 'local',
    name: 'Backup QA',
    email_address: 'qa@example.com',
    history_classify_days: 0,
  });
  expect(result.statusCode, result.body).toBe(201);
  box = result.json().id;
}, 30000);
afterAll(async () => {
  await app.close();
  await resources.close();
  await connection.quit();
  await db.destroy();
  await rm(dir, { recursive: true, force: true });
});
it.skipIf(!process.env.PST_EXPORT_DLL_TEST)(
  'exports a real PST with folders, Unicode, bodies and binary attachments; protects downloads and expires temporary data',
  async () => {
    const createdBox = await call('POST', '/mailboxes', {
      receiving_protocol: 'local',
      name: 'PST export QA',
      email_address: 'pst-export@qa.example',
      history_classify_days: 0,
    });
    expect(createdBox.statusCode, createdBox.body).toBe(201);
    const target = createdBox.json().id;
    const binary = Buffer.from([0, 1, 2, 3, 255, 0, 128]);
    const rich = Buffer.from(
      `From: "João QA" <sender@example.com>\r\nTo: Destino <pst-export@qa.example>\r\nDate: Wed, 07 Oct 2026 12:00:00 +0000\r\nMessage-ID: <pst-rich@qa.example>\r\nSubject: Contrato ação — PST\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=pstqa\r\n\r\n--pstqa\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nOlá antes\u0000depois do corpo PST\r\n--pstqa\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="contrato.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${binary.toString('base64')}\r\n--pstqa--\r\n`,
    );
    const { ZipFile } = await import('yazl');
    const zip = new ZipFile();
    zip.addBuffer(rich, 'Projetos/Contratos/primeiro.eml');
    zip.addBuffer(mime('pst-second', 'Conteúdo segunda mensagem'), 'Arquivo/segundo.eml');
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream)
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const imported = await upload(Buffer.concat(chunks), 'backup-pst.zip', target);
    await handleMailArchive(r, imported, 'pst-source');
    expect(await state(imported)).toMatchObject({ state: 'completed', imported: 2 });
    expect(
      (await call('POST', `/mailboxes/${target}/archive-exports`, { format: 'pst' }, member))
        .statusCode,
    ).toBe(403);
    expect(
      (await call('POST', `/mailboxes/${target}/archive-exports`, { format: 'pst' }, foreignOwner))
        .statusCode,
    ).toBe(404);
    const response = await call('POST', `/mailboxes/${target}/archive-exports`, { format: 'pst' });
    expect(response.statusCode, response.body).toBe(202);
    const id = response.json().id;
    const repeated = await call('POST', `/mailboxes/${target}/archive-exports`, { format: 'pst' });
    expect(repeated.json().id).toBe(id);
    await handlePstExport(
      { ...r, env: { ...r.env, PST_EXPORT_COMMAND: join(dir, 'missing-converter') } },
      id,
      'pst-export-failure',
    );
    const paused = await db
      .selectFrom('mail_archive_exports')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(paused).toMatchObject({ state: 'failed', prepared: 2 });
    expect(paused.last_message_id).not.toBeNull();
    const staged = await db
      .selectFrom('mail_archive_export_files')
      .selectAll()
      .where('export_id', '=', id)
      .where('kind', '=', 'source')
      .execute();
    const stagedContents = await Promise.all(
      staged.map((f) => readFile(join(dir, f.storage_path))),
    );
    await cleanupPstExports(r);
    expect(await Promise.all(staged.map((f) => readFile(join(dir, f.storage_path))))).toEqual(
      stagedContents,
    );
    expect(
      (await call('POST', `/mailboxes/${target}/archive-exports/${id}/resume`)).statusCode,
    ).toBe(200);
    await handlePstExport(r, id, 'pst-export-qa');
    const task = await db
      .selectFrom('mail_archive_exports')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(task, task.last_error ?? '').toMatchObject({
      state: 'ready',
      prepared: 2,
      converted: 2,
      warnings: 0,
    });
    const files = await db
      .selectFrom('mail_archive_export_files')
      .selectAll()
      .where('export_id', '=', id)
      .execute();
    expect(files).toHaveLength(1);
    expect(files[0]!.kind).toBe('pst');
    const result = await call(
      'GET',
      `/mailboxes/${target}/archive-exports/${id}/files/${files[0]!.id}`,
    );
    expect(result.statusCode).toBe(200);
    expect(result.rawPayload.subarray(0, 4).toString()).toBe('!BDN');
    const downloadUrl = `/api/mailboxes/${target}/archive-exports/${id}/files/${files[0]!.id}`;
    const range = await app.inject({
      method: 'GET',
      url: downloadUrl,
      headers: { cookie: cookies.get(owner)!, range: 'bytes=0-15' },
    });
    expect(range.statusCode).toBe(206);
    expect(range.rawPayload).toEqual(result.rawPayload.subarray(0, 16));
    const invalidRange = await app.inject({
      method: 'GET',
      url: downloadUrl,
      headers: { cookie: cookies.get(owner)!, range: 'bytes=999999999999-' },
    });
    expect(invalidRange.statusCode).toBe(416);
    expect(
      (
        await call(
          'GET',
          `/mailboxes/${target}/archive-exports/${id}/files/${files[0]!.id}`,
          undefined,
          foreignOwner,
        )
      ).statusCode,
    ).toBe(404);
    const listed = await call('GET', `/mailboxes/${target}/archive-exports`);
    expect(listed.body).not.toContain('storage_path');
    const read = [];
    for await (const item of readMailArchive(join(dir, files[0]!.storage_path), 'pst', 'backup'))
      read.push(item);
    expect(read).toHaveLength(2);
    expect(read.some((item) => item.folder.includes('Projetos/Contratos'))).toBe(true);
    const { simpleParser } = await import('mailparser');
    const recovered = await Promise.all(
      read.map((item) => simpleParser((item as ArchiveMessage).raw)),
    );
    const message = recovered.find((m) => m.subject === 'Contrato ação — PST');
    expect(message).toBeDefined();
    expect(message?.text).toContain('depois do corpo PST');
    expect(message?.attachments[0]?.content).toEqual(binary);
    expect(message?.from?.value[0]?.name).toBe('João QA');
    await db
      .updateTable('mail_archive_exports')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('id', '=', id)
      .execute();
    expect(
      (await call('GET', `/mailboxes/${target}/archive-exports/${id}/files/${files[0]!.id}`))
        .statusCode,
    ).toBe(404);
    await cleanupPstExports(r);
    expect(
      (
        await db
          .selectFrom('mail_archive_exports')
          .select('state')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).state,
    ).toBe('expired');
    expect(await r.storage.inspect(files[0]!.storage_path)).toBeNull();
    expect(
      await db.selectFrom('messages').select('id').where('mailbox_id', '=', target).execute(),
    ).toHaveLength(2);
  },
  120000,
);
it.skipIf(!process.env.PST_EXPORT_DLL_TEST)(
  'exports an empty mailbox and discards only its generated files',
  async () => {
    const response = await call('POST', `/mailboxes/${box}/archive-exports`, { format: 'pst' });
    expect(response.statusCode, response.body).toBe(202);
    const id: string = response.json().id;
    await handlePstExport(r, id, 'empty-pst');
    const task = await db
      .selectFrom('mail_archive_exports')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(task, task.last_error ?? '').toMatchObject({
      state: 'ready',
      total_messages: 0,
      converted: 0,
    });
    const file = await db
      .selectFrom('mail_archive_export_files')
      .selectAll()
      .where('export_id', '=', id)
      .where('kind', '=', 'pst')
      .executeTakeFirstOrThrow();
    const messages = [];
    for await (const item of readMailArchive(join(dir, file.storage_path), 'pst'))
      messages.push(item);
    expect(messages).toHaveLength(0);
    expect((await call('POST', `/mailboxes/${box}/archive-exports/${id}/cancel`)).statusCode).toBe(
      200,
    );
    expect(
      (await call('GET', `/mailboxes/${box}/archive-exports/${id}/files/${file.id}`)).statusCode,
    ).toBe(404);
    await cleanupPstExports(r);
    expect(await r.storage.inspect(file.storage_path)).toBeNull();
    expect(
      (
        await db
          .selectFrom('mail_archive_exports')
          .select('state')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).state,
    ).toBe('cancelled');
    expect(
      await db.selectFrom('folders').select('id').where('mailbox_id', '=', box).execute(),
    ).toHaveLength(5);
  },
  120000,
);
it('creates local boxes, excludes provider quota and protects import/export by tenant/admin', async () => {
  const storage = await call('GET', `/mailboxes/${box}/storage`);
  expect(storage.json()).toMatchObject({
    provider_status: 'not_applicable',
    provider_used_bytes: null,
    provider_limit_bytes: null,
  });
  expect(
    (
      await call(
        'POST',
        `/mailboxes/${box}/archive-imports/preflight`,
        { filename: 'x.eml', size_bytes: 1 },
        member,
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (await call('GET', `/mailboxes/${box}/archive-export?format=mbox`, undefined, foreignOwner))
      .statusCode,
  ).toBe(404);
  expect(
    (await call('GET', `/mailboxes/${box}/archive-export?format=eml`, undefined, member))
      .statusCode,
  ).toBe(403);
  const used = (
    await sql<{
      bytes: string;
    }>`select storage_quota_usage(${tenant}::uuid)::text as bytes`.execute(db)
  ).rows[0]!.bytes;
  await sql`update tenant_storage_limits set storage_limit_bytes=${(BigInt(used) + 20000n).toString()}::bigint where tenant_id=${tenant}::uuid`.execute(
    db,
  );
  expect(
    (
      await call('POST', `/mailboxes/${box}/archive-imports/preflight`, {
        filename: 'large.pst',
        size_bytes: 20001,
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await call('POST', `/mailboxes/${box}/archive-imports/preflight`, {
        filename: 'near.pst',
        size_bytes: 19000,
      })
    ).json().near_limit,
  ).toBe(true);
  await sql`update tenant_storage_limits set storage_limit_bytes=null where tenant_id=${tenant}::uuid`.execute(
    db,
  );
});
it('imports MIME with exact raw backup, charges ownership and skips repeated emails', async () => {
  const raw = mime('one'),
    id = await upload(raw);
  await handleMailArchive(r, id, 'qa-' + id);
  expect(await state(id)).toMatchObject({
    state: 'completed',
    cursor: 1,
    imported: 1,
    storage_path: null,
    analyzed_messages: 1,
    expanded_bytes: String(raw.length),
    processed_bytes: String(raw.length),
  });
  expect(BigInt((await state(id)).added_storage_bytes)).toBeGreaterThan(BigInt(raw.length));
  const message = await db
    .selectFrom('messages')
    .selectAll()
    .where('mailbox_id', '=', box)
    .where('message_id_header', '=', '<one@qa.example>')
    .executeTakeFirstOrThrow();
  expect(message.is_historical).toBe(true);
  expect(message.imap_uid).toBeNull();
  expect(message.source_kind).toBe('archive');
  const chunks = [];
  for await (const value of await r.storage.openReadStream(message.raw_storage_path!))
    chunks.push(value);
  expect(Buffer.concat(chunks).equals(raw)).toBe(true);
  const asset = await db
    .selectFrom('storage_assets')
    .select(['tenant_id', 'mailbox_id', 'category', 'state'])
    .where('storage_key', '=', message.raw_storage_path!)
    .executeTakeFirstOrThrow();
  expect(asset).toEqual({
    tenant_id: tenant,
    mailbox_id: box,
    category: 'mail_raw',
    state: 'present',
  });
  const second = await upload(raw);
  await handleMailArchive(r, second, 'qa-' + second);
  expect(await state(second)).toMatchObject({ imported: 0, skipped: 1, state: 'completed' });
  expect((await state(second)).added_storage_bytes).toBe('0');
  await verifyFixtureFiles(box);
  const mbox = await call('GET', `/mailboxes/${box}/archive-export?format=mbox`);
  expect(mbox.statusCode, mbox.body).toBe(200);
  expect(mbox.body).toContain('Message-ID: <one@qa.example>');
  expect(mbox.body).toContain('Olá');
  const zip = await call('GET', `/mailboxes/${box}/archive-export?format=eml`);
  expect(zip.statusCode, zip.body.slice(0, 100)).toBe(200);
  expect(zip.rawPayload.subarray(0, 2).toString()).toBe('PK');
  await r.storage.writeFile(`mail-imports/${tenant}/${box}/qa-export.zip`, zip.rawPayload);
  const extracted = [];
  for await (const item of readMailArchive(
    join(dir, `mail-imports/${tenant}/${box}/qa-export.zip`),
    'zip',
  ))
    extracted.push(item);
  expect(extracted).toHaveLength(1);
  expect((extracted[0] as ArchiveMessage).raw.equals(raw)).toBe(true);
  await r.storage.removeFile(`mail-imports/${tenant}/${box}/qa-export.zip`);
}, 30000);
it('preserves per-message checkpoint at quota and resumes without duplicating the committed message', async () => {
  const first = mime('checkpoint-first'),
    second = mime('checkpoint-second', 'X'.repeat(65536)),
    content = Buffer.concat([
      toMbox(first, new Date(), 'a@example.com'),
      toMbox(second, new Date(), 'a@example.com'),
    ]);
  const id = await upload(content, 'backup.mbox');
  await db
    .insertInto('folders')
    .values({
      tenant_id: tenant,
      mailbox_id: box,
      name: 'backup',
      imap_path: 'local/importados/backup',
      is_local: true,
    })
    .onConflict((oc) =>
      oc.columns(['mailbox_id', 'imap_path']).where('deleted_at', 'is', null).doNothing(),
    )
    .execute();
  const used = (
    await sql<{
      bytes: string;
    }>`select storage_quota_usage(${tenant}::uuid)::text as bytes`.execute(db)
  ).rows[0]!.bytes;
  await sql`update tenant_storage_limits set storage_limit_bytes=${(BigInt(used) + 10000n).toString()}::bigint where tenant_id=${tenant}::uuid`.execute(
    db,
  );
  await handleMailArchive(r, id, 'qa-' + id);
  expect(await state(id)).toMatchObject({ state: 'paused', cursor: 1, imported: 1 });
  const pausedMetrics = await state(id);
  expect(pausedMetrics.analyzed_messages).toBe(2);
  expect(pausedMetrics.analyzed_at).not.toBeNull();
  expect(BigInt(pausedMetrics.expanded_bytes)).toBeGreaterThan(
    BigInt(pausedMetrics.processed_bytes),
  );
  await sql`update tenant_storage_limits set storage_limit_bytes=null where tenant_id=${tenant}::uuid`.execute(
    db,
  );
  expect((await call('POST', `/mailboxes/${box}/archive-imports/${id}/resume`)).statusCode).toBe(
    200,
  );
  await handleMailArchive(r, id, 'qa-resume-' + id);
  expect(await state(id)).toMatchObject({ state: 'completed', cursor: 2, imported: 2 });
  const completedMetrics = await state(id);
  expect(completedMetrics.processed_bytes).toBe(completedMetrics.expanded_bytes);
  expect(new Date(completedMetrics.analyzed_at!).getTime()).toBe(
    new Date(pausedMetrics.analyzed_at!).getTime(),
  );
  expect(
    await db
      .selectFrom('messages')
      .select('id')
      .where('mailbox_id', '=', box)
      .where('message_id_header', 'in', [
        '<checkpoint-first@qa.example>',
        '<checkpoint-second@qa.example>',
      ])
      .execute(),
  ).toHaveLength(2);
}, 30000);
it('stores NUL-bearing mail as valid text and preserves its original MIME', async () => {
  const raw = mime('nul-body', 'Antes\u0000depois');
  const id = await upload(raw);
  await handleMailArchive(r, id, 'nul-' + id);
  expect(await state(id)).toMatchObject({ state: 'completed', cursor: 1, imported: 1 });
  const saved = await db
    .selectFrom('messages')
    .selectAll()
    .where('mailbox_id', '=', box)
    .where('message_id_header', '=', '<nul-body@qa.example>')
    .executeTakeFirstOrThrow();
  expect(saved.body_text).toContain('Antes\uFFFDdepois');
  expect(await readFile(join(dir, saved.raw_storage_path!))).toEqual(raw);
});
it('normalizes NUL in headers and attachment metadata without changing binary attachments', async () => {
  const bytes = Buffer.from([0, 1, 2, 0, 255]);
  const raw = Buffer.from(
    `From: "Nome\u0000QA" <qa@example.com>\r\nTo: "Destino\u0000QA" <qa@example.com>\r\nMessage-ID: <nul-metadata@qa.example>\r\nSubject: Assunto\u0000QA\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=qa\r\n\r\n--qa\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Texto\u0000QA</p>\r\n--qa\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="anexo\u0000.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${bytes.toString('base64')}\r\n--qa--\r\n`,
  );
  const id = await upload(raw);
  await handleMailArchive(r, id, 'nul-metadata');
  expect(await state(id)).toMatchObject({ state: 'completed', imported: 1 });
  const message = await db
    .selectFrom('messages')
    .selectAll()
    .where('mailbox_id', '=', box)
    .where('message_id_header', '=', '<nul-metadata@qa.example>')
    .executeTakeFirstOrThrow();
  expect(JSON.stringify(message)).not.toContain('\\u0000');
  expect(message.subject).toContain('Assunto\uFFFDQA');
  const attachment = await db
    .selectFrom('attachments')
    .selectAll()
    .where('message_id', '=', message.id)
    .executeTakeFirstOrThrow();
  expect(attachment.filename).not.toContain('\u0000');
  expect(await readFile(join(dir, attachment.storage_path))).toEqual(bytes);
  expect(await readFile(join(dir, message.raw_storage_path!))).toEqual(raw);
});
it('retains the checkpoint and original file across repeated failures and resumes without duplicates', async () => {
  const raw = Buffer.concat([
    toMbox(mime('failure-first'), new Date(), 'a@example.com'),
    toMbox(mime('failure-second'), new Date(), 'a@example.com'),
  ]);
  const id = await upload(raw, 'recover.mbox');
  const original = ingestion.ingestMessage;
  const fault = vi.spyOn(ingestion, 'ingestMessage').mockImplementation(async (...args) => {
    if (args[3].seq === 2)
      throw Object.assign(new Error('Falha temporária de armazenamento'), { code: 'ENOSPC' });
    return original(...args);
  });
  try {
    await handleMailArchive(r, id, 'failure-first-run');
    const checkpoint = await state(id);
    expect(checkpoint).toMatchObject({ state: 'queued', cursor: 1, imported: 1, retry_count: 1 });
    await cleanupMailArchiveFiles(r);
    expect(await readFile(join(dir, checkpoint.storage_path!))).toEqual(raw);
    const queueFailure = vi
      .spyOn(Queue.prototype, 'add')
      .mockRejectedValueOnce(new Error('Fila indisponível'));
    try {
      expect(
        (await call('POST', `/mailboxes/${box}/archive-imports/${id}/resume`)).statusCode,
      ).toBe(503);
      expect(await state(id)).toMatchObject({
        state: 'failed',
        cursor: 1,
        imported: 1,
        storage_path: checkpoint.storage_path,
      });
    } finally {
      queueFailure.mockRestore();
    }
    expect((await call('POST', `/mailboxes/${box}/archive-imports/${id}/resume`)).statusCode).toBe(
      200,
    );
    await handleMailArchive(r, id, 'failure-again');
    // Resume reset the retry budget; the same failure schedules a new automatic attempt.
    expect(await state(id)).toMatchObject({
      state: 'queued',
      cursor: 1,
      imported: 1,
      retry_count: 1,
    });
    fault.mockRestore();
    expect((await call('POST', `/mailboxes/${box}/archive-imports/${id}/resume`)).statusCode).toBe(
      200,
    );
    await handleMailArchive(r, id, 'failure-recovered');
    const completed = await state(id);
    expect(completed).toMatchObject({ state: 'completed', cursor: 2, imported: 2, skipped: 0 });
    expect(completed.analyzed_at).toEqual(checkpoint.analyzed_at);
    expect(
      await db
        .selectFrom('messages')
        .select('id')
        .where('mailbox_id', '=', box)
        .where('message_id_header', 'in', [
          '<failure-first@qa.example>',
          '<failure-second@qa.example>',
        ])
        .execute(),
    ).toHaveLength(2);
  } finally {
    fault.mockRestore();
  }
}, 30000);
it('keeps completion durable when source cleanup fails and retries cleanup separately', async () => {
  const id = await upload(mime('cleanup-retry'));
  const removal = vi
    .spyOn(Storage.prototype, 'removeFile')
    .mockRejectedValueOnce(new Error('Arquivo ocupado'));
  try {
    await handleMailArchive(r, id, 'cleanup-retry');
  } finally {
    removal.mockRestore();
  }
  const completed = await state(id);
  expect(completed).toMatchObject({ state: 'completed', cursor: 1, imported: 1 });
  expect(completed.storage_path).not.toBeNull();
  await cleanupMailArchiveFiles(r);
  expect(await state(id)).toMatchObject({
    state: 'completed',
    storage_path: null,
    cursor: 1,
    imported: 1,
  });
});
it('rejects mismatched upload content/size and cancels the retained source explicitly', async () => {
  const raw = mime('cancel'),
    id = await upload(raw);
  expect((await call('POST', `/mailboxes/${box}/archive-imports/${id}/cancel`)).statusCode).toBe(
    200,
  );
  expect(await state(id)).toMatchObject({ state: 'cancelled', storage_path: null });
  const task = (
    await call('POST', `/mailboxes/${box}/archive-imports`, {
      filename: 'bad.pst',
      size_bytes: raw.length,
    })
  ).json();
  expect(
    (await call('POST', `/mailboxes/${box}/archive-imports/${task.id}/upload`, raw)).statusCode,
  ).toBe(422);
  expect((await state(task.id)).state).toBe('failed');
});
it('uploads blocks with a durable checkpoint, recovers an uncommitted tail and imports the exact MIME', async () => {
  const raw = mime(
    'chunked',
    ('a'.repeat(78) + '\r\n').repeat(Math.ceil(MAIL_ARCHIVE_CHUNK_BYTES / 80) + 2),
  );
  const task = (
    await call('POST', `/mailboxes/${box}/archive-imports`, {
      filename: 'chunked.eml',
      size_bytes: raw.length,
      upload_fingerprint: fingerprint(raw),
    })
  ).json();
  expect((await block(task.id, raw.subarray(0, 100), 0, member)).statusCode).toBe(403);
  expect(
    (
      await call(
        'GET',
        `/mailboxes/${box}/archive-imports/${task.id}/upload`,
        undefined,
        foreignOwner,
      )
    ).statusCode,
  ).toBe(404);
  const first = await block(task.id, raw.subarray(0, MAIL_ARCHIVE_CHUNK_BYTES), 0);
  expect(first.statusCode, first.body).toBe(200);
  expect(first.json()).toMatchObject({
    state: 'uploading',
    uploaded_bytes: String(MAIL_ARCHIVE_CHUNK_BYTES),
  });
  const checkpoint = await state(task.id);
  const asset = await db
    .selectFrom('storage_assets')
    .selectAll()
    .where('storage_key', '=', checkpoint.storage_path!)
    .executeTakeFirstOrThrow();
  expect(asset).toMatchObject({
    tenant_id: tenant,
    mailbox_id: box,
    present_bytes: String(MAIL_ARCHIVE_CHUNK_BYTES),
    state: 'present',
  });
  // A lost response must not duplicate this block; the client can retrieve the authoritative offset.
  expect(
    (await block(task.id, raw.subarray(0, MAIL_ARCHIVE_CHUNK_BYTES), 0)).json().error.code,
  ).toBe('archive_upload_offset');
  expect(
    (await call('GET', `/mailboxes/${box}/archive-imports/${task.id}/upload`)).json()
      .uploaded_bytes,
  ).toBe(String(MAIL_ARCHIVE_CHUNK_BYTES));
  expect(
    (await call('POST', `/mailboxes/${box}/archive-imports/${task.id}/resume`)).statusCode,
  ).toBe(409);
  expect(
    (await call('POST', `/mailboxes/${box}/archive-imports/${task.id}/upload`, raw)).statusCode,
  ).toBe(409);
  expect((await state(task.id)).state).toBe('uploading');
  // Simulate filesystem bytes written before a transaction/process died.
  await appendFile(join(dir, checkpoint.storage_path!), Buffer.from('unconfirmed tail'));
  const last = await block(
    task.id,
    raw.subarray(MAIL_ARCHIVE_CHUNK_BYTES),
    MAIL_ARCHIVE_CHUNK_BYTES,
  );
  expect(last.statusCode, last.body).toBe(200);
  expect(last.json()).toMatchObject({ state: 'queued', uploaded_bytes: String(raw.length) });
  expect((await readFile(join(dir, checkpoint.storage_path!))).equals(raw)).toBe(true);
  await handleMailArchive(r, task.id, 'qa-chunked-' + task.id);
  expect(await state(task.id)).toMatchObject({ state: 'completed', imported: 1 });
  const message = await db
    .selectFrom('messages')
    .select('raw_storage_path')
    .where('mailbox_id', '=', box)
    .where('message_id_header', '=', '<chunked@qa.example>')
    .executeTakeFirstOrThrow();
  expect((await readFile(join(dir, message.raw_storage_path!))).equals(raw)).toBe(true);
}, 30000);
it('enforces quota on remaining bytes without double-counting received blocks and retains cancelled/failing upload checkpoints safely', async () => {
  const raw = mime('chunk-quota', 'x'.repeat(400));
  const task = (
    await call('POST', `/mailboxes/${box}/archive-imports`, {
      filename: 'quota.eml',
      size_bytes: raw.length,
      upload_fingerprint: fingerprint(raw),
    })
  ).json();
  const start = await block(task.id, raw.subarray(0, 100), 0);
  expect(start.statusCode, start.body).toBe(200);
  const current = await state(task.id);
  const used = (
    await sql<{ bytes: string }>`select storage_quota_usage(${tenant}::uuid)::text bytes`.execute(
      db,
    )
  ).rows[0]!.bytes;
  const remaining = raw.length - 100;
  await sql`update tenant_storage_limits set storage_limit_bytes=${(BigInt(used) + BigInt(remaining - 1)).toString()}::bigint where tenant_id=${tenant}::uuid`.execute(
    db,
  );
  expect((await block(task.id, raw.subarray(100), 100)).json().error.code).toBe(
    'archive_quota_exceeded',
  );
  expect((await state(task.id)).uploaded_bytes).toBe('100');
  expect(await readFile(join(dir, current.storage_path!))).toEqual(raw.subarray(0, 100));
  await sql`update tenant_storage_limits set storage_limit_bytes=${(BigInt(used) + BigInt(remaining)).toString()}::bigint where tenant_id=${tenant}::uuid`.execute(
    db,
  );
  // A scanner can have seen bytes from a transaction that subsequently rolled back.
  // The physical file is already at its checkpoint; this stale observation must be corrected.
  await db
    .updateTable('storage_assets')
    .set({ present_bytes: 110 })
    .where('storage_key', '=', current.storage_path!)
    .execute();
  const result = await block(task.id, raw.subarray(100), 100);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json().state).toBe('queued');
  await sql`update tenant_storage_limits set storage_limit_bytes=null where tenant_id=${tenant}::uuid`.execute(
    db,
  );
  expect(
    (await call('POST', `/mailboxes/${box}/archive-imports/${task.id}/cancel`)).statusCode,
  ).toBe(200);
  expect(await r.storage.inspect(current.storage_path!)).toBeNull();
  expect((await block(task.id, raw.subarray(100), 100)).statusCode).toBe(409);
});
it('rejects overlarge, invalid or changed file blocks and rolls back the filesystem checkpoint', async () => {
  const raw = mime('chunk-invalid', 'a'.repeat(400));
  const task = (
    await call('POST', `/mailboxes/${box}/archive-imports`, {
      filename: 'invalid.eml',
      size_bytes: raw.length,
      upload_fingerprint: fingerprint(raw),
    })
  ).json();
  expect((await block(task.id, Buffer.alloc(MAIL_ARCHIVE_CHUNK_BYTES + 1), 0)).statusCode).toBe(
    413,
  );
  expect((await block(task.id, Buffer.alloc(100), 0)).statusCode).toBe(422);
  expect((await block(task.id, Buffer.alloc(0), 0)).statusCode).toBe(422);
  expect((await block(task.id, raw.subarray(0, 100), 0)).statusCode).toBe(200);
  const current = await state(task.id);
  const changed = Buffer.from(raw.subarray(100));
  changed[changed.length - 1] = 120;
  expect((await block(task.id, changed, 100)).json().error.code).toBe('archive_file_changed');
  expect((await state(task.id)).uploaded_bytes).toBe('100');
  expect(await readFile(join(dir, current.storage_path!))).toEqual(raw.subarray(0, 100));
  expect((await block(task.id, raw.subarray(100), 100)).statusCode).toBe(200);
  await call('POST', `/mailboxes/${box}/archive-imports/${task.id}/cancel`);
  const rejected = (
    await call('POST', `/mailboxes/${box}/archive-imports`, {
      filename: 'changed.eml',
      size_bytes: raw.length,
      upload_fingerprint: 'f'.repeat(64),
    })
  ).json();
  expect((await block(rejected.id, raw, 0)).json().error.code).toBe('archive_file_changed');
  expect(await state(rejected.id)).toMatchObject({
    uploaded_bytes: '0',
    storage_path: null,
    state: 'uploading',
  });
  expect(await r.storage.inspect(`mail-imports/${tenant}/${box}/${rejected.id}.eml`)).toBeNull();
  await call('POST', `/mailboxes/${box}/archive-imports/${rejected.id}/cancel`);
});
it('retains a long-running upload while blocks still arrive and expires only inactive uploads', async () => {
  const raw = mime('active-long-upload');
  const created = await call('POST', `/mailboxes/${box}/archive-imports`, {
    filename: 'long.eml',
    size_bytes: raw.length,
    upload_fingerprint: fingerprint(raw),
  });
  expect(created.statusCode).toBe(201);
  const task = created.json();
  expect((await block(task.id, raw.subarray(0, 100), 0)).statusCode).toBe(200);
  const old = new Date(Date.now() - 40 * 3600000);
  await db
    .updateTable('mail_archive_imports')
    .set({ created_at: old })
    .where('id', '=', task.id)
    .execute();
  await cleanupMailArchiveFiles(r);
  const active = await state(task.id);
  expect(active.state).toBe('uploading');
  expect((await readFile(join(dir, active.storage_path!))).equals(raw.subarray(0, 100))).toBe(true);
  await db
    .updateTable('mail_archive_imports')
    .set({ updated_at: old })
    .where('id', '=', task.id)
    .execute();
  await cleanupMailArchiveFiles(r);
  expect(await state(task.id)).toMatchObject({ state: 'cancelled', storage_path: null });
});
it('purges only deleted archive contents while retaining source keys to prevent redownload', async () => {
  const message = await db
    .selectFrom('messages')
    .selectAll()
    .where('mailbox_id', '=', box)
    .where('message_id_header', '=', '<one@qa.example>')
    .executeTakeFirstOrThrow();
  await db
    .updateTable('messages')
    .set({ deleted_at: new Date() })
    .where('id', '=', message.id)
    .execute();
  const result = await call('POST', `/mailboxes/${box}/archive-purge-deleted`, { confirm: true });
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json().purged).toBe(1);
  const saved = await db
    .selectFrom('messages')
    .selectAll()
    .where('id', '=', message.id)
    .executeTakeFirstOrThrow();
  expect(saved.raw_storage_path).toBeNull();
  expect(saved.body_text).toBe('');
  expect(saved.source_key).toBe(message.source_key);
  expect(saved.deleted_at).not.toBeNull();
  expect(
    (
      await db
        .selectFrom('storage_assets')
        .select('state')
        .where('storage_key', '=', message.raw_storage_path!)
        .executeTakeFirst()
    )?.state,
  ).toBe('deleted');
});

it('receives POP3 continuously, keeps server messages and resumes quota by UIDL without redownload', async () => {
  const messages = [
    { uid: 'stable-a', raw: mime('pop-a') },
    { uid: 'stable-b', raw: mime('pop-b') },
  ];
  const commands: string[] = [];
  const server = createServer((socket) => {
    socket.write('+OK QA POP3\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('ascii');
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const command = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [verb, n] = command.split(' ');
        commands.push(verb!);
        if (verb === 'USER' || verb === 'PASS') socket.write('+OK\r\n');
        else if (verb === 'UIDL' || verb === 'LIST')
          socket.write(
            '+OK\r\n' +
              messages
                .map((m, i) => `${i + 1} ${verb === 'UIDL' ? m.uid : m.raw.length}`)
                .join('\r\n') +
              '\r\n.\r\n',
          );
        else if (verb === 'RETR') {
          const raw = messages[Number(n) - 1]!.raw.toString('latin1').replace(/^\./gm, '..');
          socket.write(Buffer.from('+OK\r\n' + raw + '.\r\n', 'latin1'));
        } else if (verb === 'QUIT') socket.end('+OK\r\n');
        else socket.write('-ERR\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const popBox = await db
      .insertInto('mailboxes')
      .values({
        tenant_id: tenant,
        name: 'POP QA',
        email_address: 'pop@example.com',
        receiving_protocol: 'pop3',
        imap_host: '127.0.0.1',
        imap_port: (server.address() as { port: number }).port,
        imap_secure: false,
        smtp_host: 'localhost',
        smtp_port: 465,
        smtp_secure: true,
        username: 'qa',
        status: 'active',
        history_classify_days: 0,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await writeMailboxCredential(db, tenant, popBox.id, 'qa', key);
    const popResources = {
      ...r,
      env: workerEnv.parse({
        ...env,
        NODE_ENV: 'development',
        ALLOW_INSECURE_TLS_HOSTS: '127.0.0.1',
      }),
    };
    await handleMailboxSync(popResources, popBox.id, 'pop-qa-first');
    const first = await db
      .selectFrom('messages')
      .selectAll()
      .where('mailbox_id', '=', popBox.id)
      .execute();
    expect(first).toHaveLength(2);
    expect(
      first.every((m) => m.is_historical && m.source_kind === 'pop3' && !!m.raw_storage_path),
    ).toBe(true);
    await db
      .updateTable('messages')
      .set({ deleted_at: new Date() })
      .where('id', '=', first[0]!.id)
      .execute();
    messages.reverse();
    messages.push({ uid: 'stable-c', raw: mime('pop-c', 'X'.repeat(65536)) });
    const usage = (
      await sql<{
        bytes: string;
      }>`select storage_quota_usage(${tenant}::uuid)::text as bytes`.execute(db)
    ).rows[0]!.bytes;
    await sql`update tenant_storage_limits set storage_limit_bytes=${(BigInt(usage) + 10000n).toString()}::bigint where tenant_id=${tenant}::uuid`.execute(
      db,
    );
    await handleMailboxSync(popResources, popBox.id, 'pop-qa-pause');
    const paused = (
      await sql<{
        paused_at: Date | null;
        sync_checkpoint: unknown;
      }>`select paused_at,sync_checkpoint from mailbox_storage_limits where mailbox_id=${popBox.id}::uuid`.execute(
        db,
      )
    ).rows[0]!;
    expect(paused.paused_at).not.toBeNull();
    expect(paused.sync_checkpoint).toMatchObject({ protocol: 'pop3', uidl: 'stable-c' });
    const before = commands.filter((c) => c === 'RETR').length;
    await handleMailboxSync(popResources, popBox.id, 'pop-qa-no-retry');
    expect(commands.filter((c) => c === 'RETR')).toHaveLength(before);
    await sql`update tenant_storage_limits set storage_limit_bytes=null where tenant_id=${tenant}::uuid`.execute(
      db,
    );
    await handleMailboxSync(popResources, popBox.id, 'pop-qa-resume');
    const saved = await db
      .selectFrom('messages')
      .selectAll()
      .where('mailbox_id', '=', popBox.id)
      .execute();
    expect(saved).toHaveLength(3);
    expect(saved.find((m) => m.source_key === 'stable-c')?.is_historical).toBe(false);
    expect(commands.filter((c) => c === 'RETR')).toHaveLength(4);
    expect(commands).not.toContain('DELE');
    expect(
      (
        await sql<{
          sync_checkpoint: unknown;
        }>`select sync_checkpoint from mailbox_storage_limits where mailbox_id=${popBox.id}::uuid`.execute(
          db,
        )
      ).rows[0]?.sync_checkpoint,
    ).toBeNull();
    await ensureOwnerMember(popBox.id);
    expect((await call('GET', `/mailboxes/${popBox.id}/storage`)).json().provider_status).toBe(
      'not_applicable',
    );
    const backup = mime('pop3-imported-backup');
    const created = await call('POST', `/mailboxes/${popBox.id}/archive-imports`, {
      filename: 'pop3-backup.eml',
      size_bytes: backup.length,
      upload_fingerprint: fingerprint(backup),
    });
    expect(created.statusCode, created.body).toBe(201);
    const task = created.json();
    const received = await block(task.id, backup, 0, owner, popBox.id);
    expect(received.statusCode, received.body).toBe(200);
    await handleMailArchive(r, task.id, 'qa-pop3-backup-' + task.id);
    expect(await state(task.id)).toMatchObject({ state: 'completed', imported: 1 });
    const imported = await db
      .selectFrom('messages')
      .selectAll()
      .where('mailbox_id', '=', popBox.id)
      .where('message_id_header', '=', '<pop3-imported-backup@qa.example>')
      .executeTakeFirstOrThrow();
    expect(imported.source_kind).toBe('archive');
    expect((await readFile(join(dir, imported.raw_storage_path!))).equals(backup)).toBe(true);
    expect(
      (
        await db
          .selectFrom('folders')
          .select('is_local')
          .where('id', '=', imported.folder_id!)
          .executeTakeFirstOrThrow()
      ).is_local,
    ).toBe(true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}, 30000);

it('exports recovered Outlook bodies while preserving original MIME, attachment security and both source identities', async () => {
  const raw = mime('outlook-content-recovery');
  const id = await upload(raw, 'outlook.eml');
  await handleMailArchive(r, id, 'outlook-recovery-import');
  const message = await db
    .selectFrom('messages')
    .selectAll()
    .where('mailbox_id', '=', box)
    .where('message_id_header', '=', '<outlook-content-recovery@qa.example>')
    .executeTakeFirstOrThrow();
  const corrected = mime('outlook-recovered-key', 'Ação e Salários recuperados');
  const reconstructedKey = createHash('sha256').update(corrected).digest('hex');
  await db
    .updateTable('messages')
    .set({
      archive_reconstructed_key: reconstructedKey,
      body_text: 'Ação e Salários recuperados',
      body_html: '<p style="background:yellow">Ação e Salários recuperados</p>',
    })
    .where('id', '=', message.id)
    .execute();
  const saved = await db
    .selectFrom('messages')
    .selectAll()
    .where('id', '=', message.id)
    .executeTakeFirstOrThrow();
  expect(saved.source_key).toBe(message.source_key);
  expect(await readFile(join(dir, saved.raw_storage_path!))).toEqual(raw);
  const chunks: Buffer[] = [];
  for await (const chunk of await backupMime(db, r.storage, saved)) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks).toString()).toContain('background:yellow');
  const repeated = await upload(corrected, 'corrected.eml');
  await handleMailArchive(r, repeated, 'outlook-recovery-dedupe');
  expect(await state(repeated)).toMatchObject({ state: 'completed', imported: 0, skipped: 1 });
  const png = Buffer.from('verified inline image fixture');
  const imagePath = `attachments/${tenant}/${box}/${message.id}/recovered-inline.png`;
  await r.storage.writeFile(imagePath, png);
  const attachment = await db
    .insertInto('attachments')
    .values({
      tenant_id: tenant,
      mailbox_id: box,
      message_id: message.id,
      filename: 'inline.png',
      content_type: 'image/png',
      size_bytes: png.length,
      storage_path: imagePath,
      content_id: 'recovered-cid',
      is_inline: true,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const security = await registerSecurityFile(db, {
    tenant_id: tenant,
    mailbox_id: box,
    message_id: message.id,
    resource_id: attachment.id,
    kind: 'attachment',
    storage_key: imagePath,
    filename: 'inline.png',
    content_type: 'image/png',
    size_bytes: png.length,
  });
  const withImage = { ...saved, body_html: '<p>Ação</p><img data-apmail-cid="recovered-cid">' };
  await expect(backupMime(db, r.storage, withImage)).rejects.toThrow();
  await db
    .updateTable('file_security')
    .set({
      status: 'clean',
      sha256: createHash('sha256').update(png).digest('hex'),
      scanned_at: new Date(),
    })
    .where('id', '=', security.id)
    .execute();
  const restored = [];
  for await (const chunk of await backupMime(db, r.storage, withImage))
    restored.push(Buffer.from(chunk));
  const { simpleParser } = await import('mailparser');
  const exported = await simpleParser(Buffer.concat(restored), { keepCidLinks: true });
  expect(exported.html).toContain('src="cid:recovered-cid"');
  expect(exported.attachments[0]?.content).toEqual(png);
});

it('imports directly into POP3 inbox and sent folders, preserves subfolders and deduplicates a repeated import', async () => {
  const mailbox = await db
    .insertInto('mailboxes')
    .values({
      tenant_id: tenant,
      name: 'Direct archive QA',
      email_address: 'direct-archive@qa.example',
      receiving_protocol: 'pop3',
      username: 'qa',
      imap_host: 'localhost',
      smtp_host: 'localhost',
      status: 'active',
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const zip = new ZipFile(),
    chunks: Buffer[] = [];
  const output = (async () => {
    for await (const chunk of zip.outputStream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  })();
  const root = 'Importados/Início do arquivo de dados do Outlook/';
  zip.addBuffer(mime('direct-inbox'), root + 'Caixa de Entrada/inbox.eml');
  zip.addBuffer(mime('direct-sent'), root + 'Itens Enviados/sent.eml');
  zip.addBuffer(mime('direct-child'), root + 'Caixa de Entrada/Clientes/child.eml');
  zip.end();
  const raw = await output;
  const id = await upload(raw, 'direct.zip', mailbox.id);
  await handleMailArchive(r, id, 'direct-archive-first');
  expect(await state(id)).toMatchObject({ state: 'completed', imported: 3 });
  const messages = await db
    .selectFrom('messages as m')
    .innerJoin('folders as f', 'f.id', 'm.folder_id')
    .select(['m.message_id_header', 'f.id', 'f.name', 'f.parent_id', 'f.special_use'])
    .where('m.mailbox_id', '=', mailbox.id)
    .execute();
  const inbox = messages.find((m) => m.message_id_header === '<direct-inbox@qa.example>')!;
  expect(inbox.special_use).toBe('inbox');
  expect(
    messages.find((m) => m.message_id_header === '<direct-sent@qa.example>')?.special_use,
  ).toBe('sent');
  expect(messages.find((m) => m.name === 'Clientes')?.parent_id).toBe(inbox.id);
  const repeated = await upload(raw, 'direct-again.zip', mailbox.id);
  await handleMailArchive(r, repeated, 'direct-archive-again');
  expect(await state(repeated)).toMatchObject({ state: 'completed', imported: 0, skipped: 3 });
  expect(
    await db
      .selectFrom('folders')
      .select('id')
      .where('mailbox_id', '=', mailbox.id)
      .where('imap_path', 'like', 'local/importados%')
      .where('deleted_at', 'is', null)
      .execute(),
  ).toHaveLength(0);
}, 30000);

it('keeps imported folder hierarchy and messages when remote IMAP folders are refreshed', async () => {
  const mailbox = await db
    .selectFrom('mailboxes')
    .selectAll()
    .where('id', '=', box)
    .executeTakeFirstOrThrow();
  const imported = await db
    .selectFrom('folders')
    .selectAll()
    .where('mailbox_id', '=', box)
    .where('imap_path', '=', 'local/importados/backup')
    .executeTakeFirstOrThrow();
  expect(imported.parent_id).not.toBeNull();
  await syncFolders(r, mailbox, { list: async () => [] } as unknown as ImapFlow);
  expect(
    (
      await db
        .selectFrom('folders')
        .select('deleted_at')
        .where('id', '=', imported.id)
        .executeTakeFirst()
    )?.deleted_at,
  ).toBeNull();
  expect(
    await db
      .selectFrom('messages')
      .select('id')
      .where('folder_id', '=', imported.id)
      .where('deleted_at', 'is', null)
      .execute(),
  ).toHaveLength(2);
});

it('organizes local archive folders and messages without provider credentials or connections', async () => {
  const created = await call('POST', `/mailboxes/${box}/folders`, { name: 'Local QA' });
  expect(created.statusCode, created.body).toBe(202);
  const run = async (id: string) => handleMailAction(r, id, 'action-qa-' + id, true);
  await run(created.json().action_id);
  const folder = await db
    .selectFrom('folders')
    .selectAll()
    .where('mailbox_id', '=', box)
    .where('imap_path', '=', 'Local QA')
    .executeTakeFirstOrThrow();
  expect(folder.is_local).toBe(true);
  const child = await call('POST', `/mailboxes/${box}/folders`, {
    name: 'Child',
    parent_id: folder.id,
  });
  expect(child.statusCode, child.body).toBe(202);
  await run(child.json().action_id);
  const renamed = await call('PATCH', `/folders/${folder.id}`, { name: 'Renamed QA' });
  expect(renamed.statusCode, renamed.body).toBe(202);
  await run(renamed.json().action_id);
  expect(
    (
      await db
        .selectFrom('folders')
        .select('imap_path')
        .where('parent_id', '=', folder.id)
        .executeTakeFirst()
    )?.imap_path,
  ).toBe('Renamed QA/Child');
  const message = await db
    .selectFrom('messages')
    .selectAll()
    .where('mailbox_id', '=', box)
    .where('message_id_header', '=', '<checkpoint-first@qa.example>')
    .executeTakeFirstOrThrow();
  const moved = await call('POST', `/mailboxes/${box}/messages/actions`, {
    type: 'move',
    message_ids: [message.id],
    target_folder_id: folder.id,
  });
  expect(moved.statusCode, moved.body).toBe(202);
  await run(moved.json().action_id);
  expect(
    await db
      .selectFrom('messages')
      .select(['folder_id', 'pending_action'])
      .where('id', '=', message.id)
      .executeTakeFirst(),
  ).toEqual({ folder_id: folder.id, pending_action: false });
  const deletion = await call('POST', `/mailboxes/${box}/messages/actions`, {
    type: 'delete',
    message_ids: [message.id],
  });
  expect(deletion.statusCode, deletion.body).toBe(202);
  await run(deletion.json().action_id);
  const permanent = await call('POST', `/mailboxes/${box}/messages/actions`, {
    type: 'delete',
    message_ids: [message.id],
  });
  expect(permanent.statusCode, permanent.body).toBe(202);
  await run(permanent.json().action_id);
  const deleted = await db
    .selectFrom('messages')
    .select(['deleted_at', 'source_key', 'pending_action'])
    .where('id', '=', message.id)
    .executeTakeFirstOrThrow();
  expect(deleted.deleted_at).not.toBeNull();
  expect(deleted.pending_action).toBe(false);
  expect(deleted.source_key).toBe(message.source_key);
}, 30000);

it('measures expanded ZIP content before quota pause and keeps the same analysis when resumed', async () => {
  const source = (
    await call('POST', '/mailboxes', {
      receiving_protocol: 'local',
      name: 'ZIP source',
      email_address: 'zip-source@qa.example',
    })
  ).json().id;
  const destination = (
    await call('POST', '/mailboxes', {
      receiving_protocol: 'local',
      name: 'ZIP destination',
      email_address: 'zip-destination@qa.example',
    })
  ).json().id;
  const raw = mime('zip-expansion', 'X'.repeat(100000));
  const original = await upload(raw, 'large.eml', source);
  await handleMailArchive(r, original, 'zip-source');
  await verifyFixtureFiles(source);
  const backup = await call('GET', `/mailboxes/${source}/archive-export?format=eml`);
  expect(backup.statusCode).toBe(200);
  expect(backup.rawPayload.length).toBeLessThan(raw.length / 10);
  const imported = await upload(backup.rawPayload, 'compact.zip', destination);
  const usage = (
    await sql<{
      bytes: string;
    }>`select storage_quota_usage(${tenant}::uuid)::text as bytes`.execute(db)
  ).rows[0]!.bytes;
  await sql`update tenant_storage_limits set storage_limit_bytes=${(BigInt(usage) + 20000n).toString()}::bigint where tenant_id=${tenant}::uuid`.execute(
    db,
  );
  try {
    await handleMailArchive(r, imported, 'zip-paused');
    const paused = await state(imported);
    expect(paused).toMatchObject({
      state: 'paused',
      cursor: 0,
      analyzed_messages: 1,
      expanded_bytes: String(raw.length),
      processed_bytes: '0',
      added_storage_bytes: '0',
    });
    expect(paused.analyzed_at).not.toBeNull();
    await sql`update tenant_storage_limits set storage_limit_bytes=null where tenant_id=${tenant}::uuid`.execute(
      db,
    );
    await call('POST', `/mailboxes/${destination}/archive-imports/${imported}/resume`);
    await handleMailArchive(r, imported, 'zip-resume');
    expect(await state(imported)).toMatchObject({
      state: 'completed',
      imported: 1,
      analyzed_messages: 1,
      processed_bytes: String(raw.length),
    });
  } finally {
    await sql`update tenant_storage_limits set storage_limit_bytes=null where tenant_id=${tenant}::uuid`.execute(
      db,
    );
  }
}, 30000);

it('exports retained deleted mail, permanently purges only the confirmed box and retries physical cleanup', async () => {
  const target = (
    await call('POST', '/mailboxes', {
      receiving_protocol: 'local',
      name: 'Purge QA',
      email_address: 'purge@qa.example',
    })
  ).json().id;
  const raw = Buffer.from(
    'From: sender@example.com\r\nTo: purge@qa.example\r\nMessage-ID: <purge-target@qa.example>\r\nSubject: Purge QA\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="purge-qa"\r\n\r\n--purge-qa\r\nContent-Type: text/plain\r\n\r\nStored content\r\n--purge-qa\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="backup.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
      Buffer.from('attachment content'.repeat(100)).toString('base64') +
      '\r\n--purge-qa--\r\n',
  );
  const imported = await upload(raw, 'purge.eml', target);
  await handleMailArchive(r, imported, 'purge-import');
  const attachment = await db
    .selectFrom('attachments')
    .select('id')
    .where('mailbox_id', '=', target)
    .executeTakeFirstOrThrow();
  const draft = await db
    .insertInto('outbox')
    .values({
      tenant_id: tenant,
      mailbox_id: box,
      created_by: owner,
      attachments: sql`${JSON.stringify([{ source: 'message_attachment', attachment_id: attachment.id }])}::jsonb`,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  expect(
    (
      await call('DELETE', `/mailboxes/${target}`, {
        confirm: true,
        confirmed_email: 'purge@qa.example',
      })
    ).statusCode,
  ).toBe(409);
  await db.deleteFrom('outbox').where('id', '=', draft.id).execute();
  await db
    .updateTable('messages')
    .set({ deleted_at: new Date() })
    .where('mailbox_id', '=', target)
    .execute();
  const normal = await call('GET', `/mailboxes/${target}/archive-export?format=mbox`);
  expect(normal.body).not.toContain('purge-target@qa.example');
  await verifyFixtureFiles(target);
  const full = await call(
    'GET',
    `/mailboxes/${target}/archive-export?format=mbox&include_deleted=true`,
  );
  expect(full.statusCode).toBe(200);
  expect(full.body).toContain('purge-target@qa.example');
  expect(
    (
      await call(
        'DELETE',
        `/mailboxes/${target}`,
        { confirm: true, confirmed_email: 'purge@qa.example' },
        member,
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await call(
        'DELETE',
        `/mailboxes/${target}`,
        { confirm: true, confirmed_email: 'purge@qa.example' },
        foreignOwner,
      )
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await call('DELETE', `/mailboxes/${target}`, {
        confirm: true,
        confirmed_email: 'wrong@qa.example',
      })
    ).statusCode,
  ).toBe(409);
  const queued = await db
    .insertInto('outbox')
    .values({ tenant_id: tenant, mailbox_id: target, created_by: owner, status: 'sending' })
    .returning('id')
    .executeTakeFirstOrThrow();
  expect(
    (
      await call('DELETE', `/mailboxes/${target}`, {
        confirm: true,
        confirmed_email: 'purge@qa.example',
      })
    ).statusCode,
  ).toBe(409);
  await db.updateTable('outbox').set({ status: 'scheduled' }).where('id', '=', queued.id).execute();
  expect(
    (
      await call('DELETE', `/mailboxes/${target}`, {
        confirm: true,
        confirmed_email: 'purge@qa.example',
      })
    ).statusCode,
  ).toBe(200);
  expect((await call('GET', `/mailboxes/${target}`)).statusCode).toBe(404);
  expect(
    (
      await db
        .selectFrom('outbox')
        .select('status')
        .where('id', '=', queued.id)
        .executeTakeFirstOrThrow()
    ).status,
  ).toBe('canceled');
  const unlink = vi
    .spyOn(r.storage, 'removeFile')
    .mockRejectedValueOnce(new Error('QA unlink failure'));
  await purgeMailboxes(r);
  unlink.mockRestore();
  expect(
    (
      await db
        .selectFrom('mailbox_purge_requests')
        .select('state')
        .where('mailbox_id', '=', target)
        .executeTakeFirstOrThrow()
    ).state,
  ).toBe('failed');
  expect(
    (
      await db
        .selectFrom('storage_assets')
        .select('id')
        .where('mailbox_id', '=', target)
        .where('state', '=', 'present')
        .execute()
    ).length,
  ).toBeGreaterThan(0);
  await purgeMailboxes(r);
  expect(
    (
      await db
        .selectFrom('mailbox_purge_requests')
        .select('state')
        .where('mailbox_id', '=', target)
        .executeTakeFirstOrThrow()
    ).state,
  ).toBe('completed');
  for (const table of [
    'messages',
    'attachments',
    'threads',
    'folders',
    'outbox',
    'mail_archive_imports',
  ] as const) {
    expect(
      await db.selectFrom(table).select('id').where('mailbox_id', '=', target).execute(),
    ).toHaveLength(0);
  }
  expect(
    await db
      .selectFrom('storage_assets')
      .select('id')
      .where('mailbox_id', '=', target)
      .where('state', 'in', ['present', 'unreadable'])
      .execute(),
  ).toHaveLength(0);
  expect(
    (await call('GET', '/mailbox-deletions'))
      .json()
      .some((d: { mailbox_id: string }) => d.mailbox_id === target),
  ).toBe(false);
  expect((await call('GET', `/mailboxes/${box}`)).statusCode).toBe(200);
}, 30000);

it('removes tenant access without deleting the user, private contacts or authorship', async () => {
  const account = randomUUID();
  await db
    .insertInto('users')
    .values({
      id: account,
      email: account + '@qa.example',
      full_name: 'Removed QA',
      password_hash: 'fixture',
      current_tenant_id: tenant,
    })
    .execute();
  await db
    .insertInto('tenant_members')
    .values({ tenant_id: tenant, user_id: account, role: 'member' })
    .execute();
  await db
    .insertInto('mailbox_members')
    .values({ tenant_id: tenant, mailbox_id: box, user_id: account, role: 'editor' })
    .execute();
  const contact = await db
    .insertInto('contacts')
    .values({
      tenant_id: tenant,
      created_by: account,
      owner_user_id: account,
      scope: 'personal',
      name: 'Private preserved contact',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  expect((await call('DELETE', '/members/' + owner, { confirm: true })).statusCode).toBe(409);
  expect((await call('DELETE', '/members/' + account, { confirm: true }, member)).statusCode).toBe(
    403,
  );
  expect(
    (await call('DELETE', '/members/' + account, { confirm: true }, foreignOwner)).statusCode,
  ).toBe(404);
  expect((await call('DELETE', '/members/' + account, { confirm: true })).statusCode).toBe(200);
  expect(
    (
      await db
        .selectFrom('tenant_members')
        .select('status')
        .where('tenant_id', '=', tenant)
        .where('user_id', '=', account)
        .executeTakeFirstOrThrow()
    ).status,
  ).toBe('removed');
  expect(
    (await call('GET', '/members'))
      .json()
      .members.some((m: { user_id: string }) => m.user_id === account),
  ).toBe(false);
  expect((await call('GET', '/members/' + account + '/access')).statusCode).toBe(404);
  expect(
    await db.selectFrom('mailbox_members').select('id').where('user_id', '=', account).execute(),
  ).toHaveLength(0);
  expect(
    (
      await db
        .selectFrom('contacts')
        .select('scope')
        .where('id', '=', contact.id)
        .executeTakeFirstOrThrow()
    ).scope,
  ).toBe('personal');
  expect(
    (
      await db
        .selectFrom('users')
        .select('current_tenant_id')
        .where('id', '=', account)
        .executeTakeFirstOrThrow()
    ).current_tenant_id,
  ).toBeNull();
}, 30000);

it('isolates a message that cannot be stored, records it and imports the rest', async () => {
  const raw = Buffer.concat(
    ['iso-1', 'iso-2', 'iso-3'].map((id) => toMbox(mime(id), new Date(), 'a@example.com')),
  );
  const id = await upload(raw, 'isolated.mbox');
  const original = ingestion.ingestMessage;
  const fault = vi.spyOn(ingestion, 'ingestMessage').mockImplementation(async (...args) => {
    if (args[3].seq === 2) throw new Error('Cabeçalho corrompido');
    return original(...args);
  });
  try {
    await handleMailArchive(r, id, 'isolated-run');
  } finally {
    fault.mockRestore();
  }
  const done = await state(id);
  expect(done).toMatchObject({ state: 'completed', cursor: 3, imported: 2, failed: 1 });
  expect(done.completed_at).not.toBeNull();
  // Integrity note: nothing is lost silently.
  expect(done.last_error).toContain('1');
  const errors = await call('GET', `/mailboxes/${box}/archive-imports/${id}/errors`);
  expect(errors.statusCode).toBe(200);
  expect(errors.json()).toMatchObject([
    { item_index: 2, subject: 'Backup iso-2', reason: 'Cabeçalho corrompido' },
  ]);
  const overview = await call('GET', '/archive-imports');
  expect(overview.statusCode).toBe(200);
  expect(overview.json().find((t: { id: string }) => t.id === id)).toMatchObject({
    mailbox_id: box,
    failed: 1,
    imported: 2,
  });
}, 30000);

it('requeues on worker shutdown and resumes from the checkpoint without duplicates', async () => {
  const ids = ['stop-1', 'stop-2', 'stop-3', 'stop-4'];
  const raw = Buffer.concat(ids.map((id) => toMbox(mime(id), new Date(), 'a@example.com')));
  const id = await upload(raw, 'shutdown.mbox');
  const original = ingestion.ingestMessage;
  const spy = vi.spyOn(ingestion, 'ingestMessage').mockImplementation(async (...args) => {
    const result = await original(...args);
    if (args[3].seq === 2) stopArchiveImports(); // SIGTERM while importing
    return result;
  });
  try {
    await handleMailArchive(r, id, 'shutdown-run');
  } finally {
    stopArchiveImports(false);
    spy.mockRestore();
  }
  const paused = await state(id);
  expect(paused).toMatchObject({ state: 'queued', cursor: 2, imported: 2 });
  expect(paused.next_retry_at).toBeNull();
  await handleMailArchive(r, id, 'shutdown-resume');
  expect(await state(id)).toMatchObject({ state: 'completed', cursor: 4, imported: 4, failed: 0 });
  const stored = await db
    .selectFrom('messages')
    .select('message_id_header')
    .where('mailbox_id', '=', box)
    .where(
      'message_id_header',
      'in',
      ids.map((v) => `<${v}@qa.example>`),
    )
    .execute();
  expect(stored).toHaveLength(4);
}, 30000);

it('stops retrying after the last automatic attempt and waits for a manual resume', async () => {
  const raw = toMbox(mime('exhausted'), new Date(), 'a@example.com');
  const id = await upload(raw, 'exhausted.mbox');
  await db
    .updateTable('mail_archive_imports')
    .set({ retry_count: 8 })
    .where('id', '=', id)
    .execute();
  const fault = vi
    .spyOn(ingestion, 'ingestMessage')
    .mockRejectedValue(Object.assign(new Error('Disco indisponível'), { code: 'EIO' }));
  try {
    await handleMailArchive(r, id, 'exhausted-run');
  } finally {
    fault.mockRestore();
  }
  const failed = await state(id);
  expect(failed).toMatchObject({ state: 'failed', cursor: 0, imported: 0 });
  expect(failed.next_retry_at).toBeNull();
  expect((await call('POST', `/mailboxes/${box}/archive-imports/${id}/resume`)).statusCode).toBe(
    200,
  );
  expect(await state(id)).toMatchObject({ state: 'queued', retry_count: 0 });
  await handleMailArchive(r, id, 'exhausted-resumed');
  expect(await state(id)).toMatchObject({ state: 'completed', imported: 1 });
}, 30000);

it('POP3 does not duplicate a message the backup import already brought in', async () => {
  const raw = mime('pop-overlap');
  const id = await upload(toMbox(raw, new Date(), 'sender@example.com'), 'overlap.mbox');
  await handleMailArchive(r, id, 'overlap-import');
  const imported = await db
    .selectFrom('messages')
    .select(['thread_id', 'folder_id'])
    .where('mailbox_id', '=', box)
    .where('message_id_header', '=', '<pop-overlap@qa.example>')
    .executeTakeFirstOrThrow();
  const mailbox = await db
    .selectFrom('mailboxes')
    .selectAll()
    .where('id', '=', box)
    .executeTakeFirstOrThrow();
  const folder = await db
    .selectFrom('folders')
    .selectAll()
    .where('id', '=', imported.folder_id)
    .executeTakeFirstOrThrow();
  const receipts: boolean[] = [];
  const thread = await ingestion.ingestMessage(
    r,
    mailbox,
    folder,
    { seq: 1, uid: 1, source: raw, size: raw.length, flags: new Set() } as never,
    {
      kind: 'pop3',
      key: 'pop-uid-overlap',
      historical: false,
      persisted: async (_tx, created) => void receipts.push(created),
    },
  );
  expect(thread).toBe(imported.thread_id);
  expect(receipts).toEqual([false]);
  const copies = await db
    .selectFrom('messages')
    .select('id')
    .where('mailbox_id', '=', box)
    .where('message_id_header', '=', '<pop-overlap@qa.example>')
    .execute();
  expect(copies).toHaveLength(1);
}, 30000);
