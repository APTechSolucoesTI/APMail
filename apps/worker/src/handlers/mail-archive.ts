import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ensureLocalFolders,
  createArchiveFolderResolver,
  isStorageQuotaError,
  audit,
} from '@apmail/db';
import { MAIL_MESSAGE_MAX_BYTES, toBullJobId } from '@apmail/shared';
import { withMailboxLock, type MailboxLease } from '../lib/mailbox-lock.js';
import { ingestMessage } from '../imap/ingest-message.js';
import { emitThreads } from '../lib/events.js';
import {
  analyzeMailArchive,
  isArchiveFailure,
  readMailArchive,
  takesPosition,
} from '../archives/read-mail-archive.js';
import type { WorkerResources } from '../resources.js';
import { mailText } from '../lib/mail-text.js';

/** Automatic retries without progress before the import waits for "Retomar". */
export const ARCHIVE_RETRY_DELAYS_MS = [
  30000, 60000, 120000, 300000, 600000, 900000, 1800000, 1800000,
];
/** Consecutive failed messages that suggest an environment problem, not bad messages. */
const FAILURE_STREAK_LIMIT = 50;
/** How long an import waits for the mailbox lock before rescheduling itself. */
const LOCK_WAIT_MS = 5 * 60000;
/** Mailbox and run leases expire this fast after a worker crash. */
const LEASE_TTL_MS = 120000;
const CHECK_EVERY_MS = 2000;

let stopping = false;
/** Worker shutdown: running imports checkpoint, requeue themselves and release their locks. */
export function stopArchiveImports(stop = true) {
  stopping = stop; // false only re-arms the module in tests
}

class ImportInterrupted extends Error {
  constructor() {
    super('Importação interrompida.');
  }
}
class ImportShutdown extends Error {}

const SYSTEMIC_ERRNO = new Set([
  'ENOSPC',
  'EDQUOT',
  'EIO',
  'EROFS',
  'ENOMEM',
  'EMFILE',
  'ENFILE',
  'EACCES',
  'EPERM',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);
/** Environment failures (database, disk, network, locks) pause and retry the whole import;
 * anything else is attributed to the message itself. */
export function isSystemicArchiveError(error: unknown) {
  if (!(error instanceof Error)) return true;
  if (isStorageQuotaError(error) || error instanceof ImportInterrupted) return true;
  if (error instanceof ImportShutdown) return true;
  if (/^A caixa foi excluída|caixa ficou ocupada|Lock da caixa/.test(error.message)) return true;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (SYSTEMIC_ERRNO.has(code)) return true;
    // PostgreSQL: connection, resources, operator intervention, system, transaction rollback.
    if (/^(08|53|54|55|57|58|40|XX|F0|HV)/.test(code) && code.length === 5) return true;
  }
  return /Connection terminated|connect ECONNREFUSED|timeout exceeded when trying to connect/i.test(
    error.message,
  );
}
const reasonOf = (error: unknown) =>
  error instanceof Error && !/password|secret|token/i.test(error.message)
    ? mailText(error.message).replace(/\s+/g, ' ').slice(0, 200) || 'conversion_failed'
    : 'conversion_failed';
function subjectOf(raw: Buffer) {
  const head = raw.subarray(0, 65536).toString('latin1');
  const end = head.search(/\r?\n\r?\n/);
  const headers = (end < 0 ? head : head.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ');
  const match = /^subject:[ \t]*(.*)$/im.exec(headers);
  return mailText(match?.[1] ?? '').slice(0, 300);
}

export async function scheduleArchiveImport(
  r: WorkerResources,
  importId: string,
  delayMs: number,
  reason: string,
) {
  await r.queues['mail-archive']
    .add(
      'import',
      { import_id: importId },
      {
        jobId: toBullJobId(`archive:${importId}:${reason}:${randomUUID()}`),
        delay: Math.max(0, Math.round(delayMs)),
        attempts: 3,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: true,
        removeOnFail: true,
      },
    )
    // The 5-minute recovery sweep requeues queued imports if Redis is unavailable now.
    .catch(() => r.log.warn({ import_id: importId }, 'Importação aguarda recuperação da fila.'));
}

export async function handleMailArchive(r: WorkerResources, importId: string, jobId: string) {
  const task = await r.db
    .selectFrom('mail_archive_imports')
    .selectAll()
    .where('id', '=', importId)
    .executeTakeFirst();
  if (!task || !task.storage_path || !['queued', 'running'].includes(task.state)) return;
  if (task.next_retry_at && task.next_retry_at.getTime() > Date.now() + 1000) {
    await scheduleArchiveImport(r, task.id, task.next_retry_at.getTime() - Date.now(), 'wait');
    return;
  }
  // One run per import: duplicate jobs (recovery, retries) leave while another runs.
  const runKey = 'archive-run:' + task.id,
    runToken = jobId + ':' + randomUUID();
  if ((await r.redis.set(runKey, runToken, 'PX', LEASE_TTL_MS, 'NX')) !== 'OK') return;
  const renewRun = setInterval(
    () =>
      void r.redis
        .eval(
          "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) else return 0 end",
          1,
          runKey,
          runToken,
          LEASE_TTL_MS,
        )
        .catch(() => undefined),
    LEASE_TTL_MS / 4,
  );
  try {
    const result = await withMailboxLock(
      r.redis,
      task.mailbox_id,
      jobId,
      (lease) => runImport(r, task.id, lease),
      LOCK_WAIT_MS,
      { yieldable: true, ttlMs: LEASE_TTL_MS },
    );
    // Another long job holds the mailbox: try again later without counting a failure.
    if (result === 'skipped') await scheduleArchiveImport(r, task.id, 60000, 'busy');
  } finally {
    clearInterval(renewRun);
    await r.redis
      .eval(
        "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end",
        1,
        runKey,
        runToken,
      )
      .catch(() => undefined);
  }
}

async function runImport(r: WorkerResources, importId: string, lease: MailboxLease) {
  const task = await r.db
    .selectFrom('mail_archive_imports')
    .selectAll()
    .where('id', '=', importId)
    .executeTakeFirst();
  if (!task || !task.storage_path || !['queued', 'running'].includes(task.state)) return;
  const box = await r.db
    .selectFrom('mailboxes')
    .selectAll()
    .where('id', '=', task.mailbox_id)
    .where('tenant_id', '=', task.tenant_id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  const tenant = await r.db
    .selectFrom('tenants')
    .select('id')
    .where('id', '=', task.tenant_id)
    .where('deleted_at', 'is', null)
    .where('suspended_at', 'is', null)
    .executeTakeFirst();
  if (!box || !tenant) {
    await r.db
      .updateTable('mail_archive_imports')
      .set({
        state: 'failed',
        last_error: !box
          ? 'A caixa foi excluída. A importação foi encerrada.'
          : 'A empresa está suspensa. Retome a importação após a reativação.',
        next_retry_at: null,
        updated_at: new Date(),
      })
      .where('id', '=', task.id)
      .where('state', 'in', ['queued', 'running'])
      .execute();
    return;
  }
  const now = new Date();
  const active = await r.db
    .updateTable('mail_archive_imports')
    .set({
      state: 'running',
      last_error: null,
      next_retry_at: null,
      session_started_at: now,
      session_start_cursor: sql`cursor`,
      processing_started_at: sql`coalesce(processing_started_at, ${now}::timestamptz)`,
      updated_at: now,
    })
    .where('id', '=', task.id)
    .where('state', 'in', ['queued', 'running'])
    .returning(['cursor', 'analyzed_at', 'analyzed_messages', 'retry_count', 'folder_manifest'])
    .executeTakeFirst();
  if (!active) return;
  const room = 'mailbox:' + box.id;
  const progress = () =>
    r.io.to(room).emit('mail:archive-progress', { mailbox_id: box.id, import_id: task.id });
  const source = resolve(r.env.STORAGE_DIR, task.storage_path);
  // Legacy tasks retain their MIME sequence so a saved cursor never skips different mail.
  const preserveEnumeration = !task.mark_read;
  const affected = new Set<string>();
  let position = active.cursor;
  try {
    let manifest = Array.isArray(active.folder_manifest)
      ? active.folder_manifest.filter((path): path is string => typeof path === 'string')
      : [];
    if (!active.analyzed_at) {
      // Count positions (and approximate size) before importing: progress and ETA need a
      // total. PST/OST are measured without converting a single message.
      let last = 0;
      const analysis = await analyzeMailArchive(
        source,
        task.format,
        task.filename,
        preserveEnumeration,
        async ({ messages, bytes }) => {
          if (Date.now() - last < CHECK_EVERY_MS) return;
          last = Date.now();
          await saveAnalysis(r, task.id, messages, bytes, null);
          progress();
        },
      );
      if (!analysis.messages)
        throw new Error('O arquivo não contém mensagens de e-mail em formato suportado.');
      await saveAnalysis(r, task.id, analysis.messages, analysis.bytes, analysis.folders);
      active.analyzed_messages = analysis.messages;
      manifest = analysis.folders.map(mailText);
      progress();
    }
    if (!box.import_started_at) {
      box.import_started_at = new Date();
      await r.db
        .updateTable('mailboxes')
        .set({ import_started_at: box.import_started_at })
        .where('id', '=', box.id)
        .execute();
    }
    if (box.receiving_protocol !== 'imap') await ensureLocalFolders(r.db, box.tenant_id, box.id);
    const folderResolver = () =>
      createArchiveFolderResolver(r.db, box, { targetFolder: task.target_folder });
    let resolveFolder = await folderResolver();
    // Analysis preserves empty folders and paths before any checkpoint is advanced.
    if (task.folder_order === 'alphabetical') {
      const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
      manifest.sort((a, b) => {
        const left = a.split('/'),
          right = b.split('/');
        for (let i = 0; i < Math.min(left.length, right.length); i++) {
          const difference = collator.compare(left[i]!, right[i]!);
          if (difference) return difference;
        }
        return left.length - right.length;
      });
    }
    for (const path of manifest) await resolveFolder(path, undefined, task.format);

    let lastCheck = Date.now(),
      streak = 0,
      folderErrors = 0;
    const checkpoint = async () => {
      // Shutdown is honoured between any two messages (deploys wait at most ~30 s).
      if (stopping) throw new ImportShutdown('Worker reiniciando.');
      if (Date.now() - lastCheck < CHECK_EVERY_MS) return;
      lastCheck = Date.now();
      const current = await r.db
        .selectFrom('mail_archive_imports')
        .select('state')
        .where('id', '=', task.id)
        .executeTakeFirst();
      if (current?.state !== 'running') throw new ImportInterrupted();
      // Let POP3/IMAP syncs of this mailbox run between messages.
      if (await lease.yieldIfWanted()) resolveFolder = await folderResolver();
      if (affected.size) {
        emitThreads(r, box.id, [...affected]);
        affected.clear();
      }
      progress();
    };
    const recordFailure = async (
      index: number,
      folder: string,
      subject: string,
      reason: string,
      bytes = 0,
    ) => {
      await r.db.transaction().execute(async (tx) => {
        await tx
          .insertInto('mail_archive_import_errors')
          .values({
            import_id: task.id,
            tenant_id: task.tenant_id,
            item_index: index,
            folder: mailText(folder).slice(0, 1000),
            subject: mailText(subject).slice(0, 300),
            reason: mailText(reason).slice(0, 200),
          })
          .onConflict((oc) => oc.columns(['import_id', 'item_index']).doNothing())
          .execute();
        if (index < 0) return;
        const saved = await tx
          .updateTable('mail_archive_imports')
          .set({
            cursor: index,
            failed: sql`failed+1`,
            processed_bytes: sql`processed_bytes+${bytes}`,
            updated_at: new Date(),
          })
          .where('id', '=', task.id)
          .where('state', '=', 'running')
          .returning('id')
          .executeTakeFirst();
        if (!saved) throw new ImportInterrupted();
      });
      r.log.warn(
        { import_id: task.id, position: index, reason },
        'Mensagem do arquivo não importada; registrada na lista de falhas.',
      );
    };
    const ingest = (raw: Buffer, folderPath: string, index: number) =>
      resolveFolder(mailText(folderPath), undefined, task.format).then((folder) =>
        ingestMessage(
          r,
          box,
          folder,
          { seq: index, uid: index, source: raw, size: raw.length, flags: new Set() },
          {
            kind: 'archive',
            key: createHash('sha256').update(raw).digest('hex'),
            historical: true,
            measureStorage: true,
            markRead: task.mark_read,
            persisted: async (tx, imported, addedStorageBytes = 0n) => {
              const saved = await tx
                .updateTable('mail_archive_imports')
                .set({
                  cursor: index,
                  imported: sql`imported+${imported ? 1 : 0}`,
                  skipped: sql`skipped+${imported ? 0 : 1}`,
                  processed_bytes: sql`processed_bytes+${raw.length}`,
                  added_storage_bytes: sql`added_storage_bytes+${addedStorageBytes.toString()}::bigint`,
                  retry_count: 0,
                  updated_at: new Date(),
                })
                .where('id', '=', task.id)
                .where('state', '=', 'running')
                .returning('id')
                .executeTakeFirst();
              if (!saved) throw new ImportInterrupted();
            },
          },
        ),
      );

    for await (const item of readMailArchive(
      source,
      task.format,
      task.filename,
      undefined,
      preserveEnumeration,
      { skip: active.cursor, onHeartbeat: () => void checkpoint().catch(() => undefined) },
    )) {
      await checkpoint();
      if (!takesPosition(item)) {
        // Unreadable folder: recorded once (stable negative sequence), no position.
        folderErrors++;
        if (isArchiveFailure(item))
          await recordFailure(-folderErrors, item.folder, '', 'folder:' + item.error.reason);
        continue;
      }
      const index = position + 1;
      if (isArchiveFailure(item)) {
        // The converter could not read this message (damaged item): recorded, not retried.
        await recordFailure(index, item.folder, item.error.subject, item.error.reason);
        position = index;
        continue;
      }
      if (item.raw.length > MAIL_MESSAGE_MAX_BYTES) {
        await recordFailure(
          index,
          item.folder,
          subjectOf(item.raw),
          'message_too_large',
          item.raw.length,
        );
        position = index;
        continue;
      }
      try {
        affected.add(await ingest(item.raw, item.folder, index));
        streak = 0;
      } catch (error) {
        if (isSystemicArchiveError(error)) throw error;
        // Retry once: a transient failure must not be recorded as a bad message.
        await delay(1000);
        try {
          affected.add(await ingest(item.raw, item.folder, index));
          streak = 0;
        } catch (retry) {
          if (isSystemicArchiveError(retry)) throw retry;
          await recordFailure(
            index,
            item.folder,
            subjectOf(item.raw),
            reasonOf(retry),
            item.raw.length,
          );
          if (++streak >= FAILURE_STREAK_LIMIT)
            throw new Error(
              `${FAILURE_STREAK_LIMIT} mensagens seguidas falharam: ${reasonOf(retry)}`,
              { cause: retry },
            );
        }
      }
      position = index;
    }
    if (position === 0)
      throw new Error('O arquivo não contém mensagens de e-mail em formato suportado.');
    // Integrity: every analyzed position must have been imported, skipped as a duplicate
    // or recorded as a failure. A mismatch is reported instead of silently completing.
    const final = await r.db
      .selectFrom('mail_archive_imports')
      .select(['cursor', 'imported', 'skipped', 'failed', 'analyzed_messages'])
      .where('id', '=', task.id)
      .executeTakeFirstOrThrow();
    const notes: string[] = [];
    if (final.analyzed_messages && final.cursor !== final.analyzed_messages)
      notes.push(
        `A leitura encontrou ${final.cursor} mensagens e a análise ${final.analyzed_messages}.`,
      );
    if (final.failed)
      notes.push(`${final.failed} mensagens não puderam ser importadas; veja a lista de falhas.`);
    // Confirm completion before unlinking the source: a database failure must
    // never leave a failed, resumable task without its original archive.
    const completed = await r.db
      .updateTable('mail_archive_imports')
      .set({
        state: 'completed',
        completed_at: new Date(),
        retry_count: 0,
        last_error: notes.length ? notes.join(' ') : null,
        updated_at: new Date(),
      })
      .where('id', '=', task.id)
      .where('state', '=', 'running')
      .returning('id')
      .executeTakeFirst();
    if (!completed) return;
    try {
      await r.db.transaction().execute(async (tx) => {
        const verdict = await sql<{ status: string }>`select status from file_security
          where storage_key=${task.storage_path!} for update`.execute(tx);
        if (verdict.rows[0]?.status !== 'clean') return;
        await r.storage.withDatabase(tx).removeFile(task.storage_path!);
        await tx
          .updateTable('mail_archive_imports')
          .set({ storage_path: null, updated_at: new Date() })
          .where('id', '=', task.id)
          .where('state', '=', 'completed')
          .execute();
      });
    } catch {
      r.log.warn({ import_id: task.id }, 'Importação concluída; limpeza da origem será repetida.');
    }
    r.log.info(
      {
        import_id: task.id,
        mailbox_id: box.id,
        processed: final.cursor,
        imported: final.imported,
        duplicates: final.skipped,
        failed: final.failed,
      },
      'Importação de arquivo concluída.',
    );
    await audit(r.db, {
      tenantId: box.tenant_id,
      actorId: task.created_by,
      action: 'mail.archive_completed',
      entityType: 'mailbox',
      entityId: box.id,
      metadata: {
        import_id: task.id,
        processed: final.cursor,
        imported: final.imported,
        skipped: final.skipped,
        failed: final.failed,
        format: task.format,
      },
    }).catch(() => undefined);
  } catch (error) {
    await settleFailure(r, task.id, active.retry_count, error);
  } finally {
    emitThreads(r, box.id, [...affected]);
    r.io.to(room).emit('folders:changed', { mailbox_id: box.id });
    progress();
  }
}

async function saveAnalysis(
  r: WorkerResources,
  id: string,
  messages: number,
  bytes: bigint,
  folders: string[] | null,
) {
  const saved = await r.db
    .updateTable('mail_archive_imports')
    .set({
      analyzed_messages: messages,
      expanded_bytes: bytes.toString(),
      analyzed_at: folders ? new Date() : null,
      ...(folders ? { folder_manifest: sql`${JSON.stringify(folders)}::jsonb` } : {}),
      updated_at: new Date(),
    })
    .where('id', '=', id)
    .where('state', '=', 'running')
    .returning('id')
    .executeTakeFirst();
  if (!saved) throw new ImportInterrupted();
}

/** Decides what happens after an interrupted run. Progress is always kept (cursor). */
async function settleFailure(r: WorkerResources, id: string, retries: number, error: unknown) {
  if (error instanceof ImportInterrupted) return; // cancelled or changed by the user
  if (error instanceof ImportShutdown) {
    // Worker restart (deploy): continue as soon as a worker is back.
    const queued = await r.db
      .updateTable('mail_archive_imports')
      .set({ state: 'queued', next_retry_at: null, updated_at: new Date() })
      .where('id', '=', id)
      .where('state', '=', 'running')
      .returning('id')
      .executeTakeFirst()
      .catch(() => undefined);
    if (queued) await scheduleArchiveImport(r, id, 5000, 'restart');
    r.log.info({ import_id: id }, 'Importação pausada pelo reinício do worker; será retomada.');
    return;
  }
  if (isStorageQuotaError(error)) {
    await r.db
      .updateTable('mail_archive_imports')
      .set({
        state: 'paused',
        last_error:
          'Importação pausada pela cota. Amplie ou redistribua o armazenamento e clique em Retomar. O checkpoint foi preservado.',
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .where('state', '=', 'running')
      .execute()
      .catch(() => undefined);
    r.log.warn({ import_id: id }, 'Importação pausada pela cota; checkpoint preservado.');
    return;
  }
  const reason = reasonOf(error);
  // retry_count is reset by every committed message, so this counts runs without progress.
  const current = await r.db
    .selectFrom('mail_archive_imports')
    .select('retry_count')
    .where('id', '=', id)
    .executeTakeFirst()
    .catch(() => undefined);
  const attempt = (current?.retry_count ?? retries) + 1;
  const wait = ARCHIVE_RETRY_DELAYS_MS[attempt - 1];
  if (wait === undefined) {
    await r.db
      .updateTable('mail_archive_imports')
      .set({
        state: 'failed',
        last_error: `${reason} Após ${ARCHIVE_RETRY_DELAYS_MS.length} tentativas automáticas sem avanço, a importação aguarda revisão. O progresso foi preservado; clique em Retomar.`,
        next_retry_at: null,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .where('state', '=', 'running')
      .execute()
      .catch(() => undefined);
    r.log.error({ import_id: id, err: error }, 'Importação de arquivo falhou após as tentativas.');
    return;
  }
  const retryAt = new Date(Date.now() + wait);
  const queued = await r.db
    .updateTable('mail_archive_imports')
    .set({
      state: 'queued',
      retry_count: attempt,
      next_retry_at: retryAt,
      last_error: `Falha temporária: ${reason} Nova tentativa automática ${attempt} de ${ARCHIVE_RETRY_DELAYS_MS.length}; o progresso foi preservado.`,
      updated_at: new Date(),
    })
    .where('id', '=', id)
    .where('state', '=', 'running')
    .returning('id')
    .executeTakeFirst()
    .catch(() => undefined);
  r.log.warn(
    { import_id: id, attempt, retry_at: retryAt.toISOString(), err: error },
    'Importação de arquivo interrompida; nova tentativa agendada.',
  );
  if (queued) await scheduleArchiveImport(r, id, wait, 'retry-' + attempt);
}
