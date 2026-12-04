import { api } from './api';
import { queryClient } from './query-client';
import { redirect } from '@tanstack/react-router';
import {
  can,
  hasAccess,
  type AccessPermission,
  type MailboxRole,
  type TenantRole,
  type MailboxPerm,
} from '@apmail/shared';
import { createContext, useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
export const TenantContext = createContext<string | null>(null);
export const useTenantId = () => useContext(TenantContext);
export type Preferences = {
  theme: 'light' | 'dark';
  density: 'comfortable' | 'compact';
  timezone: string;
  notify_mentions: boolean;
  notify_assignments: boolean;
  notify_chat: boolean;
  desktop_notifications: boolean;
  load_remote_images: boolean;
  request_read_receipt?: boolean;
  mail_queues_enabled?: boolean;
  mail_page_size?: 0 | 50 | 100 | 200;
  mail_summary_enabled?: boolean;
  mail_group_by_domain?: boolean;
};
export type Me = {
  user: { id: string; email: string; full_name: string; avatar_url: string | null };
  tenants: {
    id: string;
    name: string;
    slug: string;
    mail_queues_enabled?: boolean;
    global_mail_assignee_filter?: 'me' | 'any' | null;
    overdue_queue_label?: string | null;
    role: TenantRole;
    capabilities: string[];
    access_profile_id?: string | null;
    access_profile_name?: string | null;
    access_permissions?: string[] | null;
    has_custom_permissions?: boolean;
  }[];
  platform_admin: boolean;
  support: null;
  current_tenant_id: string | null;
  preferences: Preferences;
};
export type Mailbox = {
  box_type?: 'individual' | 'global' | 'transport';
  sla_schedule_mode?: 'global' | 'user';
  operator_visibility?: 'all' | 'own' | 'own_unassigned';
  transport_destination_id?: string | null;
  owner_user_id?: string | null;
  queues_enabled?: boolean;
  receiving_protocol?: 'imap' | 'pop3' | 'local';
  id: string;
  name: string;
  email_address: string;
  domain_id?: string | null;
  status: 'pending' | 'active' | 'error' | 'disabled';
  last_error: string | null;
  last_synced_at: string | null;
  connection_error_kind?: 'transient' | 'authentication' | 'security' | null;
  connection_failures?: number;
  connection_failed_at?: string | null;
  next_connection_attempt_at?: string | null;
  role: MailboxRole;
  permissions?: MailboxPerm[];
  imap_host?: string;
  imap_port?: number;
  imap_secure?: boolean;
  smtp_host?: string;
  smtp_port?: number;
  smtp_secure?: boolean;
  username?: string;
  aliases: string[];
  from_name_template: string;
  append_sent_copy: boolean;
};
export type MailboxConfiguration = Omit<Mailbox, 'role'> & { role: MailboxRole | null };
export const canMailbox = (
  box: Pick<Mailbox, 'role' | 'permissions' | 'receiving_protocol'>,
  permission: MailboxPerm,
) =>
  (permission !== 'send' || box.receiving_protocol !== 'local') &&
  (box.permissions?.includes(permission) ?? can(box.role, permission));
export const meQuery = { queryKey: ['me'], queryFn: () => api<Me>('/auth/me'), retry: false };
export const useMailQueues = (mailboxId?: string) => {
  const tenant = useTenantId();
  const boxes = useQuery({
    queryKey: ['mailboxes', tenant],
    queryFn: () => api<Mailbox[]>('/mailboxes'),
    enabled: !!tenant,
  }).data;
  return mailboxId
    ? boxes?.find((box) => box.id === mailboxId)?.queues_enabled !== false
    : !!boxes?.some((box) => box.queues_enabled !== false);
};
export const useUserId = () => useQuery(meQuery).data?.user.id;
/** Overdue queue name; a company may rename it (e.g. "Responder Urgente"). */
export const useOverdueQueueLabel = () => {
  const tenant = useTenantId();
  return (
    useQuery(meQuery).data?.tenants.find((t) => t.id === tenant)?.overdue_queue_label ||
    'Fora do SLA'
  );
};
export const useAccess = (permission: AccessPermission) => {
  const me = useQuery(meQuery).data;
  return hasAccess(
    me?.tenants.find((t) => t.id === me.current_tenant_id),
    permission,
  );
};
export async function requireUser() {
  try {
    return await queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'outside_access_schedule')
      throw redirect({ to: '/login', search: { reason: 'outside_schedule' } });
    if (error instanceof Error && 'status' in error && error.status === 401)
      throw redirect({ to: '/login' });
    throw error;
  }
}
export async function requireCompany() {
  const me = await requireUser();
  if (me.platform_admin) throw redirect({ to: '/superadmin' });
  if (!me.current_tenant_id) throw redirect({ to: '/onboarding' });
  return me;
}
