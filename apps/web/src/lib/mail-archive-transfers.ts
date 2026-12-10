import { useSyncExternalStore } from 'react';
import type { ArchiveFolderOrder, MailArchiveTask } from '@apmail/shared';
import { toast } from 'sonner';
import { api } from './api';
import { uploadArchiveBlocks } from './mail-archive-upload';
import { queryClient } from './query-client';

export type ArchiveTransferScope = { tenantId: string; userId: string; mailboxId: string };
export type ArchiveTransfer = {
  folderOrder: ArchiveFolderOrder;
  targetFolder: string | null;
  scope: ArchiveTransferScope;
  runId: number;
  file: File | null;
  filename: string;
  fingerprint: string;
  task: MailArchiveTask | null;
  progress: number;
  /** Bytes confirmed by the server plus the block in flight. */
  bytes: number;
  size: number;
  /** Recent upload rate (bytes/s); 0 until measurable. */
  speed: number;
  status: 'sending' | 'received' | 'failed' | 'interrupted';
  error: string;
};
/** Upload rate over a sliding window, robust to the per-block pauses. */
export function uploadRate(samples: { at: number; bytes: number }[], now = Date.now()) {
  const recent = samples.filter((sample) => now - sample.at <= 30000);
  if (recent.length < 2) return 0;
  const first = recent[0]!,
    last = recent.at(-1)!;
  const seconds = (last.at - first.at) / 1000;
  return seconds >= 2 ? Math.max(0, (last.bytes - first.bytes) / seconds) : 0;
}
const key = (scope: ArchiveTransferScope) =>
  JSON.stringify([scope.tenantId, scope.userId, scope.mailboxId]);
const transfers = new Map<string, ArchiveTransfer>();
const controllers = new Map<string, AbortController>();
const runs = new Map<string, Promise<MailArchiveTask>>();
const listeners = new Set<() => void>();
let snapshot: readonly ArchiveTransfer[] = [];
let nextRun = 0;
// Closing the tab stops the upload (the file lives in this browser); warn before leaving.
// Everything already received stays on the server and continues from the same file.
if (typeof window !== 'undefined')
  window.addEventListener('beforeunload', (event) => {
    if (![...transfers.values()].some((transfer) => transfer.status === 'sending')) return;
    event.preventDefault();
    event.returnValue = '';
  });
const publish = () => {
  snapshot = [...transfers.values()];
  for (const listener of listeners) listener();
};
export function subscribeArchiveTransfers(listener: () => void) {
  listeners.add(listener);
  // Closing a panel unsubscribes its UI; it does not cancel the file transfer.
  return () => {
    listeners.delete(listener);
  };
}
export const getArchiveTransfers = () => snapshot;
export function useArchiveTransfers() {
  return useSyncExternalStore(subscribeArchiveTransfers, getArchiveTransfers, getArchiveTransfers);
}
export function clearArchiveTransfer(scope: ArchiveTransferScope) {
  if (transfers.get(key(scope))?.status === 'sending') return;
  transfers.delete(key(scope));
  publish();
}
export function interruptArchiveTransfer(scope: ArchiveTransferScope) {
  controllers.get(key(scope))?.abort();
}
export function stopArchiveTransfersForUser(userId: string) {
  for (const [id, transfer] of transfers) {
    if (transfer.scope.userId !== userId) continue;
    controllers.get(id)?.abort();
    transfers.delete(id);
  }
  publish();
}
const refresh = (scope: ArchiveTransferScope) => {
  void queryClient.invalidateQueries({
    queryKey: ['mail-archives', scope.tenantId, scope.userId, scope.mailboxId],
  });
  void queryClient.invalidateQueries({ queryKey: ['storage-quota'] });
};

/** The File and transfer lifetime belong to the authenticated app, not a modal. */
export function startArchiveTransfer(
  scope: ArchiveTransferScope,
  file: File,
  fingerprint: string,
  initial: MailArchiveTask | null,
  folderOrder: ArchiveFolderOrder = initial?.folder_order ?? 'original',
  targetFolder: string | null = initial?.target_folder ?? null,
) {
  const id = key(scope);
  const active = runs.get(id);
  if (active && transfers.get(id)?.status === 'sending') return active;
  const controller = new AbortController();
  controllers.set(id, controller);
  const runId = ++nextRun;
  transfers.set(id, {
    scope,
    runId,
    file,
    filename: file.name,
    fingerprint,
    folderOrder,
    targetFolder,
    task: initial,
    progress: Math.floor((Number(initial?.uploaded_bytes ?? 0) * 100) / file.size),
    bytes: Number(initial?.uploaded_bytes ?? 0),
    size: file.size,
    speed: 0,
    status: 'sending',
    error: '',
  });
  publish();
  const update = (change: Partial<ArchiveTransfer>) => {
    const current = transfers.get(id);
    if (current?.runId !== runId) return;
    transfers.set(id, { ...current, ...change });
    publish();
  };
  const run = (async () => {
    try {
      const base = '/mailboxes/' + scope.mailboxId + '/archive-imports';
      let task = initial
        ? await api<MailArchiveTask>(base + '/' + initial.id + '/upload', {
            signal: controller.signal,
          })
        : null;
      if (!task) {
        const existing = await api<MailArchiveTask[]>(base, { signal: controller.signal });
        task =
          existing.find(
            (t) =>
              t.state === 'uploading' &&
              t.filename === file.name &&
              Number(t.size_bytes) === file.size &&
              t.upload_fingerprint === fingerprint &&
              t.folder_order === folderOrder &&
              (t.target_folder ?? null) === targetFolder,
          ) ?? null;
      }
      if (!task || task.state === 'uploading') {
        await api(base + '/preflight', {
          method: 'POST',
          signal: controller.signal,
          body: { filename: file.name, size_bytes: file.size - Number(task?.uploaded_bytes ?? 0) },
        });
      }
      if (!task) {
        task = await api<MailArchiveTask>(base, {
          method: 'POST',
          signal: controller.signal,
          body: {
            filename: file.name,
            size_bytes: file.size,
            upload_fingerprint: fingerprint,
            folder_order: folderOrder,
            target_folder: targetFolder,
          },
        });
      }
      update({ task });
      refresh(scope);
      const samples: { at: number; bytes: number }[] = [];
      let published = 0;
      const received = await uploadArchiveBlocks(
        scope.mailboxId,
        task,
        file,
        controller.signal,
        (progress) => {
          if (progress !== transfers.get(id)?.progress) update({ progress });
        },
        (bytes) => {
          const now = Date.now();
          samples.push({ at: now, bytes });
          while (samples.length > 2 && now - samples[0]!.at > 30000) samples.shift();
          // Re-render at most once per second.
          if (now - published < 1000) return;
          published = now;
          update({ bytes, speed: uploadRate(samples, now) });
        },
      );
      update({
        status: 'received',
        progress: 100,
        bytes: file.size,
        speed: 0,
        file: null,
        task: received,
      });
      toast.success(
        'Arquivo recebido. A importação continua no servidor; você pode fechar o painel.',
      );
      return received;
    } catch (error) {
      const message = controller.signal.aborted
        ? 'Envio interrompido. Os blocos confirmados foram preservados; continue o envio com o mesmo arquivo.'
        : error instanceof Error
          ? error.message
          : 'Não foi possível enviar o arquivo. O progresso confirmado foi preservado.';
      update({ status: controller.signal.aborted ? 'interrupted' : 'failed', error: message });
      if (transfers.get(id)?.runId === runId) toast.error(message);
      throw error;
    } finally {
      if (controllers.get(id) === controller) {
        controllers.delete(id);
        runs.delete(id);
      }
      refresh(scope);
    }
  })();
  runs.set(id, run);
  return run;
}
