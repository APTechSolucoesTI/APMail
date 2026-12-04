import { MailListPager } from '@/components/mail/mail-list-pager';
import { MailLocation, folderPath } from '@/components/mail/mail-location';
import { MailContextMenu } from '@/components/mail/mail-context-menu';
import { ThreadListItem } from '@/components/mail/thread-list-item';
import { FolderPasteMenu } from '@/components/mail/folder-paste-menu';
import { EmptyTrashButton } from '@/components/mail/empty-trash-button';
import { MailboxDrafts } from '@/components/mail/mailbox-drafts';
import {
  MAIL_MOVED_EVENT,
  neighborAfterMove,
  selectionAfterMove,
  type MessageDrag,
} from '@/lib/mail-drag';
import { useState, useRef, useEffect, useMemo } from 'react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, MailOpen, Mail, FolderOpen, CheckCircle2, RotateCcw } from 'lucide-react';
import { can, QUEUE_LABELS } from '@apmail/shared';
import { MAIL_BULK_LIMIT, useMailPages } from '@/hooks/use-mail-pages';
import { MailPageContinuation } from '@/components/mail/mail-page-continuation';
import { toast } from 'sonner';
import type { PersonalLabel } from '@/lib/organization';
import { api } from '@/lib/api';
import {
  useTenantId,
  meQuery,
  useMailQueues,
  useOverdueQueueLabel,
  canMailbox,
  useAccess,
  type Mailbox,
} from '@/lib/auth';
import { mailboxInitialAssignee, mailSearchSchema } from '@/lib/search-params/mail';
import {
  folderLabel,
  threadDetailKey,
  flattenFolders,
  type Folder,
  type Thread,
  type ThreadDetail,
} from '@/lib/mail';
import { useKeyboardShortcuts } from '@/hooks/use-keyboard-shortcuts';
import { useSocketRoom } from '@/hooks/use-socket-room';
import { useMediaQuery } from '@/hooks/use-media-query';
import { MailboxStatusBadge } from '@/components/common/status-badge';
import { MailboxConnectionNotice } from '@/components/mail/mailbox-connection-notice';
import { mailboxRecovering } from '@/lib/mailbox-health';
import { LoadingState, ErrorState, EmptyState } from '@/components/data/data-state';
import { Button } from '@/components/ui/button';
import { MailActionButton, MailActionIconsOnly } from '@/components/mail/mail-action-button';
import { Checkbox } from '@/components/ui/checkbox';
import { SearchInput } from '@/components/data/search-input';
import { ThreadLabels } from '@/components/mail/thread-labels';
import { AssigneeFilter } from '@/components/mail/assignee-filter';
import { ThreadAssignee } from '@/components/mail/thread-assignee';
import { ThreadView } from '@/components/mail/thread-view';
import { MessageActions } from '@/components/mail/message-actions';
import { Composer, type ComposerHandle } from '@/components/mail/composer';
import { ConfirmDialog } from '@/components/common/confirm-dialog';
import { MailboxStorageAlerts } from '@/components/storage/storage-quotas';
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from '@/components/ui/resizable';
export const Route = createFileRoute('/_app/mail/$mailboxId')({
  validateSearch: mailSearchSchema,
  component: MailPage,
});
function MailPage() {
  const { mailboxId } = Route.useParams(),
    rawSearch = Route.useSearch(),
    queuesEnabled = useMailQueues(mailboxId),
    overdueLabel = useOverdueQueueLabel(),
    preferredPageSize = useQuery(meQuery).data?.preferences.mail_page_size ?? 50,
    search = useMemo(
      () =>
        queuesEnabled
          ? { ...rawSearch, pageSize: rawSearch.pageSize ?? preferredPageSize }
          : {
              ...rawSearch,
              pageSize: rawSearch.pageSize ?? preferredPageSize,
              view: rawSearch.view === 'queue' ? ('folder' as const) : rawSearch.view,
              queue: undefined,
              sort: rawSearch.sort === 'waiting_longest' ? ('recent' as const) : rawSearch.sort,
            },
      [queuesEnabled, rawSearch, preferredPageSize],
    ),
    navigate = Route.useNavigate(),
    tenantId = useTenantId(),
    desktop = useMediaQuery('(min-width: 1024px)');
  const me = useQuery(meQuery),
    client = useQueryClient(),
    box = useQuery({
      queryKey: ['mailbox', tenantId, mailboxId],
      queryFn: () => api<Mailbox>('/mailboxes/' + mailboxId),
      refetchInterval: (query) =>
        ['pending', 'error'].includes(query.state.data?.status ?? '') ? 15000 : 60000,
    });
  const mayMove = useAccess('mail.move');
  const mayDelete = useAccess('mail.delete');
  useEffect(() => {
    if (!queuesEnabled && (rawSearch.view === 'queue' || rawSearch.sort === 'waiting_longest'))
      void navigate({ search: { ...search, page: 1 }, replace: true });
  }, [queuesEnabled, rawSearch, search, navigate]);
  const folders = useQuery({
    queryKey: ['folders', tenantId, mailboxId],
    queryFn: () => api<Folder[]>('/mailboxes/' + mailboxId + '/folders'),
  });
  const labels = useQuery({
    queryKey: ['labels', tenantId, me.data?.user.id, mailboxId],
    queryFn: () => api<PersonalLabel[]>('/labels?mailbox_id=' + mailboxId),
    enabled: search.view === 'label',
  });
  const folder = flattenFolders(folders.data ?? []).find((f) =>
    search.folderId ? f.id === search.folderId : f.special_use === 'inbox',
  );
  const isDrafts =
    search.view === 'drafts' || (search.view === 'folder' && folder?.special_use === 'drafts');
  const query = new URLSearchParams({
    view: search.view === 'drafts' ? 'folder' : search.view,
    assigned: mailboxInitialAssignee(
      search,
      box.data,
      me.data?.tenants.find((tenant) => tenant.id === tenantId)?.global_mail_assignee_filter,
    ),
    sort: search.sort,
    page: String(search.page),
    page_size: String(search.pageSize),
    unread: String(search.unread ?? false),
  });
  if (search.folderId) query.set('folder_id', search.folderId);
  if (search.q) query.set('q', search.q);
  if (search.queue) query.set('queue', search.queue);
  if (search.labelId) query.set('label_id', search.labelId);
  const threads = useMailPages<Thread>({
    path: '/mailboxes/' + mailboxId + '/threads',
    key: ['threads', tenantId, mailboxId],
    params: query,
    page: search.page,
    size: search.pageSize,
    enabled: !isDrafts && !!box.data,
  });
  useEffect(() => {
    if (isDrafts || !threads.data || threads.isFetching || threads.isPlaceholderData) return;
    const lastPage =
      search.pageSize === 0 ? 1 : Math.max(1, Math.ceil(threads.data.total / search.pageSize));
    if (search.page > lastPage)
      void navigate({ search: (previous) => ({ ...previous, page: lastPage }) });
  }, [
    threads.data,
    threads.isFetching,
    threads.isPlaceholderData,
    search.page,
    search.pageSize,
    navigate,
    isDrafts,
  ]);
  useSocketRoom('mailbox', mailboxId);
  const context = tenantId + mailboxId + query.toString(),
    [selection, setSelection] = useState<{ context: string; ids: string[] }>({
      context: '',
      ids: [],
    }),
    selected = selection.context === context ? selection.ids : [];
  const [updating, setUpdating] = useState(false);
  const composer = useRef<ComposerHandle>(null),
    [composerSession, setComposerSession] = useState(0),
    [pendingCompose, setPendingCompose] = useState<{
      compose: string;
      composeThread?: string;
    } | null>(null);
  const change = (patch: Partial<typeof search>) =>
    void navigate({ search: { ...search, ...patch } });
  const close = () => change({ thread: undefined, message: undefined });
  const clearFilters = () =>
    change({
      q: undefined,
      unread: undefined,
      assigned: 'any',
      sort: 'recent',
      view: search.view === 'search' ? 'folder' : search.view,
      page: 1,
    });
  const openComposer = (mode: string, sourceThreadId?: string) => {
    const next = {
      compose: mode,
      composeThread: sourceThreadId,
      toEmail: undefined,
      toName: undefined,
    };
    if (search.compose) setPendingCompose(next);
    else change(next);
  };
  const items = useMemo(
    () => (isDrafts ? [] : (threads.data?.items ?? [])),
    [isDrafts, threads.data?.items],
  );
  const openThread = search.thread,
    openMessage = search.message;
  useEffect(() => {
    const moved = (event: Event) => {
      const payload = (event as CustomEvent<MessageDrag>).detail;
      if (payload.mailboxId !== mailboxId) return;
      setSelection((previous) =>
        previous.context === context
          ? { ...previous, ids: selectionAfterMove(previous.ids, payload, items) }
          : previous,
      );
      // Outlook-like: when the open conversation leaves the list, open the one below it
      // (or above, when it was the last), keeping filters, order and scroll.
      const next = neighborAfterMove(items, payload, openThread, openMessage);
      if (next !== undefined)
        void navigate({
          search: (previous) => ({
            ...previous,
            thread: next?.id,
            message: next?.message_id ?? undefined,
          }),
          replace: true,
        });
    };
    window.addEventListener(MAIL_MOVED_EVENT, moved);
    return () => window.removeEventListener(MAIL_MOVED_EVENT, moved);
  }, [mailboxId, context, items, openThread, openMessage, navigate]);
  const selectedThreads = [
    ...new Set(
      items.filter((item) => selected.includes(item.message_id ?? item.id)).map((item) => item.id),
    ),
  ];
  const individualMessages =
    isDrafts || (search.view === 'folder' && folder?.special_use === 'sent');
  const quickTrash = async (thread: Thread) => {
    const scope = {
      kind: 'messages' as const,
      mailboxId,
      threadIds: individualMessages ? [] : [thread.id],
      messageIds: individualMessages && thread.message_id ? [thread.message_id] : [],
    };
    try {
      await api('/mailboxes/' + mailboxId + '/messages/actions', {
        method: 'POST',
        body: {
          type: 'delete',
          ...(scope.messageIds.length
            ? { message_ids: scope.messageIds }
            : { thread_ids: scope.threadIds }),
        },
      });
      window.dispatchEvent(new CustomEvent(MAIL_MOVED_EVENT, { detail: scope }));
      await Promise.all(
        ['threads', 'thread', 'folders', 'queue-counts'].map((key) =>
          client.invalidateQueries({ queryKey: [key] }),
        ),
      );
      toast.success('E-mail movido para a Lixeira.');
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Não foi possível mover o e-mail para a Lixeira.',
      );
    }
  };
  const mark = async (action: 'read' | 'unread' | 'done' | 'reopen') => {
    setUpdating(true);
    try {
      await api('/mailboxes/' + mailboxId + '/threads/bulk', {
        method: 'POST',
        body: { thread_ids: selectedThreads, action },
      });
      setSelection({ context, ids: [] });
      await threads.refetch();
      toast.success(
        action === 'done'
          ? 'Conversas concluídas.'
          : action === 'reopen'
            ? 'Conversas reabertas.'
            : 'Estado de leitura atualizado.',
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Não foi possível atualizar.');
    } finally {
      setUpdating(false);
    }
  };
  const move = (direction: number) => {
    if (!items.length) return;
    const current = items.findIndex(
        (t) => t.id === search.thread && (!t.message_id || t.message_id === search.message),
      ),
      next =
        current < 0
          ? direction > 0
            ? 0
            : items.length - 1
          : Math.min(items.length - 1, Math.max(0, current + direction));
    change({ thread: items[next]!.id, message: items[next]!.message_id ?? undefined });
  };
  const compose = (kind: string) => {
    const message = client
      .getQueryData<ThreadDetail>(
        threadDetailKey(
          tenantId,
          search.thread,
          search.message,
          individualMessages && !isDrafts ? folder?.id : undefined,
        ),
      )
      ?.messages.at(-1);
    if (message && box.data && canMailbox(box.data, 'send')) openComposer(kind + ':' + message.id);
  };
  useKeyboardShortcuts(
    {
      c: () => {
        if (box.data?.status === 'active' && canMailbox(box.data, 'send')) openComposer('new');
      },
      '/': () =>
        document
          .querySelector<HTMLInputElement>('[aria-label="Lista de conversas"] input[type="search"]')
          ?.focus(),
      j: () => move(1),
      k: () => move(-1),
      r: () => compose('reply'),
      a: () => compose('reply_all'),
      f: () => compose('forward'),
      Escape: close,
      e: () => {
        if (queuesEnabled && search.thread && !updating && can(box.data?.role ?? null, 'queue')) {
          setUpdating(true);
          void api('/threads/' + search.thread + '/done', { method: 'POST' })
            .then(() => toast.success('Conversa concluída.'))
            .catch((error: Error) => toast.error(error.message))
            .finally(() => setUpdating(false));
        }
      },
    },
    !search.compose,
  );
  if (box.isLoading) return <LoadingState />;
  if (!box.data) return <ErrorState onRetry={() => void box.refetch()} />;
  const admin = ['owner', 'admin'].includes(
    me.data?.tenants.find((t) => t.id === tenantId)?.role ?? '',
  );
  const activeFilters = [
    !!search.q,
    !!search.unread,
    !!search.assigned && search.assigned !== 'any',
    search.sort !== 'recent',
  ].filter(Boolean).length;
  const list = isDrafts ? (
    <MailboxDrafts
      key={mailboxId}
      mailboxId={mailboxId}
      search={search}
      onChange={change}
      onOpenDraft={(id) => openComposer('draft:' + id)}
      onOpenMessage={(thread, message) => change({ thread, message })}
    />
  ) : (
    <section
      aria-label="Lista de conversas"
      className="flex h-full min-w-0 flex-col overflow-y-auto bg-card lg:overflow-hidden"
    >
      <div aria-label="Filtros da caixa" className="shrink-0 space-y-1.5 border-b px-2 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <SearchInput
            className="min-w-0"
            value={search.q ?? ''}
            placeholder="Buscar texto ou data…"
            debounce={300}
            onChange={(q) =>
              change({
                q: q || undefined,
                // Search stays inside the current folder, queue or label; it never
                // jumps to a mailbox-wide result list (the header search is global).
                view: search.view === 'search' ? 'folder' : search.view,
                page: 1,
              })
            }
          />
          <Button
            size="icon-sm"
            variant="ghost"
            className="sm:size-7"
            aria-label="Atualizar conversas"
            disabled={threads.isFetching}
            onClick={() => void threads.refetch()}
          >
            <RefreshCw
              className={threads.isFetching ? 'animate-spin motion-reduce:animate-none' : ''}
            />
          </Button>
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-1.5">
          <AssigneeFilter
            compact
            mailboxes={[box.data]}
            value={query.get('assigned') ?? 'any'}
            onChange={(assigned) => change({ assigned, page: 1 })}
          />
          <label className="block min-w-0 text-xs" htmlFor="mail-sort">
            <span className="sr-only">Ordenar</span>
            <select
              id="mail-sort"
              title="Ordenar"
              className="h-11 w-full min-w-0 rounded-md border border-input bg-card px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-7"
              value={search.sort}
              onChange={(e) => change({ sort: e.target.value as typeof search.sort, page: 1 })}
            >
              <option value="recent">Mais recentes</option>
              <option value="oldest">Mais antigas</option>
              {queuesEnabled && <option value="waiting_longest">Maior espera</option>}
            </select>
          </label>
        </div>
        <div className="flex min-w-0 items-center gap-x-3">
          <label className="flex min-h-11 items-center gap-1.5 text-xs sm:min-h-6">
            <Checkbox
              checked={
                selected.length === Math.min(items.length, MAIL_BULK_LIMIT) && items.length > 0
                  ? true
                  : selected.length > 0
                    ? 'indeterminate'
                    : false
              }
              disabled={!items.length}
              aria-label="Selecionar conversas da página"
              onCheckedChange={(v) =>
                setSelection({
                  context,
                  ids:
                    v === true
                      ? items.slice(0, MAIL_BULK_LIMIT).map((t) => t.message_id ?? t.id)
                      : [],
                })
              }
            />
            {items.length > MAIL_BULK_LIMIT ? 'Primeiras 100' : 'Todas'}
          </label>
          <label className="flex min-h-11 items-center gap-1.5 text-xs sm:min-h-6">
            <Checkbox
              checked={!!search.unread}
              onCheckedChange={(v) => change({ unread: v === true, page: 1 })}
            />
            Não lidas
          </label>
          {activeFilters > 0 && (
            <Button size="xs" variant="ghost" onClick={clearFilters}>
              Limpar ({activeFilters})
            </Button>
          )}
          <div className="ml-auto">
            <MailListPager
              page={search.page}
              pageSize={search.pageSize}
              total={threads.data?.total ?? 0}
              onPageChange={(page) => change({ page })}
            />
          </div>
        </div>
      </div>
      {!!selected.length && (
        <div className="flex shrink-0 flex-wrap items-center gap-0.5 border-b bg-muted px-2 py-0.5">
          <MailActionIconsOnly>
            <p className="mr-1 text-xs font-semibold tabular-nums">
              {selected.length} {selected.length === 1 ? 'selecionada' : 'selecionadas'}
            </p>
            <ThreadLabels
              mailboxId={mailboxId}
              threadIds={selectedThreads}
              onDone={() => setSelection({ context, ids: [] })}
            />
            {queuesEnabled && can(box.data.role, 'queue') && (
              <>
                <MailActionButton
                  label="Concluir"
                  disabled={updating}
                  onClick={() => void mark('done')}
                >
                  <CheckCircle2 />
                </MailActionButton>
                <MailActionButton
                  label="Reabrir"
                  disabled={updating}
                  onClick={() => void mark('reopen')}
                >
                  <RotateCcw />
                </MailActionButton>
                <ThreadAssignee
                  mailboxId={mailboxId}
                  threadIds={selectedThreads}
                  role={box.data.role}
                  onComplete={() => setSelection({ context, ids: [] })}
                />
              </>
            )}
            <MailActionButton
              label="Marcar lida"
              disabled={updating}
              onClick={() => void mark('read')}
            >
              <MailOpen />
            </MailActionButton>
            <MailActionButton
              label="Não lida"
              disabled={updating}
              onClick={() => void mark('unread')}
            >
              <Mail />
            </MailActionButton>
            {can(box.data.role, 'organize') && (
              <MessageActions
                mailboxId={mailboxId}
                folders={folders.data ?? []}
                inTrash={search.view === 'folder' && folder?.special_use === 'trash'}
                {...(individualMessages
                  ? { messageIds: selected }
                  : { threadIds: selectedThreads })}
                onDone={() => setSelection({ context, ids: [] })}
              />
            )}
          </MailActionIconsOnly>
        </div>
      )}
      <div
        className="min-h-48 shrink-0 lg:min-h-0 lg:flex-1 lg:shrink lg:overflow-y-auto"
        aria-busy={threads.isFetching}
      >
        {threads.isLoading ? (
          <LoadingState />
        ) : threads.error && !threads.isFetchNextPageError ? (
          <ErrorState onRetry={() => void threads.refetch()} />
        ) : !items.length ? (
          <EmptyState
            title={
              search.q
                ? 'Nenhum resultado para esta busca'
                : search.unread
                  ? 'Nenhuma conversa não lida'
                  : search.view === 'queue'
                    ? 'Nenhuma conversa nesta fila'
                    : 'Esta pasta está vazia.'
            }
            description={
              search.view === 'label'
                ? 'Aplique esta etiqueta nas conversas que deseja organizar.'
                : search.view === 'queue'
                  ? 'As conversas aparecerão aqui conforme o atendimento.'
                  : search.q
                    ? 'Tente outro termo ou ajuste os filtros.'
                    : 'As mensagens desta pasta aparecerão após a sincronização.'
            }
            action={
              search.q || search.unread || search.assigned !== 'any' ? (
                <Button variant="outline" onClick={clearFilters}>
                  Limpar filtros
                </Button>
              ) : undefined
            }
          />
        ) : (
          items.map((t) => (
            <MailContextMenu
              key={t.message_id ?? t.id}
              thread={t}
              mailboxId={mailboxId}
              folderId={individualMessages ? folder?.id : undefined}
              onOpen={() => change({ thread: t.id, message: t.message_id ?? undefined })}
              onCompose={(mode) => openComposer(mode, t.id)}
            >
              <ThreadListItem
                contacts={threads.data?.contacts}
                thread={t}
                mailbox={box.data}
                onQuickTrash={
                  box.data &&
                  mayDelete &&
                  canMailbox(box.data, 'delete') &&
                  canMailbox(box.data, 'organize') &&
                  search.view === 'folder' &&
                  folder?.special_use === 'inbox'
                    ? () => quickTrash(t)
                    : undefined
                }
                drag={
                  box.data &&
                  mayMove &&
                  canMailbox(box.data, 'move') &&
                  canMailbox(box.data, 'organize')
                    ? {
                        mailboxId,
                        threadIds: individualMessages
                          ? []
                          : selected.includes(t.message_id ?? t.id)
                            ? selectedThreads
                            : [t.id],
                        messageIds: individualMessages
                          ? selected.includes(t.message_id ?? t.id)
                            ? selected
                            : [t.message_id!]
                          : [],
                      }
                    : undefined
                }
                query={search.q}
                selected={selected.includes(t.message_id ?? t.id)}
                active={
                  search.thread === t.id && (!t.message_id || search.message === t.message_id)
                }
                onSelect={(v) => {
                  if (v && selected.length >= MAIL_BULK_LIMIT) {
                    toast.info('Selecione até 100 e-mails por operação.');
                    return;
                  }
                  setSelection({
                    context,
                    ids: v
                      ? [...selected, t.message_id ?? t.id]
                      : selected.filter((id) => id !== (t.message_id ?? t.id)),
                  });
                }}
                onOpen={() => change({ thread: t.id, message: t.message_id ?? undefined })}
              />
            </MailContextMenu>
          ))
        )}
        <MailPageContinuation {...threads} />
      </div>
    </section>
  );
  const reading =
    search.thread && search.view === 'folder' && !folder ? (
      folders.isPending ? (
        <LoadingState />
      ) : (
        <ErrorState onRetry={() => void folders.refetch()} />
      )
    ) : search.thread ? (
      <ThreadView
        key={search.message ?? search.thread}
        threadId={search.thread}
        messageId={individualMessages ? search.message : undefined}
        folderId={individualMessages && !isDrafts ? folder?.id : undefined}
        mailboxId={mailboxId}
        folders={folders.data ?? []}
        onClose={close}
        onCompose={box.data && canMailbox(box.data, 'send') ? openComposer : undefined}
      />
    ) : (
      <EmptyState
        icon={FolderOpen}
        title={isDrafts ? 'Continue seu rascunho' : 'Selecione uma conversa'}
        description={
          isDrafts
            ? 'Selecione um rascunho para continuar escrevendo ou abra um novo e-mail.'
            : 'Escolha um e-mail na lista para ver as mensagens e os anexos.'
        }
      />
    );
  return (
    <FolderPasteMenu
      mailbox={box.data}
      folder={search.view === 'folder' && !isDrafts ? folder : undefined}
      className="flex min-h-0 flex-1 flex-col gap-2"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          {search.fromSummary && (
            <Link to="/mail-summary" className="mb-1 block text-xs text-primary hover:underline">
              ← Voltar ao Resumo
            </Link>
          )}
          <h1
            className="flex min-w-0 items-baseline gap-1.5 text-base font-bold leading-tight"
            title={
              (isDrafts
                ? 'Rascunhos'
                : search.view === 'search'
                  ? 'Resultados da busca'
                  : search.view === 'label'
                    ? 'Etiqueta: ' + (labels.data?.find((l) => l.id === search.labelId)?.name ?? '')
                    : search.view === 'queue'
                      ? search.queue === 'overdue'
                        ? overdueLabel
                        : QUEUE_LABELS[search.queue ?? 'to_reply']
                      : folder
                        ? folderLabel(folder)
                        : 'Caixa de entrada') +
              ' · ' +
              box.data.email_address
            }
          >
            {box.data.name}
            <MailLocation
              path={
                search.view === 'folder' && folder && search.folderId
                  ? folderPath(folders.data ?? [], folder.id)
                  : []
              }
              extra={
                isDrafts
                  ? 'Rascunhos'
                  : search.view === 'queue'
                    ? search.queue === 'overdue'
                      ? overdueLabel
                      : QUEUE_LABELS[search.queue ?? 'to_reply']
                    : search.view === 'label'
                      ? labels.data?.find((l) => l.id === search.labelId)?.name
                      : undefined
              }
              onOpen={(folderId) =>
                change({
                  view: 'folder',
                  folderId,
                  queue: undefined,
                  labelId: undefined,
                  thread: undefined,
                  message: undefined,
                  page: 1,
                })
              }
            />
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <MailboxStatusBadge status={box.data.status} recovering={mailboxRecovering(box.data)} />
          {search.view === 'folder' &&
            folder?.special_use === 'trash' &&
            mayDelete &&
            canMailbox(box.data, 'delete') &&
            canMailbox(box.data, 'organize') && (
              <EmptyTrashButton mailboxId={mailboxId} folderId={folder.id} />
            )}
          {canMailbox(box.data, 'send') && (
            <Button
              size="sm"
              disabled={box.data.status !== 'active'}
              onClick={() => openComposer('new')}
            >
              Novo e-mail
            </Button>
          )}
        </div>
      </header>
      <MailboxStorageAlerts key={mailboxId} mailboxId={mailboxId} />
      <MailboxConnectionNotice
        box={box.data}
        admin={admin}
        busy={updating}
        onReconnect={async () => {
          setUpdating(true);
          try {
            await api('/mailboxes/' + mailboxId + '/reconnect', { method: 'POST' });
            await box.refetch();
          } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Falha ao reconectar.');
          } finally {
            setUpdating(false);
          }
        }}
      />
      {box.data.status === 'pending' && (
        <p role="status" className="text-sm text-muted-foreground">
          Verificando conexão… A importação começará após a confirmação.
        </p>
      )}
      {box.data.status === 'disabled' && (
        <p role="status" className="text-sm text-muted-foreground">
          Esta caixa está desativada.
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-hidden rounded-lg border bg-card">
        {desktop ? (
          <ResizablePanelGroup orientation="horizontal">
            <ResizablePanel defaultSize="40%" minSize="30%" maxSize="55%">
              {list}
            </ResizablePanel>
            <ResizableHandle withHandle />
            <ResizablePanel>{reading}</ResizablePanel>
          </ResizablePanelGroup>
        ) : search.thread ? (
          reading
        ) : (
          list
        )}
      </div>
      {search.compose && canMailbox(box.data, 'send') && (
        <Composer
          key={mailboxId + ':' + composerSession}
          ref={composer}
          mailboxId={mailboxId}
          mode={search.compose}
          initialRecipient={
            search.toEmail ? { address: search.toEmail, name: search.toName ?? '' } : undefined
          }
          threadId={search.composeThread ?? search.thread}
          onClose={() =>
            change({
              compose: undefined,
              composeThread: undefined,
              toEmail: undefined,
              toName: undefined,
            })
          }
          onReopen={(id) => change({ compose: 'draft:' + id, composeThread: undefined })}
        />
      )}
      <ConfirmDialog
        open={!!pendingCompose}
        onOpenChange={(open) => {
          if (!open) setPendingCompose(null);
        }}
        title="Abrir outro e-mail?"
        description="O e-mail atual será salvo como rascunho antes de abrir o próximo."
        onConfirm={async () => {
          await composer.current?.saveDraft();
          setComposerSession((n) => n + 1);
          if (pendingCompose) change({ ...pendingCompose, toEmail: undefined, toName: undefined });
          setPendingCompose(null);
        }}
      />
    </FolderPasteMenu>
  );
}
