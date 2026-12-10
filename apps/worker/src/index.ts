import { refreshTenantQueues } from './handlers/refresh-tenant-queues.js';
import { archiveCompletedMail } from './handlers/archive-completed-mail.js';
import {
  handleIntegrationWebhook,
  sweepIntegrationWebhooks,
} from './handlers/integration-webhooks.js';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { writeFile } from 'node:fs/promises';
import pino from 'pino';
import { createQueues, createDb, Storage, audit, asJson, migrate } from '@apmail/db';
import { sweepCalendarReminders } from '@apmail/db';
import { Emitter } from '@socket.io/redis-emitter';
import { handleMailboxConnection } from './handlers/mailbox-connection.js';
import { handleMailboxSync } from './handlers/mailbox-sync.js';
import { handlePushSeen } from './imap/seen-sync.js';
import { handleMailArchive, stopArchiveImports } from './handlers/mail-archive.js';
import { handlePstExport, cleanupPstExports } from './handlers/pst-export.js';
import { cleanupMailArchiveFiles } from './handlers/mail-archive-maintenance.js';
import { purgeMailboxes } from './handlers/mailbox-purge.js';
import { purgeRetainedMail } from './handlers/mail-retention.js';
import { handleMailAction } from './handlers/mail-actions.js';
import { handleOutboxSend } from './handlers/outbox-send.js';
import { handleRulesApply } from './handlers/rules-apply.js';
import { recomputeAll } from './handlers/recompute-all.js';
import { sweepOutbox, cleanupUploads } from './handlers/outbox-maintenance.js';
import { ensureSchedulers } from './handlers/ensure-schedulers.js';
import { closeImapConnections } from './imap/connect.js';
import { createSystemEmailHandler } from './handlers/system-email.js';
import { handleGoogleMeet } from './handlers/google-meet.js';
import { handleAntivirus, ensureAntivirusScheduler } from './handlers/antivirus.js';
import { QUEUE_NAMES, socketRedisKey } from '@apmail/shared';
import { readEnv } from './env.js';
import {
  requestStorageScan,
  reconcileStorage,
  collectPlatformResources,
  rebuildStorageQuotaCounters,
} from '@apmail/db';
const env = readEnv();
if (env.NODE_ENV === 'production') await migrate(env.DATABASE_URL);
let stopping = false;
const db = createDb(env.DATABASE_URL);
const sendSystemEmail = createSystemEmailHandler(env, db);
const log = pino({
  level: env.LOG_LEVEL,
  redact: ['password', 'token', 'body', 'encrypted_password'],
});
const resources = createQueues(env.REDIS_URL);
const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const r = {
  db,
  redis: connection,
  queues: resources.queues,
  io: new Emitter(connection, { key: socketRedisKey(env.REDIS_URL) }),
  log,
  env,
  storage: new Storage(env.STORAGE_DIR, db),
};
const workers = QUEUE_NAMES.map(
  (name) =>
    new Worker(
      name,
      async (job) => {
        if (name === 'integration-webhooks')
          return job.data.delivery_id
            ? handleIntegrationWebhook(r, job.data.delivery_id)
            : sweepIntegrationWebhooks(r);
        if (name === 'maintenance' && job.name === 'refresh-tenant-queues')
          return refreshTenantQueues(r, job.data);
        if (name === 'antivirus-scan') return handleAntivirus(r, job.data);
        if (name === 'storage-metering') {
          const mode = job.data.mode ?? 'changed';
          const runId = job.data.run_id ?? (await requestStorageScan(db, mode));
          // Save the run identifier before doing I/O, so retries resume the same measurement.
          if (!job.data.run_id) await job.updateData({ ...job.data, run_id: runId });
          const done = await reconcileStorage(
            db,
            env.STORAGE_DIR,
            runId,
            env.STORAGE_SCAN_BATCH,
            env.STORAGE_SCAN_BUDGET_MS,
            {
              hourlyDays: env.STORAGE_HISTORY_HOURLY_DAYS,
              dailyMonths: env.STORAGE_HISTORY_DAILY_MONTHS,
            },
          );
          if (!done)
            await resources.queues['storage-metering'].add(
              'continue',
              { mode, run_id: runId },
              { delay: 1000, attempts: 3 },
            );
          // The nightly full inventory also re-derives the incremental quota counters.
          if (done && mode === 'full')
            await rebuildStorageQuotaCounters(db).catch((error) =>
              log.warn({ err: error }, 'Reconstrução dos contadores de cota adiada.'),
            );
          if (done)
            await collectPlatformResources(db, connection, env.STORAGE_DIR, {
              backupDir: env.BACKUP_METRICS_DIR,
              logDir: env.LOG_METRICS_DIR,
              redisDir: env.REDIS_METRICS_DIR,
              hostMetricsFile: env.INFRA_METRICS_FILE,
            });
          return;
        }
        if (name === 'system-email') return sendSystemEmail(job.name, job.data);
        if (name === 'mailbox-connection') return handleMailboxConnection(r, job.data.mailbox_id);
        if (name === 'mailbox-sync' && job.name === 'push-seen')
          return handlePushSeen(r, job.data.mailbox_id, job.id!);
        if (name === 'mailbox-sync') return handleMailboxSync(r, job.data.mailbox_id, job.id!);
        if (name === 'mail-archive')
          return job.data.export_id
            ? handlePstExport(r, job.data.export_id, job.id!)
            : handleMailArchive(r, job.data.import_id, job.id!);
        if (name === 'outbox-send') return handleOutboxSend(r, job.data.outbox_id, job);
        if (name === 'rules-apply')
          return handleRulesApply(
            r,
            job.data.rule_id ?? job.data.ruleId,
            job.data.since_days === null ? null : (job.data.since_days ?? job.data.sinceDays ?? 30),
            job.id!,
          );
        if (name === 'mail-actions')
          return handleMailAction(
            r,
            job.data.action_id,
            job.id!,
            job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
          );
        if (name === 'maintenance' && job.name === 'ensure-schedulers') return ensureSchedulers(r);
        if (name === 'maintenance' && job.name === 'archive-completed-mail')
          return archiveCompletedMail(r);
        if (name === 'maintenance' && job.name === 'sweep-outbox') return sweepOutbox(r);
        if (name === 'google-meet-sync') return handleGoogleMeet(r, job.data);
        if (name === 'calendar-reminders') {
          const notifications = await sweepCalendarReminders(db);
          for (const notification of notifications)
            r.io.to('user:' + notification.user_id).emit('notification:new', { notification });
          for (const user of new Set(notifications.map((n) => n.user_id)))
            r.io.to('user:' + user).emit('calendar:changed', {});
          return;
        }
        if (name === 'maintenance' && job.name === 'purge-mailboxes') return purgeMailboxes(r);
        if (name === 'maintenance' && job.name === 'purge-retained-mail')
          return purgeRetainedMail(r);
        if (name === 'maintenance' && job.name === 'cleanup-uploads') {
          await cleanupPstExports(r);
          await cleanupMailArchiveFiles(r);
          return cleanupUploads(r);
        }
        if (name === 'maintenance' && job.name === 'recompute-all') return recomputeAll(r);
        if (name === 'maintenance' && job.name === 'cleanup-auth') {
          const now = new Date();
          const expired = await db
            .updateTable('support_sessions')
            .set({ ended_at: now })
            .where('ended_at', 'is', null)
            .where('expires_at', '<=', now)
            .returning(['id', 'tenant_id', 'user_id'])
            .execute();
          for (const support of expired) {
            await db
              .insertInto('platform_audit')
              .values({
                actor_id: support.user_id,
                tenant_id: support.tenant_id,
                action: 'platform.support_expired',
                metadata: asJson({ support_id: support.id }),
              })
              .execute();
            await audit(db, {
              tenantId: support.tenant_id,
              actorId: support.user_id,
              action: 'platform.support_expired',
              entityType: 'support',
              entityId: support.id,
            });
          }
          await db
            .deleteFrom('operational_logs')
            .where('created_at', '<', new Date(Date.now() - 30 * 86400000))
            .execute();
          await db.deleteFrom('contact_imports').where('expires_at', '<', now).execute();
          await db.deleteFrom('sessions').where('expires_at', '<', now).execute();
          await db.deleteFrom('password_reset_tokens').where('expires_at', '<', now).execute();
          await db
            .deleteFrom('auth_two_factor_challenges')
            .where('expires_at', '<=', now)
            .execute();
          await db
            .updateTable('user_two_factor')
            .set({ pending_encrypted_secret: null, pending_expires_at: null })
            .where('pending_expires_at', '<=', now)
            .execute();
          await db
            .deleteFrom('invitations')
            .where('expires_at', '<', now)
            .where('accepted_at', 'is', null)
            .execute();
          return;
        }
        log.info(
          { queue: name, job_id: job.id, name: job.name },
          'Handler reservado para a próxima fase.',
        );
      },
      {
        connection,
        prefix: 'apmail',
        ...(name === 'antivirus-scan' ? { limiter: { max: 1, duration: 1000 } } : {}),
        settings: {
          backoffStrategy: (attemptsMade) => {
            const custom =
              env.NODE_ENV !== 'production' && env.WORKER_SEND_BACKOFF_MS
                ? env.WORKER_SEND_BACKOFF_MS.split(',')
                    .map(Number)
                    .filter((n) => Number.isFinite(n) && n > 0)
                : [];
            const delays = custom.length ? custom : [60000, 300000, 900000];
            return delays[attemptsMade - 1] ?? delays.at(-1)!;
          },
        },
        concurrency:
          name === 'antivirus-scan'
            ? env.CLAMAV_CONCURRENCY
            : name === 'maintenance' ||
                name === 'storage-metering' ||
                name === 'calendar-reminders' ||
                name === 'google-meet-sync'
              ? 1
              : name === 'mailbox-connection'
                ? 3
                : name === 'mailbox-sync'
                  ? env.WORKER_SYNC_CONCURRENCY
                  : name === 'outbox-send'
                    ? env.WORKER_SEND_CONCURRENCY
                    : name === 'rules-apply'
                      ? 1
                      : name === 'mail-actions'
                        ? env.WORKER_ACTIONS_CONCURRENCY
                        : name === 'mail-archive'
                          ? env.WORKER_ARCHIVE_CONCURRENCY
                          : 2,
      },
    ),
);
for (const worker of workers)
  worker.on('error', (error) => log.error({ err: error, queue: worker.name }, 'Falha no worker.'));
for (const worker of workers)
  worker.on('failed', (job) => {
    if (
      worker.name === 'storage-metering' &&
      job?.data.run_id &&
      job.attemptsMade >= (job.opts.attempts ?? 1)
    )
      void db
        .updateTable('storage_scan_runs')
        .set({ state: 'failed', error_code: 'job_failed', finished_at: new Date() })
        .where('id', '=', job.data.run_id)
        .where('state', 'in', ['queued', 'running'])
        .execute()
        .catch(() => undefined);
    void db
      .insertInto('operational_logs')
      .values({
        service: 'worker',
        level: 'error',
        message: 'Tarefa não concluída.',
        request_id: job?.id ?? null,
        metadata: asJson({ queue: worker.name, attempts: job?.attemptsMade ?? 0 }),
      })
      .execute()
      .catch(() => undefined);
  });
async function registerMaintenance() {
  await resources.queues['integration-webhooks'].upsertJobScheduler(
    'integration-webhook-sweep',
    { every: 15000 },
    { name: 'sweep', data: { sweep: true } },
  );
  await ensureAntivirusScheduler(r);
  await resources.queues['google-meet-sync'].upsertJobScheduler(
    'meet-sweep',
    { every: 60000 },
    { name: 'sweep', data: { sweep: true } },
  );
  await resources.queues['calendar-reminders'].upsertJobScheduler(
    'due',
    { every: 30000 },
    { name: 'due', data: {} },
  );
  const metering = resources.queues['storage-metering'];
  await metering.upsertJobScheduler(
    'storage-publish',
    { every: env.STORAGE_PUBLISH_SECONDS * 1000 },
    { name: 'publish', data: { mode: 'publish' } },
  );
  await metering.upsertJobScheduler(
    'storage-changed',
    { every: 900000 },
    { name: 'changed', data: { mode: 'changed' } },
  );
  await metering.upsertJobScheduler(
    'storage-full',
    { pattern: '30 4 * * *', tz: 'America/Sao_Paulo' },
    { name: 'full', data: { mode: 'full' } },
  );
  if (
    !(await db
      .selectFrom('storage_scan_runs')
      .select('id')
      .where('mode', '=', 'full')
      .limit(1)
      .executeTakeFirst())
  )
    await metering.add(
      'initial-inventory',
      { mode: 'full' },
      { jobId: 'storage-initial', attempts: 3 },
    );
  if (!(await connection.exists('apmail:recompute:v5'))) {
    const previous = await resources.queues.maintenance.getJob('recompute-v5');
    if (previous && ['completed', 'failed'].includes(await previous.getState()))
      await previous.remove();
    await resources.queues.maintenance.add(
      'recompute-all',
      {},
      { jobId: 'recompute-v5', attempts: 3 },
    );
  }
  for (const [name, every] of [
    ['sweep-outbox', 60000],
    ['ensure-schedulers', 300000],
    ['cleanup-uploads', 3600000],
    ['purge-retained-mail', 300000],
    ['archive-completed-mail', 120000],
    ['cleanup-auth', 86400000],
  ] as const) {
    if (!(await resources.queues.maintenance.getJobScheduler(name)))
      await resources.queues.maintenance.upsertJobScheduler(name, { every }, { name, data: {} });
  }
  await resources.queues.maintenance.add('ensure-schedulers', {});
}
await registerMaintenance();
// FLUSHDB não fecha a conexão: um watchdog também recupera os schedulers
// quando seus dados desaparecem sem gerar o evento ready.
let watching = false;
const watchdog = setInterval(() => {
  if (watching || stopping) return;
  watching = true;
  void registerMaintenance()
    .then(() => sweepOutbox(r))
    .catch(() => log.warn('Aguardando recuperação das filas.'))
    .finally(() => {
      watching = false;
    });
}, 60000);
// Restaura também os agendadores de manutenção após perda de dados do Redis.
let restoring = false;
connection.on('ready', () => {
  if (restoring) return;
  restoring = true;
  void registerMaintenance()
    .then(() => ensureSchedulers(r))
    .catch(() => log.warn('Aguardando restauração do Redis.'))
    .finally(() => {
      restoring = false;
    });
});
async function heartbeat(): Promise<void> {
  await connection.set('worker:heartbeat', new Date().toISOString(), 'EX', 90);
  await writeFile(
    process.platform === 'win32' ? `${process.env.TEMP}/apmail-heartbeat` : '/tmp/heartbeat',
    String(Date.now()),
  );
}
await heartbeat();
const timer = setInterval(
  () => void heartbeat().catch((error) => log.error({ err: error }, 'Falha no heartbeat.')),
  30000,
);
log.info('Worker iniciado.');
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    clearInterval(watchdog);
    const timeout = setTimeout(() => process.exit(1), 30000);
    timeout.unref();
    // Long imports checkpoint and requeue themselves instead of holding the shutdown.
    stopArchiveImports();
    await Promise.all(workers.map((worker) => worker.close()));
    closeImapConnections();
    await resources.close();
    await connection.quit();
    await db.destroy();
    clearTimeout(timeout);
    process.exit(0);
  });
