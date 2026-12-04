export const MAILBOX_PERMS = [
  'read',
  'send',
  'note',
  'queue',
  'assign_self',
  'assign_others',
  'organize',
  'move',
  'delete',
  'restore',
  'flag',
  'rules',
  'cancel_any',
  'dashboard',
] as const;
export type MailboxPerm = (typeof MAILBOX_PERMS)[number];
export type MailboxRole = 'mailbox_admin' | 'supervisor' | 'editor' | 'viewer';
export type TenantRole = 'owner' | 'admin' | 'member' | 'supervisor';
export const isTenantAdmin = (role: string | null | undefined): boolean =>
  role === 'owner' || role === 'admin';
export const SUPERVISOR_CAPABILITIES = [
  'rules',
  'assign_others',
  'dashboard',
  'audit',
  'members',
  'contacts_manage',
] as const;
export type SupervisorCapability = (typeof SUPERVISOR_CAPABILITIES)[number];
export const CAPABILITY_LABELS: Record<SupervisorCapability, string> = {
  rules: 'Gerenciar regras da caixa',
  assign_others: 'Atribuir a outros',
  dashboard: 'Ver dashboard',
  audit: 'Ver auditoria',
  members: 'Ver equipe',
  contacts_manage: 'Gerenciar exclusão de contatos e empresas',
};
export const canDelegate = (
  role: TenantRole | null,
  capabilities: readonly string[] | undefined,
  permission: string,
): boolean => role === 'supervisor' && !!capabilities?.includes(permission);
/**
 * Ticket operations are the same for operators, supervisors and mailbox admins: they differ
 * only in how many tickets they see (mailboxes.operator_visibility) and in mailbox management
 * (rules) and team metrics (dashboard).
 */
export const OPERATIONAL_PERMS = [
  'read',
  'send',
  'note',
  'queue',
  'assign_self',
  'assign_others',
  'organize',
  'move',
  'delete',
  'restore',
  'flag',
  'cancel_any',
] as const satisfies readonly MailboxPerm[];
export const ROLE_PERMS: Record<MailboxRole, readonly MailboxPerm[]> = {
  viewer: ['read'],
  editor: OPERATIONAL_PERMS,
  supervisor: [...OPERATIONAL_PERMS, 'dashboard'],
  mailbox_admin: MAILBOX_PERMS,
};
export const can = (role: MailboxRole | null, perm: MailboxPerm): boolean =>
  !!role && ROLE_PERMS[role].includes(perm);
