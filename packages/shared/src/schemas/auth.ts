import { z } from 'zod';
import { companyDetailsSchema } from '../company.js';
import { mailboxSyncDaysSchema } from '../mailbox-sync.js';
import { accessScheduleSchema } from '../access-schedule.js';
export const passwordSchema = z
  .string()
  .min(8, 'Use ao menos 8 caracteres.')
  .max(256)
  .regex(/[\p{L}]/u, 'Inclua uma letra.')
  .regex(/[0-9]/, 'Inclua um número.');
import { emailSchema } from './common.js';
import { SUPERVISOR_CAPABILITIES } from '../permissions.js';
export const capabilitiesSchema = z.array(z.enum(SUPERVISOR_CAPABILITIES)).max(6).default([]);
export const fullNameSchema = z.string().trim().min(2).max(120);
export const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(256) });
export type PasswordLoginResult =
  | { requires_two_factor: true; challenge: string; expires_at: string }
  | { requires_two_factor: false; user: { id: string; email: string; full_name: string } };
export type TwoFactorStatus = {
  enabled: boolean;
  enabled_at: string | null;
  recovery_codes_remaining: number;
};
export type TwoFactorSetup = { manual_key: string; qr_code: string; expires_at: string };
export const signupSchema = z.object({
  full_name: fullNameSchema,
  email: emailSchema,
  password: passwordSchema,
});
export const tenantSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().regex(/^[a-z0-9-]{3,60}$/),
  company_details: companyDetailsSchema.optional(),
});
export const timezoneSchema = z.string().refine((v) => {
  try {
    new Intl.DateTimeFormat('pt-BR', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}, 'Fuso horário inválido.');
export const tenantSettingsSchema = z
  .object({
    mail_queues_enabled: z.boolean().optional(),
    restrict_operators_to_assigned: z.boolean().optional(),
    archive_completed_after_days: z.number().int().min(0).max(365).optional(),
    contact_mode: z.enum(['tenant', 'personal']).optional(),
    /** Contacts mirrored from an external system (e.g. Curciol) can only be changed there. */
    contacts_integrated_readonly: z.boolean().optional(),
    max_attachment_mb: z.number().int().min(1).max(25),
    sla_first_response_hours: z.number().int().min(1).max(720),
    sla_first_response_minutes: z.number().int().min(1).max(43200),
    /** Company wording for the overdue queue; empty keeps "Fora do SLA". */
    overdue_queue_label: z.string().trim().max(40),
    /** Company service hours: SLA calendar of mailboxes in "global" mode and fallback of "user" mode. */
    service_schedule: accessScheduleSchema,
    default_sync_days: mailboxSyncDaysSchema,
    allow_external_auto_forward: z.boolean(),
    default_invitation_mailbox_id: z.union([
      z.uuid(),
      z.literal('').transform(() => null),
      z.null(),
    ]),
  })
  .partial();
export function firstResponseSlaMinutes(settings: unknown): number {
  const sla = settings as {
    sla_first_response_minutes?: number;
    sla_first_response_hours?: number;
  } | null;
  return sla?.sla_first_response_minutes ?? (sla?.sla_first_response_hours ?? 24) * 60;
}
export const preferencesSchema = z
  .object({
    theme: z.enum(['light', 'dark']),
    density: z.enum(['comfortable', 'compact']),
    timezone: timezoneSchema,
    notify_mentions: z.boolean(),
    notify_assignments: z.boolean(),
    notify_chat: z.boolean(),
    desktop_notifications: z.boolean(),
    load_remote_images: z.boolean(),
    request_read_receipt: z.boolean(),
    mail_page_size: z.coerce
      .number()
      .pipe(z.union([z.literal(0), z.literal(50), z.literal(100), z.literal(200)])),
    mail_summary_enabled: z.boolean(),
    mail_group_by_domain: z.boolean(),
  })
  .partial();
export const tableConfigSchema = z.object({
  visible: z.array(z.string().min(1).max(80)).min(1).max(100),
  order: z.array(z.string().min(1).max(80)).min(1).max(100),
  pageSize: z.union([z.literal(10), z.literal(20), z.literal(30), z.literal(50), z.literal(100)]),
});
export const mailboxRoleSchema = z.enum(['mailbox_admin', 'supervisor', 'editor', 'viewer']);
export const mailboxAccessSchema = z.object({
  mailbox_id: z.uuid(),
  role: mailboxRoleSchema.nullable(),
  restrict_to_folders: z.boolean().default(false),
  folder_ids: z.array(z.uuid()).max(1000).default([]),
});
export const globalMailAssigneeFilterSchema = z.enum(['me', 'any']);
export const memberAccessSchema = z.object({
  access_profile_id: z.uuid().nullable().optional(),
  global_mail_assignee_filter: globalMailAssigneeFilterSchema.nullable().optional(),
  tenant_role: z.enum(['owner', 'admin', 'member', 'supervisor']),
  capabilities: capabilitiesSchema,
  mailbox_roles: z.array(mailboxAccessSchema).max(100),
});
export const invitationSchema = z.object({
  access_profile_id: z.uuid().nullable().optional(),
  email: emailSchema,
  tenant_role: z.enum(['admin', 'member', 'supervisor']),
  capabilities: capabilitiesSchema,
  sender_mailbox_id: z.uuid().optional(),
  mailbox_roles: z.array(z.object({ mailbox_id: z.uuid(), role: mailboxRoleSchema })).max(100),
});
export const mailboxSchema = z.object({
  box_type: z.enum(['individual', 'global', 'transport']).default('global'),
  transport_destination_id: z.uuid().nullable().default(null),
  queues_enabled: z.boolean().default(true),
  /** SLA calendar of the mailbox. Omitted on creation: individual = user, otherwise global. */
  sla_schedule_mode: z.enum(['global', 'user']).optional(),
  /** Operators: all tickets, only their own, or their own plus unassigned. */
  operator_visibility: z.enum(['all', 'own', 'own_unassigned']).optional(),
  owner_user_id: z.uuid().nullable().default(null),
  receiving_protocol: z.enum(['imap', 'pop3', 'local']).default('imap'),
  name: z.string().trim().min(2).max(80),
  email_address: emailSchema,
  aliases: z.array(emailSchema).max(30).default([]),
  from_name_template: z
    .string()
    .max(100)
    .refine((v) => !/[\r\n]/.test(v), 'Nome inválido.')
    .default('{mailbox_name}'),
  imap_host: z.string().trim().min(1).max(255),
  imap_port: z.number().int().min(1).max(65535),
  imap_secure: z.boolean(),
  smtp_host: z.string().trim().min(1).max(255),
  smtp_port: z.number().int().min(1).max(65535),
  smtp_secure: z.boolean(),
  username: z.string().min(1).max(254),
  password: z.string().min(1).max(256),
  sync_days: mailboxSyncDaysSchema.default(90),
  history_classify_days: z.number().int().min(0).max(90).default(0),
  append_sent_copy: z.boolean().default(true),
  members: z
    .array(z.object({ user_id: z.uuid(), role: mailboxRoleSchema }))
    .max(100)
    .default([]),
});
