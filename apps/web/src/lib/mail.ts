import type { AttachmentSecurity } from './antivirus';
import type { Address, MailboxRole, ContactResolution, MdnRequest } from '@apmail/shared';
import type { PersonalLabel } from './organization';
export const threadDetailKey = (
  tenantId: string | null,
  threadId: string | undefined,
  messageId?: string,
  folderId?: string,
) =>
  messageId
    ? ['thread', tenantId, threadId, messageId]
    : folderId
      ? ['thread', tenantId, threadId, 'folder', folderId]
      : ['thread', tenantId, threadId];
export type Folder = {
  id: string;
  name: string;
  parent_id: string | null;
  special_use: string | null;
  imap_path?: string;
  is_local?: boolean;
  delimiter?: string;
  sort_order?: number;
  special_use_official?: boolean;
  unread_count: number;
  children: Folder[];
};
export type Thread = {
  mailbox_id?: string;
  mailbox_name?: string;
  mailbox_email?: string;
  pending_task_count?: number;
  completed_task_count?: number;
  id: string;
  message_id?: string | null;
  subject: string;
  snippet: string;
  participants: string[];
  message_count: number;
  has_attachments: boolean;
  last_message_at: string | null;
  last_inbound_at: string | null;
  queue_status: 'none' | 'to_reply' | 'in_progress' | 'awaiting_reply' | 'scheduled' | 'done';
  service_started_at?: string | null;
  queues_enabled?: boolean;
  queue_excluded?: boolean;
  is_unread: boolean;
  is_pinned: boolean;
  is_pinned_global?: boolean;
  is_pinned_personal?: boolean;
  is_flagged?: boolean;
  has_pending_message_action?: boolean;
  has_reply?: boolean;
  labels: PersonalLabel[];
  assigned_to: { id: string; full_name: string; avatar_url: string | null } | null;
  is_overdue: boolean;
  is_assignee_overdue?: boolean;
  has_scheduled: boolean;
  latest_from: { name: string; address: string };
  latest_to?: Address[];
  direction?: 'inbound' | 'outbound';
  read_receipt_status?: 'waiting' | 'confirmed' | null;
};
export type Attachment = {
  security?: AttachmentSecurity | null;
  id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  content_id: string | null;
  is_inline: boolean;
};
export type Message = {
  direction?: 'inbound' | 'outbound';
  request_read_receipt?: boolean;
  calendar_invite?: import('@apmail/shared').CalendarInvite | null;
  mdn_request?: MdnRequest | null;
  is_mdn?: boolean;
  mdn_decision?: { decision: string; status: string | null; last_error: string | null } | null;
  read_receipts?: {
    recipient_address: string;
    disposition: string;
    received_at: string;
    reported_at: string | null;
  }[];
  id: string;
  folder_id: string | null;
  subject: string;
  from_address: string;
  transport_origin_address?: string | null;
  from_name: string;
  to_addresses: Address[];
  cc_addresses: Address[];
  bcc_addresses?: Address[];
  reply_to_addresses: Address[];
  message_at: string;
  snippet: string;
  body_html: string | null;
  body_text: string;
  is_flagged: boolean;
  pending_action: boolean;
  attachments: Attachment[];
  sent_by: { id: string; full_name: string } | null;
};
export type ThreadDetail = {
  delegated?: boolean;
  mailbox?: import('./auth').Mailbox;
  contacts?: ContactResolution;
  is_pinned_personal?: boolean;
  is_pinned_global?: boolean;
  labels: PersonalLabel[];
  thread: Thread;
  messages: Message[];
  cid_map: Record<string, string>;
  is_pinned: boolean;
  last_read_at: string | null;
  my_role: MailboxRole;
  pending_outbox: {
    id: string;
    status: string;
    scheduled_at: string | null;
    created_by: string;
    created_by_name: string;
  }[];
};
export const folderLabel = (f: Folder) =>
  f.special_use === 'junk' && !f.special_use_official
    ? `Spam (${f.imap_path ?? f.name})`
    : ({
        inbox: 'Caixa de entrada',
        sent: 'Enviados',
        drafts: 'Rascunhos',
        archive: 'Arquivo',
        junk: 'Spam',
        trash: 'Lixeira',
      }[f.special_use ?? ''] ?? f.name);
export const flattenFolders = (folders: Folder[]): Folder[] =>
  folders.flatMap((f) => [f, ...flattenFolders(f.children)]);
