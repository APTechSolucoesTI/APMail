import { z } from 'zod';
import { can, type MailboxRole } from '@apmail/shared';
export const mailSearchSchema = z.object({
  view: z.enum(['folder', 'queue', 'label', 'search', 'drafts']).default('folder'),
  folderId: z.uuid().optional(),
  queue: z
    .enum(['to_reply', 'in_progress', 'awaiting_reply', 'scheduled', 'done', 'overdue'])
    .optional(),
  labelId: z.uuid().optional(),
  q: z.coerce.string().max(200).optional(),
  unread: z.boolean().optional(),
  assigned: z.union([z.enum(['any', 'me', 'unassigned']), z.uuid()]).optional(),
  mailboxId: z.uuid().optional(),
  status: z
    .enum(['none', 'to_reply', 'in_progress', 'awaiting_reply', 'scheduled', 'done'])
    .optional(),
  from: z.iso.date().optional(),
  until: z.iso.date().optional(),
  sort: z.enum(['recent', 'oldest', 'waiting_longest']).default('recent'),
  page: z.number().int().min(1).default(1),
  pageSize: z
    .union([
      z.literal(0),
      z.literal(10),
      z.literal(20),
      z.literal(25),
      z.literal(30),
      z.literal(50),
      z.literal(100),
      z.literal(200),
    ])
    .optional(),
  thread: z.uuid().optional(),
  message: z.uuid().optional(),
  compose: z.string().optional(),
  composeThread: z.uuid().optional(),
  fromSummary: z.boolean().optional(),
  toEmail: z.email().max(254).optional(),
  toName: z.string().max(120).optional(),
});
export type MailSearch = z.infer<typeof mailSearchSchema>;

export function mailboxInitialAssignee(
  search: Pick<MailSearch, 'assigned' | 'view'>,
  mailbox: { box_type?: string; role?: MailboxRole | null } | undefined,
  preference?: 'me' | 'any' | null,
) {
  if (search.assigned) return search.assigned;
  if ((mailbox?.box_type ?? 'global') !== 'global' || !['folder', 'queue'].includes(search.view))
    return 'any';
  return preference ?? (can(mailbox?.role ?? null, 'assign_others') ? 'me' : 'any');
}
