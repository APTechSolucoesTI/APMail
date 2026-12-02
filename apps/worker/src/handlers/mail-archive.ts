import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { resolve } from 'node:path';
import {
  ensureLocalFolders,
  createArchiveFolderResolver,
  isStorageQuotaError,
  audit,
} from '@apmail/db';
import { MAIL_MESSAGE_MAX_BYTES } from '@apmail/shared';
import { withMailboxLock } from '../lib/mailbox-lock.js';
import { ingestMessage } from '../imap/ingest-message.js';
import { emitThreads } from '../lib/events.js';
import { readMailArchive } from '../archives/read-mail-archive.js';
import type { WorkerResources } from '../resources.js';
import { mailText } from '../lib/mail-text.js';
export async function handleMailArchive(r: WorkerResources, importId: string, jobId: string) {
  const task = await r.db
    .selectFrom('mail_archive_imports')
    .selectAll()
    .where('id', '=', importId)
    .executeTakeFirst();
  if (!task || !task.storage_path || !['queued', 'running'].includes(task.state)) return;
  const result = await withMailboxLock(
    r.redis,
    task.mailbox_id,
    jobId,
    async () => {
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
      if (!box || !tenant) return;
      const active = await r.db
        .updateTable('mail_archive_imports')
        .set({ state: 'running', last_error: null, updated_at: new Date() })
        .where('id', '=', task.id)
        .where('state', 'in', ['queued', 'running'])
        .returning(['cursor', 'analyzed_at'])
        .executeTakeFirst();
      if (!active) return;
      const affected = new Set<string>();
      let index = 0;
      // Legacy tasks retain their MIME sequence so a saved cursor never skips different mail.
      const preserveEnumeration = !task.mark_read;
      try {
        // Count the actual converted MIME without writing an expanded copy to disk.
        // PST/OST container sizes and ZIP sizes cannot predict this reliably.
        if (!active.analyzed_at) {
          const paths = new Set<string>();
          const collectFolder = (path: string) => {
            if (path.length > 16384 || (!paths.has(mailText(path)) && paths.size >= 100000))
              throw new Error('O arquivo excede o limite de estrutura de pastas.');
            paths.add(mailText(path));
          };
          let messages = 0,
            expanded = 0n,
            lastProgress = 0;
          const saveAnalysis = async (complete = false) => {
            const saved = await r.db
              .updateTable('mail_archive_imports')
              .set({
                analyzed_messages: messages,
                expanded_bytes: expanded.toString(),
                analyzed_at: complete ? new Date() : null,
                ...(complete ? { folder_manifest: sql`${JSON.stringify([...paths])}::jsonb` } : {}),
                updated_at: new Date(),
              })
              .where('id', '=', task.id)
              .where('state', '=', 'running')
              .returning('id')
              .executeTakeFirst();
            if (!saved) throw new Error('Importação interrompida.');
            r.io
              .to('mailbox:' + box.id)
              .emit('mail:archive-progress', { mailbox_id: box.id, import_id: task.id });
            lastProgress = Date.now();
          };
          await saveAnalysis();
          for await (const item of readMailArchive(
            resolve(r.env.STORAGE_DIR, task.storage_path!),
            task.format,
            task.filename,
            collectFolder,
            preserveEnumeration,
          )) {
            collectFolder(item.folder);
            messages++;
            expanded += BigInt(item.raw.length);
            if (messages % 25 === 0 || Date.now() - lastProgress >= 2000) await saveAnalysis();
          }
          if (!messages)
            throw new Error('O arquivo não contém mensagens de e-mail em formato suportado.');
          await saveAnalysis(true);
          task.folder_manifest = [...paths];
        }
        if (!box.import_started_at) {
          box.import_started_at = new Date();
          await r.db
            .updateTable('mailboxes')
            .set({ import_started_at: box.import_started_at })
            .where('id', '=', box.id)
            .execute();
        }
        if (box.receiving_protocol !== 'imap')
          await ensureLocalFolders(r.db, box.tenant_id, box.id);
        const resolveFolder = await createArchiveFolderResolver(r.db, box, {
          targetFolder: task.target_folder,
        });
        // Analysis preserves empty folders and paths before any checkpoint is advanced.
        const manifest = Array.isArray(task.folder_manifest)
          ? task.folder_manifest.filter((path): path is string => typeof path === 'string')
          : [];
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
        for await (const item of readMailArchive(
          resolve(r.env.STORAGE_DIR, task.storage_path!),
          task.format,
          task.filename,
          undefined,
          preserveEnumeration,
        )) {
          index++;
          if (index <= active.cursor) continue;
          if (
            (
              await r.db
                .selectFrom('mail_archive_imports')
                .select('state')
                .where('id', '=', task.id)
                .executeTakeFirst()
            )?.state !== 'running'
          )
            return;
          if (item.raw.length > MAIL_MESSAGE_MAX_BYTES)
            throw new Error('Mensagem acima de 50 MiB.');
          const folder = await resolveFolder(mailText(item.folder), undefined, task.format);
          const key = createHash('sha256').update(item.raw).digest('hex');
          const thread = await ingestMessage(
            r,
            box,
            folder,
            { seq: index, uid: index, source: item.raw, size: item.raw.length, flags: new Set() },
            {
              kind: 'archive',
              key,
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
                    processed_bytes: sql`processed_bytes+${item.raw.length}`,
                    added_storage_bytes: sql`added_storage_bytes+${addedStorageBytes.toString()}::bigint`,
                    updated_at: new Date(),
                  })
                  .where('id', '=', task.id)
                  .where('state', '=', 'running')
                  .returning('id')
                  .executeTakeFirst();
                if (!saved) throw new Error('Importação interrompida.');
              },
            },
          );
          affected.add(thread);
          if (index % 25 === 0) {
            emitThreads(r, box.id, [...affected]);
            affected.clear();
            r.io
              .to('mailbox:' + box.id)
              .emit('mail:archive-progress', { mailbox_id: box.id, import_id: task.id });
          }
        }
        if (index === 0)
          throw new Error('O arquivo não contém mensagens de e-mail em formato suportado.');
        // Confirm completion before unlinking the source: a database failure must
        // never leave a failed, resumable task without its original archive.
        const completed = await r.db
          .updateTable('mail_archive_imports')
          .set({ state: 'completed', updated_at: new Date() })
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
          r.log.warn(
            { import_id: task.id },
            'Importação concluída; limpeza da origem será repetida.',
          );
        }
        await audit(r.db, {
          tenantId: box.tenant_id,
          actorId: task.created_by,
          action: 'mail.archive_completed',
          entityType: 'mailbox',
          entityId: box.id,
          metadata: { import_id: task.id, processed: index, format: task.format },
        }).catch(() => undefined);
      } catch (error) {
        const state = isStorageQuotaError(error) ? 'paused' : 'failed';
        const text = isStorageQuotaError(error)
          ? 'Importação pausada pela cota. Amplie ou redistribua o armazenamento e clique em Retomar. O checkpoint foi preservado.'
          : error instanceof Error && !/password|secret|token/i.test(error.message)
            ? mailText(error.message).slice(0, 300)
            : 'Não foi possível processar o arquivo de e-mail.';
        await r.db
          .updateTable('mail_archive_imports')
          .set({ state, last_error: text, updated_at: new Date() })
          .where('id', '=', task.id)
          .where('state', '=', 'running')
          .execute();
        r.log.warn(
          { import_id: task.id, state },
          'Importação de arquivo interrompida; checkpoint preservado.',
        );
      } finally {
        emitThreads(r, box.id, [...affected]);
        r.io.to('mailbox:' + box.id).emit('folders:changed', { mailbox_id: box.id });
        r.io
          .to('mailbox:' + box.id)
          .emit('mail:archive-progress', { mailbox_id: box.id, import_id: task.id });
      }
    },
    30000,
  );
  if (result === 'skipped') throw new Error('Caixa ocupada. A importação será retomada.');
}
