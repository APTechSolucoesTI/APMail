import {
  antivirusOptions,
  scanSecurityFile,
  sweepSecurityFiles,
  refreshAntivirusHealth,
  enqueueSecurityScan,
} from '@apmail/db';
import { sql } from 'kysely';
import type { QueuePayloads } from '@apmail/shared';
import type { WorkerResources } from '../resources.js';

export async function ensureAntivirusScheduler(r: WorkerResources) {
  const queue = r.queues['antivirus-scan'];
  // This queue is mandatory protection. A persisted Redis pause must not disable
  // it across worker restarts. Files still require the normal scanner verdict.
  await queue.resume();
  // Run recovery outside the scan queue: a large import can keep a scheduled
  // sweep behind hours of scans, hiding engine outages and delaying retries.
  await refreshAntivirusHealth(r.db, antivirusOptions(r.env));
  await sweepSecurityFiles(r.db, queue);
  await queue.upsertJobScheduler(
    'antivirus-sweep',
    { every: 60000 },
    { name: 'sweep', data: { sweep: true } },
  );
  await queue.add(
    'sweep',
    { sweep: true },
    {
      jobId: 'antivirus-recovery',
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

/** Scans kept waiting in Redis for bulk imports (bounded memory, steady ClamAV feed). */
export const BULK_SCAN_BACKLOG = 5000;
const BULK_CURSOR = 'antivirus:bulk-cursor';
/** Imported files are not enqueued one by one. Each sweep walks pending files in creation
 * order from a cursor and keeps up to BULK_SCAN_BACKLOG scans queued. Files behind the
 * cursor that are still pending are recovered by the regular oldest-first sweep. */
export async function topUpBulkScans(r: WorkerResources) {
  const queue = r.queues['antivirus-scan'];
  const counts = await queue.getJobCounts('wait', 'prioritized');
  const room =
    BULK_SCAN_BACKLOG - Object.values(counts).reduce((total, value) => total + (value ?? 0), 0);
  if (room <= 0) return 0;
  const saved = await r.redis.get(BULK_CURSOR);
  const cursor = saved ? (JSON.parse(saved) as { at: string; id: string }) : null;
  const rows = await r.db
    .selectFrom('file_security')
    .select(['id', 'generation', 'status', 'kind', 'created_at'])
    .where('status', '=', 'pending')
    .where('next_attempt_at', '<=', sql<Date>`now()`)
    .where((eb) =>
      eb.or([eb('lease_expires_at', 'is', null), eb('lease_expires_at', '<', sql<Date>`now()`)]),
    )
    .$if(!!cursor, (q) =>
      q.where(sql<boolean>`(created_at, id) > (${cursor!.at}::timestamptz, ${cursor!.id}::uuid)`),
    )
    .orderBy('created_at')
    .orderBy('id')
    .limit(Math.min(room, 2000))
    .execute();
  for (const row of rows) await enqueueSecurityScan(queue, row);
  const last = rows.at(-1);
  if (last && rows.length === Math.min(room, 2000))
    await r.redis.set(
      BULK_CURSOR,
      JSON.stringify({ at: new Date(last.created_at).toISOString(), id: last.id }),
      'EX',
      86400,
    );
  else await r.redis.del(BULK_CURSOR);
  return rows.length;
}

export async function handleAntivirus(
  r: WorkerResources,
  payload: QueuePayloads['antivirus-scan'],
) {
  const options = antivirusOptions(r.env);
  if (payload.sweep) {
    await refreshAntivirusHealth(r.db, options);
    const swept = await sweepSecurityFiles(r.db, r.queues['antivirus-scan']);
    return swept + (await topUpBulkScans(r));
  }
  if (!payload.id) return;
  const file = await scanSecurityFile(r.db, r.storage, payload.id, options);
  if (file?.mailbox_id)
    r.io.to('mailbox:' + file.mailbox_id).emit('attachments:changed', {
      mailbox_id: file.mailbox_id,
      message_id: file.message_id,
    });
  if (file?.user_id)
    r.io.to('user:' + file.user_id).emit('outbox:changed', {
      mailbox_id: file.mailbox_id,
    });
}
