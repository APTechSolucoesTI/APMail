import { z } from 'zod';
export const mailArchiveFormats = ['pst', 'ost', 'mbox', 'eml', 'emlx', 'zip'] as const;
/** Largest accepted backup file (single PST/OST/MBOX/ZIP). */
export const MAIL_ARCHIVE_MAX_BYTES = 100 * 1024 ** 3;
/** Upload block: large enough to keep a 30 GB upload at ~2k requests, small enough to retry cheaply. */
export const MAIL_ARCHIVE_CHUNK_BYTES = 16 * 1024 ** 2;
export const MAIL_ARCHIVE_FINGERPRINT_BYTES = 64 * 1024;
export const MAIL_MESSAGE_MAX_BYTES = 50 * 1024 ** 2;
export const archiveFolderOrderSchema = z.enum(['original', 'alphabetical']);
export type ArchiveFolderOrder = z.infer<typeof archiveFolderOrderSchema>;
export const archiveTargetFolderSchema = z
  .string()
  .trim()
  .max(100)
  .refine((value) => !/[\\/]/.test(value), 'O nome da pasta não pode conter barras.')
  .transform((value) => value || null)
  .nullish();
export const archivePreflightSchema = z.object({
  folder_order: archiveFolderOrderSchema.default('original'),
  target_folder: archiveTargetFolderSchema,
  filename: z.string().trim().min(1).max(255),
  size_bytes: z.number().int().positive().max(MAIL_ARCHIVE_MAX_BYTES),
  upload_fingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export function mailArchiveFormat(filename: string) {
  const extension = filename.toLowerCase().split('.').at(-1);
  return mailArchiveFormats.find((value) => value === extension) ?? null;
}
export function archiveQuotaCheck(bytes: bigint, used: bigint, limit: bigint | null) {
  const remaining = limit === null ? null : limit > used ? limit - used : 0n;
  return {
    allowed: remaining === null || bytes <= remaining,
    near_limit: limit !== null && (used + bytes) * 100n >= limit * 90n,
    remaining_bytes: remaining?.toString() ?? null,
  };
}
export type MailArchiveTask = {
  folder_order: ArchiveFolderOrder;
  target_folder: string | null;
  mark_read: boolean;
  id: string;
  filename: string;
  format: string;
  size_bytes: string;
  uploaded_bytes: string;
  upload_fingerprint: string | null;
  analyzed_messages: number;
  expanded_bytes: string;
  processed_bytes: string;
  added_storage_bytes: string;
  analyzed_at: string | null;
  state: 'uploading' | 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  cursor: number;
  imported: number;
  skipped: number;
  /** Messages that could not be imported (details in the error list). */
  failed: number;
  retry_count: number;
  next_retry_at: string | null;
  uploaded_at: string | null;
  processing_started_at: string | null;
  /** Current processing run: rate = (cursor - session_start_cursor) / elapsed. */
  session_started_at: string | null;
  session_start_cursor: number;
  completed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};
/** Company-wide monitor row: one import of any mailbox. */
export type MailArchiveOverviewTask = MailArchiveTask & {
  mailbox_id: string;
  mailbox_name: string;
  mailbox_email: string;
};
export type MailArchiveImportError = {
  item_index: number;
  folder: string;
  subject: string;
  reason: string;
  created_at: string;
};
