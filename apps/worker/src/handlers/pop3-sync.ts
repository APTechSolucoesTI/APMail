import {
  Pop3Client,
  readMailboxCredential,
  ensureLocalFolders,
  isStorageQuotaError,
} from '@apmail/db';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@apmail/db';
import { quotaResumeState, canResumeQuota } from '../imap/quota-checkpoint.js';
import { MAIL_MESSAGE_MAX_BYTES } from '@apmail/shared';
import type { WorkerResources } from '../resources.js';
import { allowInsecure, type Mailbox } from '../imap/connect.js';
import { ingestMessage } from '../imap/ingest-message.js';
import { emitThreads } from '../lib/events.js';
import { applyPendingRules } from './rules-apply.js';
import { markMailboxError } from './mailbox-health.js';
import { isConnectionError } from '../lib/errors.js';
export async function pop3Client(r: WorkerResources, box: Mailbox) {
  return new Pop3Client({
    host: box.imap_host,
    port: box.imap_port,
    secure: box.imap_secure,
    username: box.username,
    password: await readMailboxCredential(
      r.db,
      box.tenant_id,
      box.id,
      r.env.CREDENTIALS_ENCRYPTION_KEY,
    ),
    allowInsecure: allowInsecure(box.imap_host, r.env),
  });
}
export async function handlePop3Sync(r: WorkerResources, box: Mailbox) {
  const destination = box.transport_destination_id
    ? await r.db
        .selectFrom('mailboxes')
        .selectAll()
        .where('tenant_id', '=', box.tenant_id)
        .where('id', '=', box.transport_destination_id)
        .where('transport_eligible', '=', true)
        .executeTakeFirstOrThrow()
    : box;
  const transport = destination.id !== box.id;
  const quota = await quotaResumeState(r, box.tenant_id, destination.id);
  if (quota && !canResumeQuota(quota)) return;
  const pop = await pop3Client(r, box);
  const affected = new Set<string>();
  try {
    await pop.connect();
    const list = await pop.list();
    if (!box.import_started_at) {
      box.import_started_at = new Date();
      await r.db
        .updateTable('mailboxes')
        .set({ import_started_at: box.import_started_at })
        .where('id', '=', box.id)
        .execute();
    }
    const inbox = await ensureLocalFolders(r.db, box.tenant_id, destination.id);
    const processed = new Set(
      (
        await r.db
          .selectFrom('pop3_receipts')
          .select('uidl')
          .where('tenant_id', '=', box.tenant_id)
          .where('mailbox_id', '=', box.id)
          .execute()
      ).map((receipt) => receipt.uidl),
    );
    const legacy = await r.db
      .selectFrom('messages')
      .select('source_key')
      .where('tenant_id', '=', box.tenant_id)
      .where('mailbox_id', '=', box.id)
      .where('source_kind', '=', 'pop3')
      .where('source_key', 'is not', null)
      .execute();
    for (const row of legacy) if (row.source_key) processed.add(row.source_key);
    const persistReceipt = async (tx: Kysely<DB>, uidl: string) => {
      const current = await tx
        .selectFrom('mailboxes')
        .select('id')
        .where('id', '=', box.id)
        .where('tenant_id', '=', box.tenant_id)
        .where('deleted_at', 'is', null)
        .where('status', '=', 'active')
        .where('connection_revision', '=', box.connection_revision)
        .forShare()
        .executeTakeFirst();
      if (!current) throw new Error('A configuração POP3 mudou durante a sincronização.');
      await tx
        .insertInto('pop3_receipts')
        .values({ tenant_id: box.tenant_id, mailbox_id: box.id, uidl })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    };
    for (const message of list) {
      if (processed.has(message.uid)) continue;
      if (message.size > MAIL_MESSAGE_MAX_BYTES)
        throw new Error(
          'Uma mensagem POP3 excede 50 MiB. A importação preserva o checkpoint para revisão.',
        );
      const source = await pop.retrieve(message.number);
      try {
        const thread = await ingestMessage(
          r,
          destination,
          inbox,
          {
            seq: message.number,
            uid: message.number,
            source,
            size: source.length,
            flags: new Set(),
          },
          {
            kind: 'pop3',
            key: transport ? `${box.id}:${message.uid}` : message.uid,
            historical: !box.last_synced_at,
            transportOrigin: transport ? box.email_address : undefined,
            pop3SourceMailboxId: box.id,
            persisted: (tx) => persistReceipt(tx, message.uid),
          },
        );
        if (thread) affected.add(thread);
        processed.add(message.uid);
      } catch (error) {
        if (!isStorageQuotaError(error)) throw error;
        const state = await quotaResumeState(r, box.tenant_id, destination.id);
        if (!state) throw error;
        await sql`update mailbox_storage_limits set paused_at=now(),sync_checkpoint=${JSON.stringify({ protocol: 'pop3', uidl: message.uid, folder_id: inbox.id, uidvalidity: 'POP3-UIDL', next_uid: message.number, last_uid: 0, tenant_used: state.tenant_used, mailbox_used: state.mailbox_used, tenant_limit: state.tenant_limit, mailbox_limit: state.mailbox_limit, reason: (error as Error).message })}::jsonb where tenant_id=${box.tenant_id}::uuid and mailbox_id=${destination.id}::uuid`.execute(
          r.db,
        );
        r.io
          .to('mailbox:' + destination.id)
          .emit('mailbox:storage', { mailbox_id: destination.id, paused: true });
        return;
      }
    }
    await applyPendingRules(r, destination, null);
    await r.db
      .updateTable('mailboxes')
      .set({ last_synced_at: new Date(), last_error: null })
      .where('id', '=', box.id)
      .where('connection_revision', '=', box.connection_revision)
      .execute();
    await sql`update mailbox_storage_limits set paused_at=null,sync_checkpoint=null where mailbox_id=${destination.id}::uuid`.execute(
      r.db,
    );
  } catch (error) {
    // Do not log credentials or remote payloads.
    r.log.warn({ mailbox_id: box.id }, 'Sincronização POP3 interrompida.');
    if (isConnectionError(error)) await markMailboxError(r, box, error);
    else throw error;
  } finally {
    await pop.quit().catch(() => pop.close());
    emitThreads(r, destination.id, [...affected]);
  }
}
