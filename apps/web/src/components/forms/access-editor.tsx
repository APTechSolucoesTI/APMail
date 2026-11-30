import { hasAccess, type AccessProfile } from '@apmail/shared';
import { SUPERVISOR_CAPABILITIES, CAPABILITY_LABELS } from '@apmail/shared';
import { Checkbox } from '@/components/ui/checkbox';
import { useTenantId } from '@/lib/auth';
import { useState } from 'react';
import { z } from 'zod';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  emailSchema,
  globalMailAssigneeFilterSchema,
  ROLE_LABELS,
  type MailboxRole,
  type TenantRole,
} from '@apmail/shared';
import { SchemaForm } from './schema-form';
import { api } from '@/lib/api';
import { meQuery, type MailboxConfiguration as Mailbox } from '@/lib/auth';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Label } from '@/components/ui/label';
import { LoadingState, ErrorState, EmptyState } from '@/components/data/data-state';
import { toast } from 'sonner';
import { FolderAccessPicker, type FolderAccess } from './folder-access-picker';
type Access = {
  tenant_role: TenantRole;
  access_profile_id?: string | null;
  capabilities?: string[];
  global_mail_assignee_filter?: 'me' | 'any' | null;
  mailbox_roles: ({ mailbox_id: string; role: MailboxRole | null } & FolderAccess)[];
};
export function AccessEditor({
  userId,
  onDone,
  platformTenantId,
}: {
  userId?: string;
  onDone: () => void;
  platformTenantId?: string;
}) {
  const tenantId = useTenantId();
  const q = useQuery({
    queryKey: ['access', platformTenantId ?? tenantId, userId],
    queryFn: () =>
      api<Access>(
        platformTenantId
          ? '/superadmin/users/' + userId + '/access?tenant_id=' + platformTenantId
          : '/members/' + userId + '/access',
      ),
    enabled: !!userId,
  });
  if (userId && q.isLoading) return <LoadingState />;
  if (userId && !q.data) return <ErrorState onRetry={() => void q.refetch()} />;
  return (
    <AccessForm
      userId={userId}
      platformTenantId={platformTenantId}
      initial={q.data ?? { tenant_role: 'member', mailbox_roles: [] }}
      onDone={onDone}
    />
  );
}
function AccessForm({
  userId,
  initial,
  onDone,
  platformTenantId,
}: {
  userId?: string;
  initial: Access;
  onDone: () => void;
  platformTenantId?: string;
}) {
  const client = useQueryClient();
  const tenantId = useTenantId();
  const me = useQuery(meQuery);
  const actor = me.data?.tenants.find((t) => t.id === me.data?.current_tenant_id);
  const customActor = !platformTenantId && actor?.access_permissions != null;
  const profiles = useQuery({
    queryKey: ['access-profiles', platformTenantId ?? tenantId],
    queryFn: () =>
      api<AccessProfile[]>(
        platformTenantId
          ? '/superadmin/tenants/' + platformTenantId + '/access-profiles'
          : '/access-profiles',
      ),
  });
  const boxes = useQuery({
    enabled: !customActor || hasAccess(actor, 'mail'),
    queryKey: ['mailboxes', platformTenantId ?? tenantId, 'configuration', !!platformTenantId],
    queryFn: () =>
      api<Mailbox[]>(
        platformTenantId
          ? '/superadmin/tenants/' + platformTenantId + '/mailboxes'
          : '/mailboxes?configuration=true',
      ),
  });
  const [roles, setRoles] = useState(initial.mailbox_roles);
  const [capabilities, setCapabilities] = useState(initial.capabilities ?? []);
  const owner =
    !!platformTenantId ||
    me.data?.tenants.find((t) => t.id === me.data?.current_tenant_id)?.role === 'owner';
  const tenantSettings = useQuery({
    queryKey: ['tenant', useTenantId()],
    queryFn: () => api<{ settings: { default_invitation_mailbox_id?: string } }>('/tenant'),
    enabled: !userId && !customActor,
  });
  const availableProfiles = (profiles.data ?? []).filter((profile) => {
    // Restricted actors must assign a persisted custom profile; legacy roles also carry capabilities.
    if (customActor && profile.system_role) return false;
    if (profile.system_role === 'owner') return owner && !!userId && !customActor;
    if (profile.system_role === 'admin')
      return !customActor && (owner || (!!userId && initial.tenant_role === 'admin'));
    return (
      !customActor ||
      profile.permissions.every((permission) => actor?.access_permissions?.includes(permission))
    );
  });
  const initialProfile =
    availableProfiles.find((profile) =>
      initial.access_profile_id
        ? profile.id === initial.access_profile_id
        : profile.system_role === initial.tenant_role,
    ) ?? (!userId && customActor ? availableProfiles[0] : undefined);
  const profileFor = (value: unknown) =>
    availableProfiles.find((profile) => 'profile:' + profile.id === String(value));
  if (profiles.isError) return <ErrorState onRetry={() => void profiles.refetch()} />;
  if (boxes.isError) return <ErrorState onRetry={() => void boxes.refetch()} />;
  if (tenantSettings.isError) return <ErrorState onRetry={() => void tenantSettings.refetch()} />;
  if (boxes.isLoading || profiles.isLoading || (!userId && tenantSettings.isLoading))
    return <LoadingState />;
  if (!availableProfiles.length)
    return (
      <EmptyState
        title="Nenhum perfil disponível"
        description="Não há perfis com permissões compatíveis com seu acesso. Solicite ao administrador um perfil adequado para atribuir a este usuário."
      />
    );
  return (
    <SchemaForm
      schema={z.object({
        tenant_role: z.string().min(1),
        ...(userId
          ? {
              global_mail_assignee_filter: z
                .union([globalMailAssigneeFilterSchema, z.literal('')])
                .transform((value) => value || null),
            }
          : { email: emailSchema, ...(!customActor ? { sender_mailbox_id: z.uuid() } : {}) }),
      })}
      defaults={{
        tenant_role: initialProfile ? 'profile:' + initialProfile.id : '',
        global_mail_assignee_filter: initial.global_mail_assignee_filter ?? '',
        sender_mailbox_id:
          tenantSettings.data?.settings.default_invitation_mailbox_id ??
          boxes.data?.find((b) => b.status === 'active')?.id,
      }}
      fields={[
        ...(userId
          ? [
              {
                name: 'global_mail_assignee_filter',
                label: 'Filtro inicial nas caixas globais',
                type: 'select' as const,
                options: [
                  { value: '', label: 'Padrão do perfil' },
                  { value: 'me', label: 'Minhas conversas' },
                  { value: 'any', label: 'Todos' },
                ],
                help: 'Define o filtro ao abrir a caixa. O usuário pode trocar o filtro durante a consulta.',
              },
            ]
          : []),
        ...(userId
          ? []
          : [
              { name: 'email', label: 'E-mail', type: 'email' as const },
              ...(!customActor
                ? [
                    {
                      name: 'sender_mailbox_id',
                      label: 'Enviar convite pela caixa',
                      type: 'select' as const,
                      options: (boxes.data ?? [])
                        .filter((b) => b.status === 'active')
                        .map((b) => ({ value: b.id, label: `${b.name} (${b.email_address})` })),
                      help: 'É necessário ter uma caixa conectada. O convite usa o SMTP dessa caixa.',
                    },
                  ]
                : []),
            ]),
        {
          name: 'tenant_role',
          label: 'Perfil de acesso',
          type: 'select',
          options: [
            { value: '', label: 'Selecione um perfil' },
            ...availableProfiles.map((profile) => ({
              value: 'profile:' + profile.id,
              label: profile.system_role ? ROLE_LABELS[profile.system_role] : profile.name,
            })),
          ],
        },
      ]}
      submitLabel={userId ? 'Salvar permissões' : 'Enviar convite'}
      onSubmit={async (b) => {
        const profile = profileFor(b.tenant_role);
        if (!profile) throw new Error('Selecione um perfil de acesso disponível.');
        const profileId = profile.system_role ? null : profile.id;
        const tenantRole = profile.system_role ?? 'member';
        const mailbox_roles = (boxes.data ?? []).map((box) => ({
          mailbox_id: box.id,
          role: roles.find((r) => r.mailbox_id === box.id)?.role ?? null,
          restrict_to_folders:
            roles.find((r) => r.mailbox_id === box.id)?.restrict_to_folders || false,
          folder_ids: roles.find((r) => r.mailbox_id === box.id)?.folder_ids ?? [],
        }));
        await api(
          platformTenantId
            ? '/superadmin/users/' + userId + '/access'
            : userId
              ? '/members/' + userId + '/access'
              : '/invitations',
          {
            method: userId ? 'PUT' : 'POST',
            body: {
              ...b,
              tenant_role: tenantRole,
              access_profile_id: profileId,
              ...(platformTenantId ? { tenant_id: platformTenantId } : {}),
              capabilities: tenantRole === 'supervisor' ? capabilities : [],
              mailbox_roles: userId ? mailbox_roles : mailbox_roles.filter((b) => b.role),
            },
          },
        );
        await client.invalidateQueries();
        toast.success(userId ? 'Permissões atualizadas.' : 'Convite registrado para envio.');
        onDone();
      }}
      renderPreview={(values) => (
        <div className="space-y-4">
          {profileFor(values.tenant_role)?.system_role === 'supervisor' && (
            <fieldset className="rounded-md border p-3 space-y-2">
              <legend>Permissões adicionais do supervisor</legend>
              {SUPERVISOR_CAPABILITIES.filter((cap) => cap !== 'dashboard').map((cap) => (
                <div key={cap} className="flex min-h-11 gap-2 items-center">
                  <Checkbox
                    id={'cap-' + cap}
                    checked={capabilities.includes(cap)}
                    onCheckedChange={(checked) =>
                      setCapabilities((prev) =>
                        checked ? [...prev, cap] : prev.filter((c) => c !== cap),
                      )
                    }
                  />
                  <Label htmlFor={'cap-' + cap}>{CAPABILITY_LABELS[cap]}</Label>
                </div>
              ))}
            </fieldset>
          )}
          {boxes.data?.map((box) => {
            const current = roles.find((r) => r.mailbox_id === box.id),
              role = current?.role ?? null;
            return (
              <fieldset key={box.id} className="space-y-3 rounded-md border p-3">
                <legend className="px-1 text-sm font-semibold">{box.name}</legend>
                <RadioGroup
                  value={role ?? 'none'}
                  onValueChange={(v) =>
                    setRoles((prev) => [
                      ...prev.filter((r) => r.mailbox_id !== box.id),
                      {
                        mailbox_id: box.id,
                        role: v === 'none' ? null : (v as MailboxRole),
                        restrict_to_folders: false,
                        folder_ids: [],
                      },
                    ])
                  }
                  className="grid gap-2 sm:grid-cols-2"
                >
                  {['none', 'viewer', 'editor', 'supervisor', 'mailbox_admin'].map((role) => (
                    <div key={role} className="flex min-h-11 items-center gap-2">
                      <RadioGroupItem id={box.id + '-' + role} value={role} />
                      <Label htmlFor={box.id + '-' + role}>
                        {role === 'none' ? 'Sem acesso' : ROLE_LABELS[role as MailboxRole]}
                      </Label>
                    </div>
                  ))}
                </RadioGroup>
                {userId && (role === 'editor' || role === 'viewer') && (
                  <FolderAccessPicker
                    platformTenantId={platformTenantId}
                    mailboxId={box.id}
                    value={current ?? { restrict_to_folders: false, folder_ids: [] }}
                    onChange={(access) =>
                      setRoles((prev) =>
                        prev.map((r) => (r.mailbox_id === box.id ? { ...r, ...access } : r)),
                      )
                    }
                  />
                )}
              </fieldset>
            );
          })}
        </div>
      )}
    >
      {customActor ? (
        <p className="text-sm text-muted-foreground">
          O convite será enviado automaticamente pela caixa padrão da empresa. Escolha um perfil com
          permissões iguais ou inferiores às suas.
        </p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            O acesso às caixas é definido abaixo, inclusive para administradores e proprietários.
          </p>
          <p className="text-xs text-muted-foreground">
            Somente leitura: ler. Editor: ler, responder, criar notas e assumir conversas. Admin da
            caixa: inclui organização, regras, atribuição e dashboard.
          </p>
        </>
      )}
    </SchemaForm>
  );
}
