import { sql, type Selectable } from 'kysely';
import type { ImapFlow } from 'imapflow';
import type { DB } from '@apmail/db';
import type { WorkerResources } from '../resources.js';
import { transports } from './connect.js';
import { withMailboxLock } from '../lib/mailbox-lock.js';
import { isConnectionError } from '../lib/errors.js';

type Folder = Pick<
  Selectable<DB['folders']>,
  'id' | 'imap_path' | 'uidvalidity' | 'highest_modseq'
>;
type Box = Pick<Selectable<DB['mailboxes']>, 'id' | 'tenant_id'>;
const CHUNK = 500;

/**
 * Stores pending local read/unread changes of the selected folder on the provider
 * (UID STORE +/-FLAGS \Seen, nothing else). The caller holds the IMAP mailbox lock and has
 * checked that UIDVALIDITY still matches; a change made while storing stays pending.
 */
export async function pushFolderSeen(
  r: WorkerResources,
  box: Box,
  folder: Folder,
  imap: ImapFlow,
): Promise<number> {
  const started = new Date();
  const pending = await r.db
    .selectFrom('messages')
    .select(['id', 'imap_uid', 'imap_seen'])
    .where('tenant_id', '=', box.tenant_id)
    .where('mailbox_id', '=', box.id)
    .where('folder_id', '=', folder.id)
    .where('source_kind', '=', 'imap')
    .where('deleted_at', 'is', null)
    .where('imap_uid', 'is not', null)
    .where('seen_sync_pending_at', 'is not', null)
    .where('seen_sync_pending_at', '<=', started)
    .execute();
  if (!pending.length) return 0;
  for (const seen of [true, false]) {
    const uids = pending.filter((m) => m.imap_seen === seen).map((m) => Number(m.imap_uid));
    for (let i = 0; i < uids.length; i += CHUNK) {
      const part = uids.slice(i, i + CHUNK);
      if (seen) await imap.messageFlagsAdd(part, ['\\Seen'], { uid: true });
      else await imap.messageFlagsRemove(part, ['\\Seen'], { uid: true });
    }
  }
  // Clear only what was stored; a newer local change keeps its own timestamp.
  await r.db
    .updateTable('messages')
    .set({ seen_sync_pending_at: null })
    .where('tenant_id', '=', box.tenant_id)
    .where(
      'id',
      'in',
      pending.map((m) => m.id),
    )
    .where('seen_sync_pending_at', '<=', started)
    .execute();
  return pending.length;
}

/**
 * Reads provider flags of messages already stored, without downloading content.
 * CONDSTORE servers return only what changed since the saved HIGHESTMODSEQ; others are
 * scanned (flags only) when `scan` is set, i.e. on the periodic reconciliation.
 * Returns the conversations whose flags changed.
 */
export async function pullFolderFlags(
  r: WorkerResources,
  box: Box,
  folder: Folder,
  imap: ImapFlow,
  scan: boolean,
): Promise<string[]> {
  const mailbox = imap.mailbox;
  if (!mailbox) return [];
  const modseq = mailbox.highestModseq;
  const condstore = imap.enabled.has('CONDSTORE') && !mailbox.noModseq && modseq !== undefined;
  const stored = folder.highest_modseq ? BigInt(folder.highest_modseq) : null;
  if (condstore) {
    if (stored !== null && stored >= modseq) return [];
  } else if (!scan) return [];
  if (!mailbox.exists) {
    if (condstore) await saveModseq(r, folder, modseq);
    return [];
  }
  const changed = new Set<string>();
  let batch: { uid: number; seen: boolean; flagged: boolean }[] = [];
  const flush = async () => {
    if (!batch.length) return;
    const rows = batch;
    batch = [];
    const result = await sql<{ thread_id: string }>`
      update messages m set
        imap_seen = case when m.seen_sync_pending_at is null then v.seen else m.imap_seen end,
        is_flagged = case when m.pending_action then m.is_flagged else v.flagged end,
        mdn_provider_seen = case when m.is_mdn and not m.pending_action then v.seen else m.mdn_provider_seen end
      from unnest(${rows.map((x) => String(x.uid))}::bigint[], ${rows.map((x) => x.seen)}::boolean[], ${rows.map((x) => x.flagged)}::boolean[]) as v(uid, seen, flagged)
      where m.tenant_id = ${box.tenant_id}::uuid and m.mailbox_id = ${box.id}::uuid
        and m.folder_id = ${folder.id}::uuid and m.imap_uid = v.uid and m.deleted_at is null
        and m.source_kind = 'imap'
        and ((m.seen_sync_pending_at is null and m.imap_seen is distinct from v.seen)
          or (not m.pending_action and m.is_flagged <> v.flagged)
          or (m.is_mdn and not m.pending_action and m.mdn_provider_seen is distinct from v.seen))
      returning m.thread_id`.execute(r.db);
    for (const row of result.rows) changed.add(row.thread_id);
  };
  for await (const message of imap.fetch(
    '1:*',
    { uid: true, flags: true },
    { uid: true, ...(condstore && stored !== null ? { changedSince: stored } : {}) },
  )) {
    if (!message.flags) continue;
    batch.push({
      uid: message.uid,
      seen: message.flags.has('\\Seen'),
      flagged: message.flags.has('\\Flagged'),
    });
    if (batch.length >= CHUNK) await flush();
  }
  await flush();
  if (condstore) await saveModseq(r, folder, modseq);
  return [...changed];
}

async function saveModseq(r: WorkerResources, folder: Folder, modseq: bigint) {
  folder.highest_modseq = modseq.toString();
  await r.db
    .updateTable('folders')
    .set({ highest_modseq: folder.highest_modseq })
    .where('id', '=', folder.id)
    .execute();
}

/** Turns provider flags into the shared conversation read marker. */
export async function applyImapReadState(
  r: WorkerResources,
  tenantId: string,
  threadIds: Iterable<string>,
): Promise<string[]> {
  const ids = [...new Set(threadIds)];
  const updated: string[] = [];
  for (let i = 0; i < ids.length; i += 1000) {
    const result = await sql<{
      apply_imap_read_state: string;
    }>`select apply_imap_read_state(${tenantId}::uuid, ${ids.slice(i, i + 1000)}::uuid[])`.execute(
      r.db,
    );
    for (const row of result.rows) updated.push(row.apply_imap_read_state);
  }
  return updated;
}

/** Quick job after a local read/unread: store pending \Seen changes without a full sync. */
export async function handlePushSeen(r: WorkerResources, mailboxId: string, jobId: string) {
  // Waits briefly for a running sync; anything left pending is stored by the next sync.
  await withMailboxLock(
    r.redis,
    mailboxId,
    jobId,
    async () => {
      const box = await r.db
        .selectFrom('mailboxes')
        .selectAll()
        .where('id', '=', mailboxId)
        .where('status', '=', 'active')
        .where('receiving_protocol', '=', 'imap')
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (!box) return;
      const folders = await r.db
        .selectFrom('folders')
        .select(['id', 'imap_path', 'uidvalidity', 'highest_modseq', 'is_local'])
        .where('tenant_id', '=', box.tenant_id)
        .where('mailbox_id', '=', box.id)
        .where('deleted_at', 'is', null)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('messages')
              .select('messages.id')
              .whereRef('messages.folder_id', '=', 'folders.id')
              .where('messages.seen_sync_pending_at', 'is not', null)
              .where('messages.deleted_at', 'is', null),
          ),
        )
        .execute();
      if (!folders.length) return;
      const t = await transports(r.db, box, r.env);
      try {
        await t.imap.connect();
        for (const folder of folders) {
          if (folder.is_local) continue;
          const lock = await t.imap.getMailboxLock(folder.imap_path);
          try {
            // A changed UIDVALIDITY means local UIDs are stale: the next sync re-imports.
            if (!t.imap.mailbox || String(t.imap.mailbox.uidValidity) !== folder.uidvalidity)
              continue;
            await pushFolderSeen(r, box, folder, t.imap);
          } finally {
            lock.release();
          }
        }
      } catch (error) {
        // Pending changes stay marked; the job retry or the next sync stores them.
        r.log.warn(
          {
            mailbox_id: box.id,
            connection: isConnectionError(error),
            err: error instanceof Error ? error.message : String(error),
          },
          'Leitura não enviada ao provedor; nova tentativa programada.',
        );
        throw error;
      } finally {
        await t.close();
      }
    },
    20000,
  );
}
