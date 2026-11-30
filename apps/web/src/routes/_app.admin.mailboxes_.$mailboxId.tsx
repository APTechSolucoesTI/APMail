import { useTenantId } from '@/lib/auth';
import { createFileRoute, Link } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { mailboxSchema } from '@apmail/shared';
import { api } from '@/lib/api';
import type { MailboxConfiguration as Mailbox } from '@/lib/auth';
import { requireSettingsPermission } from '@/lib/settings';
import { PageHeader } from '@/components/layout/page-header';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { SchemaForm } from '@/components/forms/schema-form';
import { connectionFields } from '@/components/forms/mailbox-wizard';
import { MailboxStatusBadge } from '@/components/common/status-badge';
import { mailboxRecovering } from '@/lib/mailbox-health';
import { LoadingState, ErrorState } from '@/components/data/data-state';
import { MailboxServiceSettings } from '@/components/settings/mailbox-service-settings';
import { MailboxMembersPanel } from '@/components/settings/mailbox-members-panel';
import { toast } from 'sonner';
import { FolderManagement } from '@/components/mail/folder-controls';
import { RuleManagement } from '@/components/settings/rule-management';
import { z } from 'zod';
import { MailArchivesPanel } from '@/components/settings/mail-archives-panel';
const mailboxSearch = z.object({
  tab: z.enum(['connection', 'members', 'folders', 'rules', 'send', 'archives']).optional(),
});
export const Route = createFileRoute('/_app/admin/mailboxes_/$mailboxId')({
  beforeLoad: () => requireSettingsPermission('mailboxes.manage'),
  validateSearch: mailboxSearch,
  component: MailboxSettings,
});
function MailboxSettings() {
  const { mailboxId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const client = useQueryClient();
  const q = useQuery({
    queryKey: ['mailbox', useTenantId(), mailboxId, 'configuration'],
    queryFn: () => api<Mailbox>('/mailboxes/' + mailboxId + '?configuration=true'),
    refetchInterval: (query) =>
      ['pending', 'error'].includes(query.state.data?.status ?? '') ? 15000 : false,
  });
  const back = (
    <Button asChild variant="ghost" className="mb-2 w-fit">
      <Link to="/admin/mailboxes">
        <ArrowLeft aria-hidden /> Voltar para caixas de e-mail
      </Link>
    </Button>
  );
  if (q.isLoading)
    return (
      <>
        {back}
        <LoadingState />
      </>
    );
  if (!q.data)
    return (
      <>
        {back}
        <ErrorState onRetry={() => void q.refetch()} />
      </>
    );
  return (
    <>
      {back}
      <PageHeader title={q.data.name} description={q.data.email_address} />
      <MailboxStatusBadge status={q.data.status} recovering={mailboxRecovering(q.data)} />
      <Tabs
        value={search.tab ?? 'connection'}
        onValueChange={(tab) => {
          const parsed = mailboxSearch.safeParse({ tab });
          if (parsed.success) void navigate({ search: parsed.data, replace: true });
        }}
        className="mt-4"
      >
        <TabsList className="grid w-full grid-cols-2 gap-1 group-data-[orientation=horizontal]/tabs:h-auto sm:flex sm:w-fit sm:flex-wrap [&_[data-slot=tabs-trigger]]:h-11 [&_[data-slot=tabs-trigger]]:whitespace-normal">
          <TabsTrigger value="connection">Conexão</TabsTrigger>
          <TabsTrigger value="members">Membros</TabsTrigger>
          <TabsTrigger value="folders">Pastas</TabsTrigger>
          <TabsTrigger value="rules">Regras</TabsTrigger>
          {q.data.receiving_protocol !== 'local' && <TabsTrigger value="send">Envio</TabsTrigger>}
          <TabsTrigger value="archives">Importação e backup</TabsTrigger>
        </TabsList>
        <TabsContent
          value="connection"
          className="max-w-2xl space-y-6 rounded-lg border bg-card p-4"
        >
          <MailboxServiceSettings mailbox={q.data} />
          <SchemaForm
            cancelLabel="Cancelar"
            schema={mailboxSchema
              .partial()
              .omit({
                members: true,
                sync_days: true,
                box_type: true,
                owner_user_id: true,
                transport_destination_id: true,
                queues_enabled: true,
              })
              .extend({
                password: z.preprocess(
                  (v) => (v === '' ? undefined : v),
                  z.string().min(1).optional(),
                ),
              })}
            defaults={{ ...q.data }}
            fields={[
              { name: 'name', label: 'Nome da caixa' },
              ...(q.data.receiving_protocol === 'local'
                ? []
                : [
                    {
                      name: 'receiving_protocol',
                      label: 'Protocolo de recebimento',
                      type: 'select' as const,
                      options:
                        q.data.box_type === 'transport'
                          ? [{ value: 'pop3', label: 'POP3' }]
                          : [
                              { value: 'imap', label: 'IMAP' },
                              { value: 'pop3', label: 'POP3' },
                            ],
                    },
                  ]),
              ...(q.data.receiving_protocol === 'local' ? [] : connectionFields).map((f) =>
                f.name === 'password'
                  ? { ...f, label: 'Alterar senha (preencha somente para trocar)' }
                  : { ...f, label: f.label.replace('IMAP', 'de recebimento') },
              ),
            ]}
            onSubmit={async (b) => {
              const body = { ...b };
              if (!body.password) delete body.password;
              await api('/mailboxes/' + mailboxId, { method: 'PATCH', body });
              await client.invalidateQueries();
              toast.success('Caixa atualizada.');
            }}
          />
        </TabsContent>
        <TabsContent value="members">
          <MailboxMembersPanel
            mailboxId={mailboxId}
            ownerUserId={q.data.owner_user_id}
            boxType={q.data.box_type}
          />
        </TabsContent>
        <TabsContent value="archives">
          <MailArchivesPanel mailboxId={mailboxId} />
        </TabsContent>
        <TabsContent value="folders">
          <FolderManagement mailboxId={mailboxId} />
        </TabsContent>
        <TabsContent value="rules">
          <RuleManagement mailboxId={mailboxId} fixedScope="mailbox" />
        </TabsContent>
        <TabsContent value="send" className="max-w-2xl rounded-lg border bg-card p-4">
          <SchemaForm
            schema={mailboxSchema
              .pick({ from_name_template: true, append_sent_copy: true })
              .extend({
                aliases_input: z.string().refine(
                  (v) =>
                    v
                      .split(',')
                      .map((a) => a.trim())
                      .filter(Boolean)
                      .every((a) => mailboxSchema.shape.email_address.safeParse(a).success),
                  'Confira os endereços dos aliases.',
                ),
              })}
            defaults={{ ...q.data, aliases_input: q.data.aliases.join(', ') }}
            fields={[
              {
                name: 'aliases_input',
                label: 'Aliases',
                type: 'emails',
                help: 'Separe os endereços adicionais por vírgula.',
              },
              {
                name: 'from_name_template',
                label: 'Modelo do nome do remetente',
                type: 'select',
                options: [
                  '{mailbox_name}',
                  '{user_name} | {mailbox_name}',
                  '{user_name} - {tenant_name}',
                ].map((value) => ({ value, label: value })),
              },
              {
                name: 'append_sent_copy',
                label: 'Salvar cópia em Enviados',
                type: 'checkbox',
                help: 'Desative se o provedor salva automaticamente e aparecem duplicados.',
              },
            ]}
            onSubmit={async (body) => {
              const { aliases_input, ...config } = body;
              const aliases = mailboxSchema.shape.aliases.parse(
                String(aliases_input ?? '')
                  .split(',')
                  .map((a) => a.trim())
                  .filter(Boolean),
              );
              await api('/mailboxes/' + mailboxId, {
                method: 'PATCH',
                body: { ...config, aliases },
              });
              await client.invalidateQueries({ queryKey: ['mailbox'] });
              toast.success('Configuração de envio atualizada.');
            }}
          />
        </TabsContent>
      </Tabs>
    </>
  );
}
