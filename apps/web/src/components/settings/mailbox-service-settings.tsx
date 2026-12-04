import { useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { toast } from 'sonner';
import { can, type MailboxRole } from '@apmail/shared';
import { api } from '@/lib/api';
import { useTenantId, type MailboxConfiguration } from '@/lib/auth';
import { SchemaForm } from '@/components/forms/schema-form';
export function MailboxServiceSettings({ mailbox }: { mailbox: MailboxConfiguration }) {
  const tenant = useTenantId(),
    client = useQueryClient();
  const boxes = useQuery({
    queryKey: ['mailboxes', tenant, 'configuration'],
    queryFn: () => api<MailboxConfiguration[]>('/mailboxes?configuration=true'),
    enabled: mailbox.receiving_protocol === 'pop3',
  });
  const destinations = (boxes.data ?? []).filter(
    (box) =>
      box.id !== mailbox.id && box.receiving_protocol === 'pop3' && box.box_type !== 'transport',
  );
  const members = useQuery({
    queryKey: ['mailbox-members', tenant, mailbox.id],
    queryFn: () =>
      api<{ user_id: string; role: MailboxRole }[]>('/mailboxes/' + mailbox.id + '/members'),
  });
  const users = useQuery({
    queryKey: ['members', tenant],
    queryFn: () =>
      api<{ members: { user_id: string; full_name: string; status: string }[] }>('/members'),
  });
  const eligible = (users.data?.members ?? []).filter(
    (user) =>
      user.status === 'active' &&
      members.data?.some((member) => member.user_id === user.user_id && can(member.role, 'send')),
  );
  return (
    <section className="space-y-3 border-b pb-6">
      <div>
        <h2 className="text-lg font-semibold">Atendimento da caixa</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Caixas individuais têm um dono. Caixas globais distribuem o atendimento. Caixas de
          transporte entregam novos e-mails na caixa de destino, que também envia as respostas.
        </p>
      </div>
      <SchemaForm
        key={JSON.stringify([
          mailbox.box_type,
          mailbox.owner_user_id,
          mailbox.queues_enabled,
          mailbox.transport_destination_id,
          mailbox.sla_schedule_mode,
          mailbox.operator_visibility,
        ])}
        schema={z
          .object({
            box_type: z.enum(['individual', 'global', 'transport']),
            transport_destination_id: z
              .union([z.uuid(), z.literal('')])
              .transform((value) => value || null),
            owner_user_id: z.union([z.uuid(), z.literal('')]).transform((value) => value || null),
            queues_enabled: z.boolean(),
            sla_schedule_mode: z.enum(['global', 'user']),
            operator_visibility: z.enum(['all', 'own', 'own_unassigned']),
          })
          .refine((value) => value.box_type !== 'individual' || !!value.owner_user_id, {
            path: ['owner_user_id'],
            message: 'Selecione o dono da caixa individual.',
          })
          .refine((value) => value.box_type !== 'transport' || !!value.transport_destination_id, {
            path: ['transport_destination_id'],
            message: 'Selecione a caixa de destino.',
          })}
        defaults={{
          box_type: mailbox.box_type ?? 'global',
          owner_user_id: mailbox.owner_user_id ?? '',
          transport_destination_id: mailbox.transport_destination_id ?? '',
          queues_enabled: mailbox.queues_enabled ?? true,
          sla_schedule_mode: mailbox.sla_schedule_mode ?? 'global',
          operator_visibility: mailbox.operator_visibility ?? 'all',
        }}
        fields={[
          {
            name: 'box_type',
            label: 'Tipo de caixa',
            type: 'select',
            options: [
              { value: 'individual', label: 'Individual' },
              { value: 'global', label: 'Global' },
              ...(mailbox.receiving_protocol === 'pop3'
                ? [{ value: 'transport', label: 'Transporte' }]
                : []),
            ],
          },
          {
            name: 'owner_user_id',
            visibleWhen: (values) => values.box_type === 'individual',
            label: 'Dono da caixa individual',
            type: 'select',
            options: [
              { value: '', label: 'Sem dono (caixa global)' },
              ...(mailbox.owner_user_id &&
              !eligible.some((user) => user.user_id === mailbox.owner_user_id)
                ? [{ value: mailbox.owner_user_id, label: 'Dono atual' }]
                : []),
              ...eligible.map((user) => ({ value: user.user_id, label: user.full_name })),
            ],
            help:
              members.isError || users.isError
                ? 'Não foi possível carregar os membros. Recarregue para alterar o dono.'
                : 'Escolha um membro ativo com permissão de envio. O acesso não será concedido automaticamente.',
          },
          {
            name: 'transport_destination_id',
            label: 'Caixa de destino',
            type: 'select',
            visibleWhen: (values) => values.box_type === 'transport',
            options: [
              { value: '', label: 'Selecione a caixa de destino' },
              ...(mailbox.transport_destination_id &&
              !destinations.some((target) => target.id === mailbox.transport_destination_id)
                ? [{ value: mailbox.transport_destination_id, label: 'Destino atual' }]
                : []),
              ...destinations.map((target) => ({ value: target.id, label: target.email_address })),
            ],
            help: boxes.isError
              ? 'Não foi possível carregar as caixas. Recarregue e tente novamente.'
              : undefined,
          },
          {
            name: 'queues_enabled',
            label: 'Utilizar filas',
            type: 'checkbox',
            help: 'Exibe as filas, os status e as ações de atendimento nesta caixa.',
          },
          {
            name: 'operator_visibility',
            label: 'Tickets que os operadores veem',
            type: 'select',
            visibleWhen: (values) => values.box_type !== 'transport',
            options: [
              { value: 'all', label: 'Todos os tickets da caixa' },
              { value: 'own', label: 'Somente os seus tickets' },
              { value: 'own_unassigned', label: 'Os seus tickets e os sem responsável' },
            ],
            help: 'Vale para o perfil Operador em listas, busca, contadores, notificações e links diretos. Administradores e supervisores da caixa sempre veem todos. Convites ativos continuam visíveis.',
          },
          {
            name: 'sla_schedule_mode',
            label: 'Tipo de horário de atendimento',
            type: 'select',
            visibleWhen: (values) => values.box_type !== 'transport',
            options: [
              { value: 'global', label: 'Global (horário da empresa)' },
              { value: 'user', label: 'Por usuário (horário do responsável)' },
            ],
            help: 'Calendário usado para contar o SLA e a primeira resposta desta caixa. Global: horário de atendimento da empresa (Empresa → Horário de atendimento), igual para todos; indicado para caixas compartilhadas. Por usuário: horário de acesso do responsável; sem responsável ou sem horário, usa o da empresa.',
          },
        ]}
        submitLabel="Salvar atendimento da caixa"
        onSubmit={async (values) => {
          await api('/mailboxes/' + mailbox.id, {
            method: 'PATCH',
            body: {
              ...values,
              owner_user_id:
                values.box_type === 'individual' ? values.owner_user_id : mailbox.owner_user_id,
              transport_destination_id:
                values.box_type === 'transport' ? values.transport_destination_id : null,
            },
          });
          await client.invalidateQueries();
          toast.success('Atendimento da caixa atualizado.');
        }}
      />
    </section>
  );
}
