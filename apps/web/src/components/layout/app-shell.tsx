import { AdminNavigation } from '@/components/admin/admin-navigation';
import { ProfileMenu } from '@/components/admin/profile-menu';
import { DomainMailboxNavigation } from '@/components/mail/domain-mailbox-navigation';
import { hasAccess, screenPermission, type AccessPermission } from '@apmail/shared';
import { useEffect, useState, useRef } from 'react';
import { Link, Outlet, useNavigate, useLocation } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { io } from 'socket.io-client';
import { toast } from 'sonner';
import { SocketContext } from '@/hooks/use-socket-room';
import { InvitationsNavigation } from '@/components/mail/invitations-navigation';
import { SummaryNavigation } from '@/components/mail/summary-navigation';
import { ChatNavigation } from '@/components/chat/chat-navigation';
import { useChatRealtime } from '@/hooks/use-chat';
import {
  Mail,
  Menu,
  LogOut,
  LayoutDashboard,
  ContactRound,
  Settings,
  SlidersHorizontal,
  Signature,
  Tags,
  ListFilter,
  CalendarDays,
  BellRing,
  CircleHelp,
} from 'lucide-react';
import { api } from '@/lib/api';
import { meQuery, TenantContext, type Mailbox, type Me } from '@/lib/auth';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { NotificationBell } from './notification-bell';
import { KeyboardHelp } from './keyboard-help';
import { GlobalSearch } from './global-search';
import { useTheme } from './theme-provider';
import { TableUserContext } from '@/hooks/use-table-preferences';
import { BackgroundArchiveTransfers } from '@/components/settings/background-archive-transfers';
import { stopArchiveTransfersForUser } from '@/lib/mail-archive-transfers';
import { NavigationLayout } from './navigation-layout';
import { PostSendContacts } from '@/components/contacts/post-send-contacts';
import { ReminderCenter } from '@/components/calendar/reminder-center';
const settingsLinks = [
  { to: '/settings/preferences', label: 'Preferências', icon: SlidersHorizontal },
  { to: '/settings/signatures', label: 'Assinaturas', icon: Signature },
  { to: '/settings/labels', label: 'Etiquetas', icon: Tags },
  { to: '/settings/rules', label: 'Regras', icon: ListFilter },
] as const;
const utilityClassName =
  'inline-flex size-11 shrink-0 items-center justify-center rounded-md text-sidebar-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:size-9';
export function AppShell() {
  const me = useQuery({ ...meQuery, refetchInterval: 30000, refetchIntervalInBackground: true });
  const transferUser = me.data?.user.id;
  useEffect(
    () => () => {
      if (transferUser) stopArchiveTransfersForUser(transferUser);
    },
    [transferUser],
  );
  const client = useQueryClient();
  const navigate = useNavigate();
  const pathname = useLocation().pathname;
  const mailView = pathname.startsWith('/mail/') || pathname === '/invitations';
  const boxes = useQuery({
    queryKey: ['mailboxes', me.data?.current_tenant_id],
    queryFn: () => api<Mailbox[]>('/mailboxes'),
    enabled: hasAccess(
      me.data?.tenants.find((t) => t.id === me.data?.current_tenant_id),
      'mail',
    ),
  });
  const [open, setOpen] = useState(false);
  const loggingOut = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  const [sidebarVisible, setSidebarVisible] = useState(
    () => localStorage.getItem('apmail-sidebar') !== 'hidden',
  );
  const [socket] = useState(() => io({ withCredentials: true, autoConnect: false }));
  useChatRealtime(socket, me.data?.current_tenant_id, me.data?.user.id);
  const { setTheme } = useTheme();
  const theme = me.data?.preferences.theme;
  useEffect(() => {
    if (theme) setTheme(theme);
  }, [theme, setTheme]);
  useEffect(() => {
    socket.connect();
    socket.on('access:schedule-blocked', () =>
      window.location.replace('/login?reason=outside_schedule'),
    );
    socket.on('connect', () => {
      void client.invalidateQueries({ queryKey: ['mailboxes'] });
      void client.invalidateQueries({ queryKey: ['mailbox'] });
      // A reconnect may happen while a route is checking the session. Keep its
      // in-flight check alive so navigation cannot unmount an active transfer.
      void client.invalidateQueries({ queryKey: ['me'] }, { cancelRefetch: false });
      void client.invalidateQueries({ queryKey: ['notifications'] });
      for (const key of [
        'threads',
        'thread',
        'folders',
        'queue-counts',
        'outbox',
        'labels',
        'rules',
        'thread-notes',
        'thread-history',
        'thread-invitations',
        'dashboard',
        'global-search',
        'contacts',
        'contact',
        'contact-history',
        'companies',
        'company',
        'company-options',
        'chat-conversations',
        'chat-messages',
        'chat-presence',
        'calendar',
        'meet-reports',
        'google-integration',
      ])
        void client.invalidateQueries({ queryKey: [key] });
    });
    socket.on('access:changed', () => {
      void client.invalidateQueries({}, { cancelRefetch: false }).then(() => {
        if (!socket.connected && !loggingOut.current) socket.connect();
      });
    });
    socket.on('tenant:settings-changed', () => {
      for (const key of [
        'me',
        'tenant',
        'admin-overview',
        'dashboard',
        'queue-counts',
        'folders',
        'threads',
        'thread',
        'global-search',
        'outbox',
        'thread-invitations',
      ])
        void client.invalidateQueries({ queryKey: [key] });
    });
    socket.on('mailboxes:changed', () => {
      for (const key of [
        'labels',
        'threads',
        'thread',
        'folders',
        'queue-counts',
        'thread-notes',
        'thread-history',
        'outbox',
        'shared-thread-access',
        'address-suggestions',
        'contact-resolution',
        'threads',
        'thread',
        'dashboard',
        'global-search',
      ])
        void client.resetQueries({ queryKey: [key] });
      void client.invalidateQueries({ queryKey: ['mailboxes'] });
      void client.invalidateQueries({ queryKey: ['mailbox'] });
      void client.invalidateQueries({ queryKey: ['me'] }, { cancelRefetch: false });
    });
    socket.on(
      'notification:new',
      ({
        notification,
      }: {
        notification: {
          id: string;
          type: string;
          title: string;
          body: string;
          link: string | null;
        };
      }) => {
        void client.invalidateQueries({ queryKey: ['notifications'] });
        const prefs = client.getQueryData<Me>(['me'])?.preferences;
        if (
          (notification.type === 'mention' && prefs?.notify_mentions === false) ||
          (notification.type === 'assignment' && prefs?.notify_assignments === false) ||
          (notification.type === 'chat_message' && prefs?.notify_chat === false)
        )
          return;
        if (notification.type === 'reminder')
          void client.invalidateQueries({ queryKey: ['calendar'] });
        else toast.info(notification.title, { description: notification.body });
        if (
          prefs?.desktop_notifications &&
          document.visibilityState !== 'visible' &&
          'Notification' in window &&
          Notification.permission === 'granted'
        ) {
          const notice = new Notification(notification.title, {
            body: notification.body,
            tag: notification.id,
          });
          notice.onclick = () => {
            window.focus();
            if (notification.link?.startsWith('/') && !notification.link.startsWith('//'))
              void navigate({ to: notification.link });
            notice.close();
          };
        }
      },
    );
    socket.on('disconnect', () => {
      if (!loggingOut.current)
        void client.invalidateQueries({ queryKey: ['me'] }, { cancelRefetch: false });
    });
    const invalidate = (...keys: string[]) => {
      for (const key of keys) void client.invalidateQueries({ queryKey: [key] });
    };
    socket.on('thread-invitations:changed', () => invalidate('thread-invitations', 'thread'));
    socket.on('threads:changed', () =>
      invalidate(
        'labels',
        'threads',
        'thread',
        'thread-history',
        'global-search',
        'thread-invitations',
      ),
    );
    socket.on(
      'thread:notes-changed',
      ({ thread_id }: { thread_id: string }) =>
        void client.invalidateQueries({
          queryKey: ['thread-notes', me.data?.current_tenant_id, thread_id],
        }),
    );
    socket.on('queue-counts:changed', () => invalidate('folders', 'queue-counts', 'dashboard'));
    socket.on(
      'thread:messages-changed',
      ({ thread_id }: { thread_id: string }) =>
        void client.invalidateQueries({
          queryKey: ['thread', me.data?.current_tenant_id, thread_id],
        }),
    );
    socket.on('folders:changed', () => invalidate('folders'));
    socket.on('attachments:changed', () =>
      invalidate(
        'attachment-security',
        'thread',
        'antivirus-files',
        'antivirus-overview',
        'antivirus-history',
      ),
    );
    socket.on('calendar:changed', () =>
      invalidate('calendar', 'meet-reports', 'threads', 'thread'),
    );
    socket.on('google-meet:changed', () => invalidate('meet-reports', 'google-integration'));
    socket.on('labels:changed', () => invalidate('labels', 'threads', 'thread', 'global-search'));
    socket.on('directory:changed', () =>
      invalidate(
        'contacts',
        'contact',
        'companies',
        'company',
        'company-options',
        'global-search',
        'address-suggestions',
      ),
    );
    socket.on('mailbox:status', () => invalidate('mailboxes', 'mailbox'));
    socket.on('outbox:changed', () =>
      invalidate(
        'outbox',
        'outbox-detail',
        'recurring-schedules',
        'thread',
        'threads',
        'queue-counts',
      ),
    );
    socket.on('notifications:changed', () => invalidate('notifications'));
    socket.on('mailbox:storage', () => invalidate('storage-quota'));
    socket.on('mail:archive-progress', () =>
      invalidate('mail-archives', 'pst-exports', 'storage-quota'),
    );
    return () => {
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [client, socket, me.data?.current_tenant_id, navigate]);
  useEffect(() => {
    if (me.error && 'status' in me.error && me.error.status === 401)
      void navigate({ to: '/login' });
    else if (me.data && !me.data.current_tenant_id)
      void navigate({ to: me.data.platform_admin ? '/superadmin' : '/onboarding' });
  }, [me.error, me.data, navigate]);
  useEffect(() => {
    const tenant = me.data?.tenants.find((t) => t.id === me.data?.current_tenant_id);
    const permission = screenPermission(pathname);
    if (tenant?.access_permissions != null && permission && !hasAccess(tenant, permission))
      void navigate({ to: '/' });
  }, [me.data, pathname, navigate]);
  if (!me.data)
    return (
      <div role="status" className="p-6">
        Carregando sua equipe…
      </div>
    );
  const tenant = me.data.tenants.find((t) => t.id === me.data!.current_tenant_id);
  const allowed = (permission: AccessPermission) => hasAccess(tenant, permission);
  const utilities = [
    {
      to: '/dashboard',
      label: 'Dashboard',
      icon: LayoutDashboard,
      show: !!tenant && allowed('reports'),
    },
    { to: '/calendar', label: 'Calendário', icon: CalendarDays, show: allowed('calendar') },
    { to: '/scheduled', label: 'Envios e agendamentos', icon: Mail, show: allowed('schedules') },
    { to: '/reminders', label: 'Lembretes e tarefas', icon: BellRing, show: allowed('reminders') },
    { to: '/contacts', label: 'Contatos', icon: ContactRound, show: allowed('contacts') },
  ] as const;
  const visibleUtilities = utilities.filter((item) => item.show);
  const visibleSettings = settingsLinks.filter(({ to }) => {
    const permission = screenPermission(to);
    return tenant?.access_permissions == null || !permission || allowed(permission);
  });
  const showSettings = visibleSettings.length > 0 || me.data.platform_admin;
  const sidebar = pathname.startsWith('/admin') ? (
    <AdminNavigation onNavigate={() => setOpen(false)} />
  ) : (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <ScrollArea
        type="hover"
        className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-scrollbar]]:w-2 [&_[data-slot=scroll-area-thumb]]:bg-muted-foreground/80 [&_[data-slot=scroll-area-thumb]:hover]:bg-muted-foreground"
      >
        <nav
          aria-label="Navegação principal"
          className="flex min-h-full w-full min-w-0 flex-col gap-2 p-4"
        >
          <Link
            to="/"
            className="mb-3 flex items-center gap-2 text-xl font-semibold text-primary"
            onClick={() => setOpen(false)}
          >
            <Mail aria-hidden />
            APMail
          </Link>
          {allowed('mail') && (
            <>
              <InvitationsNavigation onNavigate={() => setOpen(false)} />
              {me.data.preferences.mail_summary_enabled && (
                <SummaryNavigation onNavigate={() => setOpen(false)} />
              )}
              <DomainMailboxNavigation boxes={boxes.data ?? []} onNavigate={() => setOpen(false)} />
              {boxes.isPending ? (
                <p role="status" className="px-2 py-3 text-xs text-muted-foreground">
                  Carregando caixas…
                </p>
              ) : boxes.isError ? (
                <p role="alert" className="px-2 py-3 text-xs text-muted-foreground">
                  Não foi possível carregar as caixas.{' '}
                  <button
                    type="button"
                    className="text-primary underline"
                    onClick={() => void boxes.refetch()}
                  >
                    Tentar novamente
                  </button>
                </p>
              ) : (
                !boxes.data?.length && (
                  <p className="px-2 py-3 text-xs text-muted-foreground">Sem caixas disponíveis</p>
                )
              )}
            </>
          )}
        </nav>
      </ScrollArea>
      <nav
        aria-label="Utilitários"
        className="flex shrink-0 flex-wrap items-center justify-around border-t bg-sidebar px-1 py-2"
      >
        {visibleUtilities.map(({ to, label, icon: Icon }) => (
          <Tooltip key={to}>
            <TooltipTrigger asChild>
              <Link
                to={to}
                onClick={() => setOpen(false)}
                aria-label={label}
                activeProps={{
                  className: 'bg-accent text-accent-foreground ring-1 ring-inset ring-primary/30',
                }}
                className={utilityClassName}
              >
                <Icon aria-hidden className="size-4" />
              </Link>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={5}>
              {label}
            </TooltipContent>
          </Tooltip>
        ))}
        <Tooltip>
          <TooltipTrigger asChild>
            <a
              href="https://ajuda.apmail.com.br"
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setOpen(false)}
              aria-label="Central de ajuda"
              className={utilityClassName}
            >
              <CircleHelp aria-hidden className="size-4" />
            </a>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={5}>
            Central de ajuda
          </TooltipContent>
        </Tooltip>
        {showSettings && (
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="Configurações"
                    data-active={pathname.startsWith('/settings/')}
                    className={
                      utilityClassName +
                      ' data-[active=true]:bg-accent data-[active=true]:text-accent-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground'
                    }
                  >
                    <Settings aria-hidden className="size-4" />
                  </button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={5}>
                Configurações
              </TooltipContent>
            </Tooltip>
            <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-52">
              <DropdownMenuLabel>Configurações</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {visibleSettings.map(({ to, label, icon: Icon }) => (
                <DropdownMenuItem key={to} asChild className="min-h-11 lg:min-h-8">
                  <Link
                    to={to}
                    activeProps={{ className: 'bg-accent text-accent-foreground' }}
                    onClick={() => setOpen(false)}
                  >
                    <Icon aria-hidden />
                    {label}
                  </Link>
                </DropdownMenuItem>
              ))}
              {me.data.platform_admin && (
                <DropdownMenuItem asChild className="min-h-11 lg:min-h-8">
                  <Link to="/superadmin" onClick={() => setOpen(false)}>
                    Gestão da plataforma
                  </Link>
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </nav>
    </div>
  );
  return (
    <SocketContext.Provider value={socket}>
      <TenantContext.Provider value={me.data.current_tenant_id}>
        <TableUserContext.Provider value={me.data.user.id}>
          <div
            data-density="compact"
            className="h-dvh overflow-hidden data-[density=comfortable]:[&_td]:py-2 data-[density=compact]:[&_td]:py-1.5"
          >
            <NavigationLayout userId={me.data.user.id} visible={sidebarVisible} sidebar={sidebar}>
              <div className="flex h-full min-h-0 min-w-0 flex-col">
                <header className="z-20 flex min-h-14 sm:min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-card px-4">
                  <div className="flex min-w-0 items-center gap-2">
                    <Button
                      className="hidden lg:inline-flex"
                      variant="ghost"
                      size="icon"
                      aria-label={sidebarVisible ? 'Ocultar navegação' : 'Exibir navegação'}
                      aria-expanded={sidebarVisible}
                      onClick={() => {
                        setSidebarVisible(!sidebarVisible);
                        localStorage.setItem(
                          'apmail-sidebar',
                          sidebarVisible ? 'hidden' : 'visible',
                        );
                      }}
                    >
                      <Menu />
                    </Button>
                    <Sheet open={open} onOpenChange={setOpen}>
                      <SheetTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label="Abrir navegação"
                          className="lg:hidden"
                        >
                          <Menu />
                        </Button>
                      </SheetTrigger>
                      <SheetContent side="left" className="w-[90vw] max-w-sm p-0 sm:max-w-sm">
                        <SheetTitle className="sr-only">Navegação APMail</SheetTitle>
                        {sidebar}
                      </SheetContent>
                    </Sheet>
                    <label htmlFor="company" className="sr-only">
                      Empresa atual
                    </label>
                    <select
                      id="company"
                      className="h-11 sm:h-8 max-w-28 rounded-md sm:max-w-48 border border-input bg-card px-2 text-sm"
                      value={me.data.current_tenant_id ?? ''}
                      onChange={async (e) => {
                        stopArchiveTransfersForUser(me.data!.user.id);
                        await api('/me/current-tenant', {
                          method: 'PUT',
                          body: { tenant_id: e.target.value },
                        });
                        await client.cancelQueries();
                        client.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
                        await client.invalidateQueries({ queryKey: ['me'] });
                        await navigate({ to: '/' });
                      }}
                    >
                      {me.data.tenants.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  {allowed('mail') && <GlobalSearch key={me.data.current_tenant_id} />}
                  <div className="flex items-center gap-0 sm:gap-2">
                    <KeyboardHelp mailboxes={boxes.data ?? []} />
                    {allowed('chat') && <ChatNavigation onNavigate={() => setOpen(false)} />}
                    <NotificationBell />
                    <ProfileMenu />
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Sair"
                      disabled={signingOut}
                      onClick={async () => {
                        if (loggingOut.current) return;
                        loggingOut.current = true;
                        setSigningOut(true);
                        stopArchiveTransfersForUser(me.data!.user.id);
                        socket.disconnect();
                        try {
                          await client.cancelQueries();
                          await api('/auth/logout', { method: 'POST' });
                          await navigate({ to: '/login' });
                          client.clear();
                        } catch (error) {
                          loggingOut.current = false;
                          setSigningOut(false);
                          socket.connect();
                          toast.error(
                            error instanceof Error
                              ? error.message
                              : 'Não foi possível sair. Tente novamente.',
                          );
                        }
                      }}
                    >
                      <LogOut />
                    </Button>
                  </div>
                </header>
                <main
                  className={
                    'relative mx-auto flex min-h-0 w-full flex-1 flex-col ' +
                    (mailView
                      ? 'overflow-hidden p-2 sm:p-3'
                      : 'max-w-screen-2xl overflow-y-auto p-4 sm:p-6')
                  }
                >
                  <BackgroundArchiveTransfers
                    userId={me.data.user.id}
                    tenantId={me.data.current_tenant_id}
                  />
                  <Outlet />
                  {!signingOut && allowed('mail.send') && allowed('contacts') && (
                    <PostSendContacts />
                  )}
                  {!signingOut && allowed('reminders') && (
                    <ReminderCenter key={me.data.current_tenant_id} />
                  )}
                </main>
              </div>
            </NavigationLayout>
          </div>
        </TableUserContext.Provider>
      </TenantContext.Provider>
    </SocketContext.Provider>
  );
}
