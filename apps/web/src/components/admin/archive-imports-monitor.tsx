import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Upload } from 'lucide-react';
import { toast } from 'sonner';
import type { MailArchiveOverviewTask } from '@apmail/shared';
import { api } from '@/lib/api';
import { useTenantId, useUserId } from '@/lib/auth';
import { formatStorageBytes } from '@/lib/storage-metering';
import { archiveProcessing, formatDuration, formatRate } from '@/lib/mail-archive-progress';
import { useArchiveTransfers } from '@/lib/mail-archive-transfers';
import { PageHeader } from '@/components/layout/page-header';
import { ErrorState } from '@/components/data/data-state';
import { ArchiveTaskStatus } from '@/components/settings/mail-archive-progress';

const number = (value: number) => value.toLocaleString('pt-BR');

/** Every backup import of the company in one place, independent of the screen (or the
 * browser) that started it. Numbers come from the server checkpoint. */
export function ArchiveImportsMonitor() {
  const tenant = useTenantId(),
    user = useUserId(),
    client = useQueryClient();
  const [acting, setActing] = useState<string | null>(null);
  const tasks = useQuery({
    queryKey: ['archive-imports-overview', tenant, user],
    queryFn: ({ signal }) => api<MailArchiveOverviewTask[]>('/archive-imports', { signal }),
    refetchInterval: 5000,
  });
  const uploads = useArchiveTransfers().filter(
    (t) => t.scope.tenantId === tenant && t.scope.userId === user && t.status === 'sending',
  );
  const rows = tasks.data ?? [];
  const active = rows.filter((t) => ['queued', 'running'].includes(t.state));
  const attention = rows.filter((t) => ['failed', 'paused'].includes(t.state));
  const totals = rows
    .filter((t) => t.analyzed_at && !['cancelled'].includes(t.state))
    .reduce((sum, t) => ({ done: sum.done + t.cursor, total: sum.total + t.analyzed_messages }), {
      done: 0,
      total: 0,
    });
  const perMinute = active.reduce((sum, t) => sum + (archiveProcessing(t).perMinute ?? 0), 0);
  const resume = async (task: MailArchiveOverviewTask) => {
    if (acting) return;
    setActing(task.id);
    try {
      await api(`/mailboxes/${task.mailbox_id}/archive-imports/${task.id}/resume`, {
        method: 'POST',
      });
      toast.success('Importação na fila. Continua do último registro confirmado.');
      await client.invalidateQueries({ queryKey: ['archive-imports-overview'] });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Não foi possível retomar.');
    } finally {
      setActing(null);
    }
  };
  return (
    <section className="space-y-6" aria-label="Importações de backup">
      <PageHeader
        title="Importações de backup"
        description="Envios e importações de PST, OST, MBOX e ZIP de todas as caixas que você administra. O processamento continua no servidor com o navegador fechado."
      />
      <div className="grid gap-3 sm:grid-cols-4">
        {[
          ['Em andamento', number(active.length)],
          ['Precisam de atenção', number(attention.length)],
          [
            'Mensagens processadas',
            totals.total ? `${number(totals.done)} de ${number(totals.total)}` : '—',
          ],
          ['Velocidade total', perMinute ? `${number(Math.round(perMinute))}/min` : '—'],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border bg-card p-3">
            <p className="text-xs text-muted-foreground">{label}</p>
            <p className="text-lg font-semibold tabular-nums">{value}</p>
          </div>
        ))}
      </div>
      {uploads.length > 0 && (
        <div className="space-y-3 rounded-lg border bg-card p-4">
          <h2 className="font-semibold">Enviando deste navegador</h2>
          <p className="text-xs text-muted-foreground">
            Mantenha esta aba aberta até o envio terminar. Depois, tudo segue no servidor.
          </p>
          {uploads.map((t) => (
            <div key={t.scope.mailboxId} className="space-y-1">
              <p className="flex items-center gap-2 break-all text-sm font-medium">
                <Upload className="size-4 shrink-0 text-primary" aria-hidden /> {t.filename}
              </p>
              <progress
                className="storage-quota-bar h-2 w-full"
                max={100}
                value={t.progress}
                aria-label={'Envio de ' + t.filename}
              />
              <p className="text-xs text-muted-foreground" role="status">
                {t.progress}% · {formatStorageBytes(String(t.bytes))} de{' '}
                {formatStorageBytes(String(t.size))}
                {t.speed > 0 &&
                  ` · ${formatRate(t.speed)} · termina em cerca de ${formatDuration((t.size - t.bytes) / t.speed)}`}
              </p>
            </div>
          ))}
        </div>
      )}
      {tasks.error ? (
        <ErrorState onRetry={() => void tasks.refetch()} />
      ) : tasks.isLoading ? (
        <p role="status" className="text-sm text-muted-foreground">
          Carregando importações…
        </p>
      ) : !rows.length ? (
        <p className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">
          Nenhuma importação em andamento ou concluída nos últimos 7 dias. Para importar, abra a
          caixa em Caixas de e-mail → Importação e backup.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-left text-sm">
            <thead className="border-b text-xs text-muted-foreground">
              <tr>
                <th className="p-3 font-medium">Caixa</th>
                <th className="p-3 font-medium">Arquivo</th>
                <th className="p-3 font-medium">Situação</th>
                <th className="p-3 font-medium">Início</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((task) => (
                <tr key={task.id} className="border-b align-top last:border-0">
                  <td className="p-3">
                    <Link
                      to="/admin/mailboxes/$mailboxId"
                      params={{ mailboxId: task.mailbox_id }}
                      search={{ tab: 'archives' }}
                      className="font-medium text-primary"
                    >
                      {task.mailbox_name}
                    </Link>
                    <span className="block break-all text-xs text-muted-foreground">
                      {task.mailbox_email}
                    </span>
                  </td>
                  <td className="p-3">
                    <span className="block break-all">{task.filename}</span>
                    <span className="block text-xs text-muted-foreground">
                      {formatStorageBytes(task.size_bytes)}
                      {task.target_folder ? ` · pasta ${task.target_folder}` : ''}
                    </span>
                  </td>
                  <td className="p-3">
                    <ArchiveTaskStatus
                      task={task}
                      mailboxId={task.mailbox_id}
                      acting={acting === task.id}
                      onResume={() => void resume(task)}
                    />
                  </td>
                  <td className="whitespace-nowrap p-3 text-xs text-muted-foreground">
                    {new Date(task.created_at).toLocaleString('pt-BR')}
                    {task.completed_at && (
                      <span className="block">
                        Concluída {new Date(task.completed_at).toLocaleString('pt-BR')}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
