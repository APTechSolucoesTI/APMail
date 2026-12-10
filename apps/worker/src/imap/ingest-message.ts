import { randomUUID } from 'node:crypto';
import { readAutoReplyTarget } from '../lib/auto-reply.js';
import { simpleParser, type AddressObject } from 'mailparser';
import type { FetchMessageObject } from 'imapflow';
import {
  resolveThread,
  touchThreads,
  assignIndividualMailboxOwnerOnInbound,
  asJson,
  sanitizeEmailHtml,
  htmlToText,
  messageSnippet,
  type DB,
  assertStorageCapacity,
  lockStorageTenant,
  applyCalendarMessage,
  registerSecurityFile,
  enqueueSecurityScan,
} from '@apmail/db';
import { isAutomated, type Address } from '@apmail/shared';
import { sql, type Selectable, type Kysely } from 'kysely';
import type { WorkerResources } from '../resources.js';
import type { Mailbox } from './connect.js';
import { mailText } from '../lib/mail-text.js';
import { readMdnRequest, isMdnReport, processMdnReceipt } from '../lib/mdn.js';
import { emitThreads } from '../lib/events.js';
import { readCalendarInvite } from '../lib/calendar.js';
function addresses(value: AddressObject | AddressObject[] | undefined): Address[] {
  return (Array.isArray(value) ? value : [value]).flatMap((v) =>
    (v?.value ?? []).flatMap((a) =>
      a.address
        ? [{ name: mailText(a.name ?? ''), address: mailText(a.address).toLowerCase() }]
        : [],
    ),
  );
}
export async function ingestMessage(
  r: WorkerResources,
  box: Mailbox,
  folder: Selectable<DB['folders']>,
  msg: FetchMessageObject,
  external?: {
    kind: 'archive' | 'pop3';
    key: string;
    historical: boolean;
    measureStorage?: boolean;
    markRead?: boolean;
    transportOrigin?: string;
    pop3SourceMailboxId?: string;
    persisted?: (tx: Kysely<DB>, imported: boolean, addedStorageBytes?: bigint) => Promise<void>;
  },
): Promise<string> {
  const duplicate = await r.db
    .selectFrom('messages')
    .select('thread_id')
    .$if(!external, (q) =>
      q
        .where('folder_id', '=', folder.id)
        .where('imap_uid', '=', String(msg.uid))
        .where('deleted_at', 'is', null),
    )
    .$if(!!external, (q) =>
      q
        .where('mailbox_id', '=', box.id)
        .where('tenant_id', '=', box.tenant_id)
        .where('source_kind', '=', external!.kind)
        .where((eb) =>
          external!.kind === 'archive'
            ? eb.or([
                eb('source_key', '=', external!.key),
                eb('archive_reconstructed_key', '=', external!.key),
              ])
            : eb('source_key', '=', external!.key),
        ),
    )
    .executeTakeFirst();
  if (duplicate) {
    if (external?.persisted)
      await r.db.transaction().execute((tx) => external.persisted!(tx, false));
    return duplicate.thread_id;
  }
  const parsed = msg.source
    ? await simpleParser(msg.source, { keepCidLinks: true, skipHtmlToText: true })
    : null;
  const env = msg.envelope;
  const from = addresses(parsed?.from)[0] ?? {
    name: mailText(env?.from?.[0]?.name ?? ''),
    address: mailText(env?.from?.[0]?.address ?? '').toLowerCase(),
  };
  const header = mailText(
    parsed?.messageId ?? env?.messageId ?? `<apmail-${randomUUID()}@apmail.local>`,
  );
  if (!external) {
    const retained = await r.db
      .selectFrom('messages')
      .select('thread_id')
      .where('tenant_id', '=', box.tenant_id)
      .where('mailbox_id', '=', box.id)
      .where('retention_imap_folder_id', '=', folder.id)
      .where((eb) =>
        eb.or([
          ...(folder.uidvalidity
            ? [
                eb.and([
                  eb('retention_imap_uidvalidity', '=', folder.uidvalidity),
                  eb('retention_imap_uid', '=', String(msg.uid)),
                ]),
              ]
            : []),
          ...(parsed?.messageId || env?.messageId ? [eb('message_id_header', '=', header)] : []),
        ]),
      )
      .executeTakeFirst();
    if (retained) return retained.thread_id;
  }
  if (external?.kind === 'archive' && parsed?.messageId) {
    const existing = await r.db
      .selectFrom('messages')
      .select('thread_id')
      .where('tenant_id', '=', box.tenant_id)
      .where('mailbox_id', '=', box.id)
      .where('message_id_header', '=', header)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (existing) {
      if (external.persisted)
        await r.db.transaction().execute((tx) => external.persisted!(tx, false));
      return existing.thread_id;
    }
  }
  // POP3 receiving mail that a backup import already brought in (PST/MBOX of the same
  // account): same Message-ID and sender is the same message, so record the receipt only.
  if (external?.kind === 'pop3' && parsed?.messageId) {
    const imported = await r.db
      .selectFrom('messages')
      .select('thread_id')
      .where('tenant_id', '=', box.tenant_id)
      .where('mailbox_id', '=', box.id)
      .where('message_id_header', '=', header)
      .where('source_kind', '=', 'archive')
      .where('from_address', '=', from.address)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (imported) {
      if (external.persisted)
        await r.db.transaction().execute((tx) => external.persisted!(tx, false));
      return imported.thread_id;
    }
  }
  const sentCopy = await r.db
    .selectFrom('messages')
    .select(['id', 'thread_id'])
    .where('tenant_id', '=', box.tenant_id)
    .where('mailbox_id', '=', box.id)
    .where('message_id_header', '=', header)
    .where('imap_uid', 'is', null)
    .where('source_kind', '=', 'imap')
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (sentCopy && !external) {
    await r.db
      .updateTable('messages')
      .set({ folder_id: folder.id, imap_uid: msg.uid, size_bytes: msg.size ?? 0 })
      .where('id', '=', sentCopy.id)
      .execute();
    return sentCopy.thread_id;
  }
  const text = mailText(
    parsed
      ? (parsed.text ?? htmlToText(parsed.html || ''))
      : '(Mensagem muito grande para ser exibida no APMail. Abra no provedor de e-mail.)',
  );
  const own = [box.email_address, ...box.aliases].map((a) => a.toLowerCase());
  const date = [parsed?.date, env?.date, msg.internalDate].find(
    (value) => value instanceof Date && !isNaN(value.getTime()),
  );
  const message_at = date instanceof Date ? date : new Date();
  const prior = await r.db
    .selectFrom('messages')
    .select('is_historical')
    .where('tenant_id', '=', box.tenant_id)
    .where('mailbox_id', '=', box.id)
    .where('message_id_header', '=', header)
    .executeTakeFirst();
  // INTERNALDATE survives moves; a folder first discovered later must not turn new mail into history.
  const internalDate =
    msg.internalDate instanceof Date && !isNaN(msg.internalDate.getTime())
      ? msg.internalDate
      : null;
  const isHistorical =
    external?.historical ??
    prior?.is_historical ??
    (!!box.import_started_at &&
      (internalDate
        ? internalDate <= box.import_started_at
        : folder.initial_uid_end !== null && msg.uid <= Number(folder.initial_uid_end)));
  const eligible =
    !isHistorical ||
    (!!box.import_started_at &&
      box.history_classify_days > 0 &&
      message_at.getTime() >=
        box.import_started_at.getTime() - box.history_classify_days * 86400000);
  const metadata = {
    message_id_header: header,
    tenant_id: box.tenant_id,
    mailbox_id: box.id,
    subject: mailText(parsed?.subject ?? env?.subject ?? ''),
    message_at,
    in_reply_to:
      parsed?.inReplyTo || env?.inReplyTo
        ? mailText(parsed?.inReplyTo ?? env?.inReplyTo ?? '')
        : null,
    references_headers: (Array.isArray(parsed?.references)
      ? parsed.references
      : parsed?.references
        ? [parsed.references]
        : []
    )
      .slice(-50)
      .map(mailText),
    from_address: from.address,
    to_addresses: addresses(parsed?.to).length
      ? addresses(parsed?.to)
      : (env?.to ?? []).map((a) => ({
          name: mailText(a.name ?? ''),
          address: mailText(a.address ?? '').toLowerCase(),
        })),
    cc_addresses: addresses(parsed?.cc),
  };
  const id = randomUUID(),
    written: string[] = [];
  const scans: Awaited<ReturnType<typeof registerSecurityFile>>[] = [];
  let result: string;
  let calendarChanged = false;
  try {
    result = await r.db.transaction().execute(async (trx) => {
      await lockStorageTenant(trx, box.tenant_id);
      const liveBox = await trx
        .selectFrom('mailboxes')
        .select('id')
        .where('id', '=', box.id)
        .where('tenant_id', '=', box.tenant_id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (!liveBox) throw new Error('A caixa foi excluída.');
      if (external?.pop3SourceMailboxId && parsed?.messageId && date instanceof Date) {
        // POP after an IMAP migration can present copies already in the local history.
        // Match stable metadata as well as Message-ID, and keep any existing record in place.
        const priorCopy = await trx
          .selectFrom('messages')
          .select(['id', 'mailbox_id', 'thread_id', 'transport_origin_address'])
          .where('tenant_id', '=', box.tenant_id)
          .where('mailbox_id', 'in', [box.id, external.pop3SourceMailboxId])
          .where('direction', '=', 'inbound')
          .where('message_id_header', '=', header)
          .where('from_address', '=', metadata.from_address)
          .where('subject', '=', metadata.subject)
          .where('message_at', '=', date)
          .where('body_text', '=', text)
          .orderBy(sql`mailbox_id = ${box.id}`, 'desc')
          .executeTakeFirst();
        if (priorCopy) {
          if (
            external.transportOrigin &&
            priorCopy.mailbox_id === box.id &&
            !priorCopy.transport_origin_address
          )
            await trx
              .updateTable('messages')
              .set({ transport_origin_address: external.transportOrigin })
              .where('id', '=', priorCopy.id)
              .execute();
          await external.persisted?.(trx, false);
          return priorCopy.mailbox_id === box.id ? priorCopy.thread_id : '';
        }
      }
      const usage = async () =>
        BigInt(
          (
            await sql<{
              bytes: string;
            }>`select storage_quota_usage(${box.tenant_id}::uuid,${box.id}::uuid)::text as bytes`.execute(
              trx,
            )
          ).rows[0]!.bytes,
        );
      const before = external?.measureStorage ? await usage() : 0n;
      // Recheck under the tenant lock: concurrent folder/import deliveries may have
      // persisted this identity after the optimistic read above.
      const persistedIdentity = await trx
        .selectFrom('messages')
        .select('id')
        .where('tenant_id', '=', box.tenant_id)
        .where('mailbox_id', '=', box.id)
        .where('message_id_header', '=', header)
        .executeTakeFirst();
      const threadId = await resolveThread(trx, metadata, own);
      const previousInbound =
        external?.kind === 'archive' && external.markRead
          ? (
              await trx
                .selectFrom('threads')
                .select('last_inbound_at')
                .where('id', '=', threadId)
                .executeTakeFirstOrThrow()
            ).last_inbound_at
          : null;
      const hasMessage = await trx
        .selectFrom('messages')
        .select('id')
        .where('thread_id', '=', threadId)
        .executeTakeFirst();
      if (!hasMessage || eligible)
        await trx
          .updateTable('threads')
          .set({ history_queue_eligible: eligible })
          .where('id', '=', threadId)
          .execute();
      const rawPath =
        external && msg.source ? `mail-raw/${box.tenant_id}/${box.id}/${id}.eml` : null;
      if (rawPath && msg.source) {
        await r.storage.withDatabase(trx).writeFile(rawPath, msg.source);
        written.push(rawPath);
      }
      await trx
        .insertInto('messages')
        .values({
          ...metadata,
          to_addresses: asJson(metadata.to_addresses),
          cc_addresses: asJson(metadata.cc_addresses),
          id,
          source_kind: external?.kind ?? 'imap',
          source_key: external?.key ?? null,
          transport_origin_address: external?.transportOrigin ?? null,
          raw_storage_path: rawPath,
          is_historical: isHistorical,
          auto_reply_to: parsed && !isHistorical ? readAutoReplyTarget(parsed, own) : null,
          folder_id: folder.id,
          rules_inbox: folder.special_use === 'inbox',
          thread_id: threadId,
          imap_uid: external ? null : msg.uid,
          message_id_header: header,
          from_name: from.name,
          mdn_request: parsed ? asJson(readMdnRequest(parsed, box)) : null,
          is_mdn: parsed ? isMdnReport(parsed) : false,
          mdn_provider_seen:
            parsed && isMdnReport(parsed)
              ? external?.kind === 'pop3'
                ? false
                : !external && msg.flags
                  ? msg.flags.has('\\Seen')
                  : null
              : null,
          calendar_invite: parsed ? asJson(readCalendarInvite(parsed, from.address, own)) : null,
          bcc_addresses: asJson(addresses(parsed?.bcc)),
          reply_to_addresses: asJson(addresses(parsed?.replyTo)),
          direction: own.includes(from.address) ? 'outbound' : 'inbound',
          is_automated:
            (parsed ? isMdnReport(parsed) : false) ||
            isAutomated(
              from.address,
              Object.fromEntries([...(parsed?.headers ?? [])].map(([k, v]) => [k, String(v)])),
            ),
          body_text: text,
          body_html: mailText(sanitizeEmailHtml(mailText(parsed?.html || ''), text)),
          body_html_original: parsed?.html ? mailText(parsed.html) : null,
          snippet: messageSnippet(text),
          has_attachments: !!parsed?.attachments.some(
            (a) => a.contentDisposition !== 'inline' || !a.cid,
          ),
          size_bytes: msg.size ?? 0,
          is_flagged: msg.flags?.has('\\Flagged') ?? false,
          // Provider read state of IMAP copies (content was fetched with BODY.PEEK).
          imap_seen: external || !msg.flags ? null : msg.flags.has('\\Seen'),
        })
        .execute();
      if (rawPath && msg.source)
        scans.push(
          await registerSecurityFile(trx, {
            storage_key: rawPath,
            tenant_id: box.tenant_id,
            mailbox_id: box.id,
            message_id: id,
            resource_id: id,
            filename: 'message.eml',
            content_type: 'message/rfc822',
            size_bytes: msg.source.length,
            kind: 'mail_raw',
          }),
        );
      for (const a of parsed?.attachments ?? []) {
        const attachmentId = randomUUID(),
          path = `attachments/${box.tenant_id}/${box.id}/${id}/${attachmentId}`;
        await r.storage.withDatabase(trx).writeFile(path, a.content);
        written.push(path);
        await trx
          .insertInto('attachments')
          .values({
            id: attachmentId,
            tenant_id: box.tenant_id,
            mailbox_id: box.id,
            message_id: id,
            filename: mailText(a.filename ?? 'anexo'),
            content_type: mailText(a.contentType),
            size_bytes: a.size,
            content_id: a.cid === undefined ? null : mailText(a.cid),
            is_inline: a.contentDisposition === 'inline' && !!a.cid,
            storage_path: path,
          })
          .execute();
        scans.push(
          await registerSecurityFile(trx, {
            storage_key: path,
            tenant_id: box.tenant_id,
            mailbox_id: box.id,
            message_id: id,
            resource_id: attachmentId,
            filename: mailText(a.filename ?? 'anexo'),
            content_type: mailText(a.contentType),
            size_bytes: a.size,
            kind: 'attachment',
          }),
        );
      }
      // A second folder copy, old import or automated receipt must not claim service ownership.
      if (
        !isHistorical &&
        !persistedIdentity &&
        external?.kind !== 'archive' &&
        !own.includes(from.address) &&
        !(parsed ? isMdnReport(parsed) : false) &&
        !isAutomated(
          from.address,
          Object.fromEntries([...(parsed?.headers ?? [])].map(([k, v]) => [k, String(v)])),
        ) &&
        !['trash', 'junk', 'sent', 'drafts'].includes(folder.special_use ?? '')
      )
        await assignIndividualMailboxOwnerOnInbound(trx, threadId);
      await touchThreads(
        trx,
        [threadId],
        own.includes(from.address) ? 'outbound' : 'inbound',
        null,
      );
      if (external?.kind === 'archive' && external.markRead) {
        const cutoff = (
          await trx
            .selectFrom('threads')
            .select('last_inbound_at')
            .where('id', '=', threadId)
            .executeTakeFirstOrThrow()
        ).last_inbound_at;
        // Preserve an existing unread conversation, including live IMAP/POP mail.
        // Advance only to actual imported message time, so future mail remains unread.
        if (cutoff)
          await sql`update threads set last_read_at=greatest(last_read_at,${cutoff}::timestamptz)
            where id=${threadId}::uuid and tenant_id=${box.tenant_id}::uuid
              and (${previousInbound}::timestamptz is null or last_read_at >= ${previousInbound}::timestamptz)`.execute(
            trx,
          );
      }
      const confirmedThreads = parsed
        ? await processMdnReceipt(trx, parsed, box.tenant_id, box.id, id)
        : [];
      if (confirmedThreads.length) emitThreads(r, box.id, confirmedThreads);
      const invite = parsed ? readCalendarInvite(parsed, from.address, own) : null;
      if (invite && !isHistorical) {
        await applyCalendarMessage(trx, invite, box.tenant_id, box.id, from.address);
        calendarChanged = true;
      }
      await assertStorageCapacity(trx, box.tenant_id, box.id);
      if (external?.persisted) {
        const growth = external.measureStorage ? (await usage()) - before : 0n;
        await external.persisted(trx, true, growth > 0n ? growth : 0n);
      }
      return threadId;
    });
  } catch (error) {
    await Promise.all(
      written.map((path) =>
        r.storage
          .removeFile(path)
          .catch(() =>
            r.log.warn({ mailbox_id: box.id }, 'Limpeza de anexo pendente de reconciliação.'),
          ),
      ),
    );
    throw error;
  }
  // Backup imports can register millions of files: the antivirus sweep feeds them to the
  // scanner in bounded batches (topUpBulkScans) instead of one Redis job per file.
  if (external?.kind !== 'archive')
    for (const file of scans)
      await enqueueSecurityScan(r.queues['antivirus-scan'], file).catch(() =>
        r.log.warn({ mailbox_id: box.id }, 'Verificação de anexo aguardando recuperação da fila.'),
      );
  if (calendarChanged) r.io.to('mailbox:' + box.id).emit('calendar:changed', {});
  return result;
}
