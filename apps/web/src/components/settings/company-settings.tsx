import { MailPolicyProgress } from './mail-policy-progress';
import { MailRetentionPolicy } from './mail-retention-policy';
import { ScheduleForm } from './access-schedule-editor';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Building2, Mail, HardDrive, Clock3 } from 'lucide-react';
import { z } from 'zod';
import {
  companyDetailsSchema,
  tenantSettingsSchema,
  firstResponseSlaMinutes,
  mailboxSyncDaysSchema,
  MAILBOX_SYNC_OPTIONS,
  timezoneSchema,
  accessScheduleSchema,
  defaultAccessSchedule,
  type CompanyDetails,
} from '@apmail/shared';
import { useAccess, useTenantId, type Mailbox } from '@/lib/auth';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/layout/page-header';
import { CompanyForm } from '@/components/forms/company-fields';
import { SchemaForm, type FormField } from '@/components/forms/schema-form';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { TenantStorage } from '@/components/storage/storage-quotas';
import { LoadingState, ErrorState } from '@/components/data/data-state';
import { toast } from 'sonner';

type Company = {
  name: string;
  timezone: string;
  settings: Record<string, unknown>;
  company_details: CompanyDetails;
};
type SettingsSection = {
  title: string;
  description: string;
  submitLabel: string;
  schema: z.ZodObject;
  fields: FormField[];
};

export function CompanySettings() {
  const [tab, setTab] = useState('registration');
  const tenantId = useTenantId(),
    client = useQueryClient(),
    canReadMailboxes = useAccess('mail');
  const q = useQuery({ queryKey: ['tenant', tenantId], queryFn: () => api<Company>('/tenant') });
  const boxes = useQuery({
    queryKey: ['mailboxes', tenantId],
    queryFn: () => api<Mailbox[]>('/mailboxes'),
    enabled: canReadMailboxes,
  });
  const sections: SettingsSection[] = [
    {
      title: 'Agenda de contatos',
      description:
        'Escolha a visibilidade dos novos contatos. Os contatos existentes mantêm sua configuração.',
      submitLabel: 'Salvar contatos',
      schema: tenantSettingsSchema.pick({ contact_mode: true }),
      fields: [
        {
          name: 'settings.contact_mode',
          label: 'Modo de novos contatos',
          type: 'select',
          options: [
            { value: 'tenant', label: 'Global — compartilhados com a empresa' },
            { value: 'personal', label: 'Individual — privados por usuário' },
          ],
        },
      ],
    },
    {
      title: 'Envio e segurança',
      description: 'Defina a caixa usada nos convites e os limites de envio da empresa.',
      submitLabel: 'Salvar envio',
      schema: tenantSettingsSchema.pick({
        max_attachment_mb: true,
        default_invitation_mailbox_id: true,
        allow_external_auto_forward: true,
      }),
      fields: [
        {
          name: 'settings.default_invitation_mailbox_id',
          label: 'Caixa padrão para convites',
          type: 'select',
          options: [
            { value: '', label: 'Primeira caixa ativa' },
            ...(q.data?.settings.default_invitation_mailbox_id &&
            !boxes.data?.some((box) => box.id === q.data?.settings.default_invitation_mailbox_id)
              ? [
                  {
                    value: String(q.data.settings.default_invitation_mailbox_id),
                    label: 'Caixa padrão configurada',
                  },
                ]
              : []),
            ...(boxes.data ?? [])
              .filter((box) => box.status === 'active')
              .map((box) => ({ value: box.id, label: `${box.name} (${box.email_address})` })),
          ],
          help: boxes.isError
            ? 'Não foi possível carregar as caixas. A seleção atual será preservada.'
            : undefined,
        },
        { name: 'settings.max_attachment_mb', label: 'Limite por anexo (MB)', type: 'number' },
        {
          name: 'settings.allow_external_auto_forward',
          label: 'Encaminhamento automático externo',
          type: 'checkbox',
          help: 'Permitir que regras encaminhem mensagens para endereços externos.',
        },
      ],
    },
    {
      title: 'Atendimento e recebimento',
      description: 'Configure o prazo de resposta e o período de importação de novas caixas.',
      submitLabel: 'Salvar atendimento',
      schema: tenantSettingsSchema
        .pick({
          sla_first_response_minutes: true,
          restrict_operators_to_assigned: true,
          overdue_queue_label: true,
        })
        .extend({
          archive_completed_after_days: z.coerce
            .number()
            .pipe(tenantSettingsSchema.shape.archive_completed_after_days.unwrap().unwrap()),
          default_sync_days: z.coerce.number().pipe(mailboxSyncDaysSchema).optional(),
        }),
      fields: [
        {
          name: 'settings.archive_completed_after_days',
          label: 'Arquivar concluídos após (dias)',
          type: 'number',
          help: 'Contagem desde o último e-mail recebido. Vale para caixas POP3 e locais da empresa. Use 0 para desativar.',
        },
        {
          name: 'settings.restrict_operators_to_assigned',
          label: 'Operadores da caixa só podem ver seus tickets',
          type: 'checkbox',
          help: 'Vale para todas as caixas da empresa. Ao ativar, operadores veem apenas tickets atribuídos a eles e convites ativos. Desativado, eles veem os tickets permitidos pelo acesso de cada caixa.',
        },
        {
          name: 'settings.sla_first_response_minutes',
          label: 'Prazo da primeira resposta (minutos)',
          type: 'number',
          help: 'Conta somente dentro do horário de atendimento de cada caixa: Global (aba Horário de atendimento) ou Por usuário (horário de acesso do responsável).',
        },
        {
          name: 'settings.overdue_queue_label',
          label: 'Nome da fila de atrasados',
          help: 'Aparece no menu, nos selos e no painel. Ex.: Responder Urgente. Em branco usa "Fora do SLA".',
        },
        {
          name: 'settings.default_sync_days',
          label: 'Período de importação inicial',
          type: 'select',
          options: MAILBOX_SYNC_OPTIONS,
        },
      ],
    },
  ];
  async function save(values: Record<string, unknown>, message: string) {
    await api('/tenant', { method: 'PATCH', body: values });
    await client.invalidateQueries({ queryKey: ['tenant', tenantId] });
    await client.invalidateQueries({ queryKey: ['me'] });
    await client.invalidateQueries({ queryKey: ['admin-overview'] });
    toast.success(message);
  }
  return (
    <>
      <PageHeader
        title="Empresa"
        description="Gerencie o cadastro e os padrões compartilhados pela equipe."
      />
      <MailPolicyProgress />
      {q.isPending ? (
        <LoadingState />
      ) : q.isError ? (
        <ErrorState onRetry={() => void q.refetch()} />
      ) : (
        <Tabs value={tab} onValueChange={setTab} className="max-w-4xl gap-5">
          <TabsList
            aria-label="Configurações da empresa"
            className="grid h-auto! w-full grid-cols-2 sm:inline-flex sm:w-fit"
          >
            <TabsTrigger
              value="registration"
              className="min-h-11 min-w-0 whitespace-normal sm:min-h-8"
            >
              <Building2 aria-hidden className="hidden sm:block" />
              Cadastro
            </TabsTrigger>
            <TabsTrigger
              value="operations"
              className="min-h-11 min-w-0 whitespace-normal sm:min-h-8"
            >
              <Mail aria-hidden className="hidden sm:block" />
              E-mail e contatos
            </TabsTrigger>
            <TabsTrigger value="hours" className="min-h-11 min-w-0 whitespace-normal sm:min-h-8">
              <Clock3 aria-hidden className="hidden sm:block" />
              Horário de atendimento
            </TabsTrigger>
            <TabsTrigger value="storage" className="min-h-11 min-w-0 whitespace-normal sm:min-h-8">
              <HardDrive aria-hidden className="hidden sm:block" />
              Armazenamento
            </TabsTrigger>
          </TabsList>
          <TabsContent value="registration" forceMount hidden={tab !== 'registration'}>
            <section className="rounded-lg border bg-card p-4 sm:p-5">
              <div className="mb-5">
                <h2 className="text-lg font-semibold">Cadastro da empresa</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Identificação, endereço e canais de contato da organização.
                </p>
              </div>
              <CompanyForm
                key={tenantId}
                schema={z.object({
                  name: z.string().trim().min(2).max(120),
                  timezone: timezoneSchema,
                  company_details: companyDetailsSchema,
                })}
                defaults={{
                  name: q.data.name,
                  timezone: q.data.timezone,
                  company_details: q.data.company_details ?? {},
                }}
                fields={[
                  { name: 'name', label: 'Nome da empresa' },
                  { name: 'timezone', label: 'Fuso horário', type: 'timezone' },
                ]}
                lookupPath="/tenant/company-lookup/"
                onSubmit={(values) => save(values, 'Cadastro da empresa atualizado.')}
              />
            </section>
          </TabsContent>
          <TabsContent value="operations" forceMount hidden={tab !== 'operations'}>
            <div className="divide-y rounded-lg border bg-card px-4 sm:px-5">
              {sections.map((section) => (
                <section
                  key={section.title}
                  className="grid gap-4 py-5 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] md:gap-8"
                >
                  <div>
                    <h2 className="text-base font-semibold">{section.title}</h2>
                    <p className="mt-1 text-sm text-muted-foreground">{section.description}</p>
                  </div>
                  <SchemaForm
                    schema={z.object({ settings: section.schema })}
                    defaults={{
                      settings: {
                        contact_mode: 'tenant',
                        restrict_operators_to_assigned: false,
                        overdue_queue_label: '',
                        archive_completed_after_days: 0,
                        default_sync_days: 90,
                        max_attachment_mb: 25,
                        allow_external_auto_forward: false,
                        default_invitation_mailbox_id: null,
                        ...q.data.settings,
                        sla_first_response_minutes: firstResponseSlaMinutes(q.data.settings),
                      },
                    }}
                    fields={section.fields}
                    submitLabel={section.submitLabel}
                    onSubmit={(values) => save(values, 'Padrões da empresa atualizados.')}
                  />
                </section>
              ))}
              <MailRetentionPolicy />
            </div>
          </TabsContent>
          <TabsContent value="hours">
            <section className="space-y-4 rounded-lg border bg-card p-4 sm:p-5">
              <div>
                <h2 className="text-lg font-semibold">Horário de atendimento da empresa</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Calendário usado para contar o SLA e o tempo de primeira resposta. Fora do
                  expediente, nos intervalos e nas exceções, a contagem fica pausada e retoma no
                  próximo horário de atendimento. O prazo continua o configurado em Atendimento.
                </p>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                  <li>
                    Caixas com horário <strong className="text-foreground">Global</strong> usam
                    somente este horário, para todos os usuários e administradores.
                  </li>
                  <li>
                    Caixas com horário <strong className="text-foreground">Por usuário</strong> usam
                    o horário de acesso do responsável; sem responsável ou sem horário individual,
                    usam este horário.
                  </li>
                </ul>
              </div>
              <ScheduleForm
                key={tenantId}
                initial={{
                  timezone: q.data.timezone,
                  schedule: (() => {
                    const parsed = accessScheduleSchema.safeParse(q.data.settings.service_schedule);
                    return parsed.success ? parsed.data : defaultAccessSchedule();
                  })(),
                }}
                onSave={async (schedule) => {
                  await api('/tenant', {
                    method: 'PATCH',
                    body: { settings: { service_schedule: schedule } },
                  });
                  await client.invalidateQueries({ queryKey: ['tenant', tenantId] });
                }}
                copy={{
                  alwaysLabel: 'Sem horário definido (24 horas)',
                  alwaysHelp:
                    'O SLA conta o tempo corrido, inclusive à noite, nos fins de semana e feriados.',
                  note: 'Os horários seguem o fuso da empresa, definido em Cadastro.',
                  emptyDay: 'Dias desativados não contam no SLA.',
                  emptyException: 'Sem expediente: o SLA não conta nesta data.',
                  submit: 'Salvar horário de atendimento',
                  saved: 'Horário de atendimento da empresa salvo.',
                }}
              />
            </section>
          </TabsContent>
          <TabsContent value="storage">
            <section className="space-y-4">
              <div>
                <h2 className="text-lg font-semibold">Armazenamento</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Acompanhe o uso de espaço e os limites da empresa.
                </p>
              </div>
              {tenantId && <TenantStorage tenantId={tenantId} />}
            </section>
          </TabsContent>
        </Tabs>
      )}
    </>
  );
}
