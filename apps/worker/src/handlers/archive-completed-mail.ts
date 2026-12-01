import { lockStorageTenant } from '@apmail/db';
import { sql } from 'kysely';
import type { WorkerResources } from '../resources.js';
import { emitThreads } from '../lib/events.js';

export async function archiveCompletedMail(r: WorkerResources) {
  const tenants = await r.db
    .selectFrom('tenants')
    .select('id')
    .where('deleted_at', 'is', null)
    .where('suspended_at', 'is', null)
    .where(sql<boolean>`settings->>'archive_completed_after_days' ~ '^[1-9][0-9]{0,2}$'`)
    .execute();
  for (const { id } of tenants) {
    await sql`
      insert into folders(tenant_id,mailbox_id,name,imap_path,is_local)
      select b.tenant_id,b.id,'Arquivados','Arquivados',true from mailboxes b
      where b.tenant_id=${id}::uuid and b.deleted_at is null
        and b.receiving_protocol in ('pop3','local')
        and not exists(select 1 from folders f where f.tenant_id=b.tenant_id and f.mailbox_id=b.id
          and f.parent_id is null and lower(f.name)='arquivados' and f.deleted_at is null)
      on conflict (mailbox_id,imap_path) where deleted_at is null do nothing
    `.execute(r.db);
    const archived = await r.db.transaction().execute(async (tx) => {
      await lockStorageTenant(tx, id);
      const { days } = await tx
        .selectFrom('tenants')
        .select(sql<string | null>`settings->>'archive_completed_after_days'`.as('days'))
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .where('suspended_at', 'is', null)
        .executeTakeFirstOrThrow();
      const age = Number(days);
      if (!Number.isInteger(age) || age < 1 || age > 365) return [];
      return (
        await sql<{ id: string; mailbox_id: string }>`
          with destinations as (
            select distinct on (f.mailbox_id) f.mailbox_id,f.id
            from folders f join mailboxes b on b.id=f.mailbox_id and b.tenant_id=f.tenant_id
            where f.tenant_id=${id}::uuid and f.deleted_at is null and f.parent_id is null
              and lower(f.name)='arquivados' and b.deleted_at is null
              and b.receiving_protocol in ('pop3','local')
            order by f.mailbox_id,f.created_at,f.id
          ), candidates as materialized (
            select t.id,t.mailbox_id,d.id as destination_id
            from threads t join destinations d on d.mailbox_id=t.mailbox_id
            where t.tenant_id=${id}::uuid and t.deleted_at is null and t.queue_status='done'
              and t.auto_archived_at is null and t.last_inbound_at <= now()-make_interval(days=>${age})
              and exists(select 1 from messages m join folders f on f.id=m.folder_id and f.tenant_id=m.tenant_id
                where m.tenant_id=t.tenant_id and m.thread_id=t.id and m.mailbox_id=t.mailbox_id
                  and m.direction='inbound' and m.deleted_at is null and f.deleted_at is null
                  and coalesce(f.special_use::text,'') not in ('trash','junk'))
              and not exists(select 1 from messages m where m.tenant_id=t.tenant_id and m.thread_id=t.id
                and m.deleted_at is null and m.pending_action)
              and not exists(select 1 from messages m join folders f on f.id=m.folder_id and f.tenant_id=m.tenant_id
                where m.tenant_id=t.tenant_id and m.thread_id=t.id and m.direction='inbound'
                  and m.deleted_at is null and f.deleted_at is null and m.message_at > now()-make_interval(days=>${age})
                  and coalesce(f.special_use::text,'') not in ('trash','junk'))
            order by t.last_inbound_at,t.id
            limit 50 for update of t skip locked
          ), moved as (
            update messages m set folder_id=c.destination_id,imap_uid=null,rules_inbox=false
            from candidates c,folders f
            where m.tenant_id=${id}::uuid and m.thread_id=c.id and m.mailbox_id=c.mailbox_id
              and m.direction='inbound' and m.deleted_at is null and not m.pending_action
              and f.id=m.folder_id and f.tenant_id=m.tenant_id and f.deleted_at is null
              and f.id<>c.destination_id and coalesce(f.special_use::text,'') not in ('trash','junk')
            returning m.thread_id
          )
          update threads t set auto_archived_at=now() from candidates c
          where t.tenant_id=${id}::uuid and t.id=c.id
          returning t.id,t.mailbox_id
        `.execute(tx)
      ).rows;
    });
    const byMailbox = new Map<string, string[]>();
    for (const thread of archived) {
      const ids = byMailbox.get(thread.mailbox_id) ?? [];
      ids.push(thread.id);
      byMailbox.set(thread.mailbox_id, ids);
    }
    for (const [mailbox, ids] of byMailbox) emitThreads(r, mailbox, ids);
  }
}
