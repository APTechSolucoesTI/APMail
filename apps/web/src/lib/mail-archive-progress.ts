import type { MailArchiveTask } from '@apmail/shared';

export type ArchiveProcessing = {
  /** Total positions found by the analysis (0 while analysing). */
  total: number;
  done: number;
  percent: number;
  /** Messages per minute in the current run; null until measurable. */
  perMinute: number | null;
  /** Seconds to finish at the current rate; null when unknown. */
  etaSeconds: number | null;
};

/** Progress, rate and ETA of the processing phase, from the persisted server state only:
 * the same numbers on any screen, browser or device. */
export function archiveProcessing(task: MailArchiveTask, now = Date.now()): ArchiveProcessing {
  const total = task.analyzed_at ? task.analyzed_messages : 0;
  const done = task.cursor;
  const percent = total ? Math.min(100, Math.floor((done * 100) / total)) : 0;
  let perMinute: number | null = null;
  if (task.state === 'running' && task.session_started_at) {
    const minutes = (now - new Date(task.session_started_at).getTime()) / 60000;
    const processed = done - (task.session_start_cursor ?? 0);
    if (minutes >= 0.25 && processed > 0) perMinute = processed / minutes;
  }
  const etaSeconds =
    perMinute && total > done ? Math.round(((total - done) / perMinute) * 60) : null;
  return { total, done, percent, perMinute, etaSeconds };
}

export function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return 'menos de 1 min';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60),
    rest = minutes % 60;
  if (hours < 48) return rest ? `${hours} h ${rest} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return `${days} d ${hours % 24} h`;
}

export function formatRate(bytesPerSecond: number) {
  if (!bytesPerSecond) return '—';
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let value = bytesPerSecond,
    unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString('pt-BR', { maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[unit]}`;
}

const reasons: Record<string, string> = {
  message_too_large: 'Mensagem acima de 50 MiB',
  attachment_too_large: 'Anexos acima de 50 MiB',
  unreadable: 'Item ilegível no arquivo',
  invalid_message: 'Mensagem sem formato de e-mail válido',
};
/** Human text for a failure reason recorded by the worker. */
export function archiveFailureReason(reason: string): string {
  if (reason.startsWith('folder:'))
    return 'Pasta ilegível: ' + archiveFailureReason(reason.slice(7)).toLowerCase();
  if (reasons[reason]) return reasons[reason]!;
  if (reason.startsWith('conversion_failed'))
    return 'Não foi possível converter a mensagem do Outlook';
  return reason;
}
