import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Loader2, Play } from 'lucide-react';
import type { MailArchiveImportError, MailArchiveTask } from '@apmail/shared';
import { api } from '@/lib/api';
import {
  archiveFailureReason,
  archiveProcessing,
  formatDuration,
} from '@/lib/mail-archive-progress';
import { formatStorageBytes } from '@/lib/storage-metering';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { StatusBadge, type StatusVariant } from '@/components/common/status-badge';

export const archiveStates: Record<MailArchiveTask['state'], string> = {
  uploading: 'Envio incompleto',
  queued: 'Na fila',
  running: 'Importando',
  paused: 'Pausada pela cota',
  completed: 'Concluída',
  failed: 'Falha',
  cancelled: 'Cancelada',
};
export const archiveStateVariants: Record<MailArchiveTask['state'], StatusVariant> = {
  uploading: 'neutral',
  queued: 'neutral',
  running: 'info',
  paused: 'warning',
  completed: 'success',
  failed: 'danger',
  cancelled: 'neutral',
};
const number = (value: number) => value.toLocaleString('pt-BR');

export function archiveStateLabel(task: MailArchiveTask) {
  if (task.state === 'running' && !task.analyzed_at) return 'Analisando arquivo';
  if (task.state === 'queued' && task.next_retry_at) return 'Nova tentativa agendada';
  if (task.state === 'completed' && task.failed) return 'Concluída com falhas';
  return archiveStates[task.state] ?? task.state;
}

/** Situation, counters, rate and ETA of one import, from the persisted server state. */
export function ArchiveTaskStatus({
  task,
  mailboxId,
  acting,
  onResume,
}: {
  task: MailArchiveTask;
  mailboxId: string;
  acting?: boolean;
  onResume?: () => void;
}) {
  const processing = archiveProcessing(task);
  const received = Number(task.uploaded_bytes) === Number(task.size_bytes);
  return (
    <span className="block min-w-48 space-y-1">
      <StatusBadge
        label={archiveStateLabel(task)}
        variant={
          task.state === 'completed' && task.failed
            ? 'warning'
            : task.state === 'queued' && task.next_retry_at
              ? 'warning'
              : archiveStateVariants[task.state]
        }
      />
      {task.state === 'uploading' && (
        <span className="block text-xs text-muted-foreground">
          {formatStorageBytes(task.uploaded_bytes)} de {formatStorageBytes(task.size_bytes)}{' '}
          recebidos. Para continuar, selecione o mesmo arquivo na caixa.
        </span>
      )}
      {task.state === 'running' && !task.analyzed_at && (
        <span className="block text-xs text-muted-foreground" role="status">
          {number(task.analyzed_messages ?? 0)} mensagens encontradas até agora
        </span>
      )}
      {processing.total > 0 && (
        <span className="block space-y-1">
          <progress
            className="storage-quota-bar h-2 w-full"
            max={processing.total}
            value={processing.done}
            aria-label={'Processamento de ' + task.filename}
          />
          <span className="block text-xs text-muted-foreground">
            {number(processing.done)} de {number(processing.total)} mensagens · {processing.percent}
            %
          </span>
          {task.state === 'running' && (
            <span className="block text-xs text-muted-foreground" role="status">
              {processing.perMinute
                ? `${number(Math.round(processing.perMinute))} mensagens/min`
                : 'Medindo velocidade…'}
              {processing.etaSeconds !== null &&
                ` · termina em cerca de ${formatDuration(processing.etaSeconds)}`}
            </span>
          )}
        </span>
      )}
      {(task.imported > 0 || task.skipped > 0 || task.failed > 0) && (
        <span className="block text-xs text-muted-foreground">
          {number(task.imported)} importadas · {number(task.skipped)} já existiam
          {task.failed > 0 && (
            <>
              {' · '}
              <span className="text-destructive">{number(task.failed)} com falha</span>
            </>
          )}
        </span>
      )}
      {task.state === 'queued' && task.next_retry_at && (
        <span className="block text-xs text-warning-fg">
          Tentativa automática às {new Date(task.next_retry_at).toLocaleTimeString('pt-BR')}.
        </span>
      )}
      {task.last_error && (
        <span
          className={
            'block max-w-96 whitespace-normal text-xs ' +
            (task.state === 'failed' ? 'text-destructive' : 'text-warning-fg')
          }
        >
          {task.last_error}
        </span>
      )}
      {task.failed > 0 && <ArchiveFailures mailboxId={mailboxId} task={task} />}
      {onResume &&
        (['paused', 'failed'].includes(task.state) ||
          (task.state === 'queued' && task.next_retry_at)) &&
        received && (
          <span className="block space-y-2 pt-1">
            <span className="block text-xs text-muted-foreground">
              {number(task.cursor)} mensagens processadas foram preservadas. Não é necessário enviar
              o arquivo novamente.
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={acting}
              aria-label={'Retomar ' + task.filename}
              onClick={onResume}
            >
              {acting ? (
                <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <Play aria-hidden />
              )}
              {acting ? 'Retomando…' : task.state === 'queued' ? 'Tentar agora' : 'Retomar'}
            </Button>
          </span>
        )}
    </span>
  );
}

function ArchiveFailures({ mailboxId, task }: { mailboxId: string; task: MailArchiveTask }) {
  const [open, setOpen] = useState(false);
  const failures = useQuery({
    queryKey: ['mail-archive-errors', mailboxId, task.id, task.failed],
    queryFn: ({ signal }) =>
      api<MailArchiveImportError[]>(`/mailboxes/${mailboxId}/archive-imports/${task.id}/errors`, {
        signal,
      }),
    enabled: open,
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="link" size="sm" className="h-auto p-0 text-xs">
          <AlertTriangle aria-hidden /> Ver mensagens com falha
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Mensagens não importadas</DialogTitle>
          <DialogDescription>
            {task.filename}: {number(task.failed)} mensagens não puderam ser lidas ou gravadas. As
            demais continuaram normalmente. Posição é a ordem da mensagem dentro do arquivo.
          </DialogDescription>
        </DialogHeader>
        {failures.isLoading ? (
          <p role="status" className="text-sm text-muted-foreground">
            Carregando…
          </p>
        ) : failures.error ? (
          <p role="alert" className="text-sm text-destructive">
            Não foi possível carregar a lista.
          </p>
        ) : (
          <table className="w-full text-left text-xs">
            <thead className="text-muted-foreground">
              <tr>
                <th className="py-1 pr-2 font-medium">Posição</th>
                <th className="py-1 pr-2 font-medium">Pasta</th>
                <th className="py-1 pr-2 font-medium">Assunto</th>
                <th className="py-1 font-medium">Motivo</th>
              </tr>
            </thead>
            <tbody>
              {(failures.data ?? []).map((row) => (
                <tr key={row.item_index} className="border-t align-top">
                  <td className="py-1 pr-2 tabular-nums">
                    {row.item_index > 0 ? number(row.item_index) : '—'}
                  </td>
                  <td className="break-all py-1 pr-2">{row.folder || '—'}</td>
                  <td className="break-words py-1 pr-2">{row.subject || '(sem assunto)'}</td>
                  <td className="py-1">{archiveFailureReason(row.reason)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </DialogContent>
    </Dialog>
  );
}
