/** Only routes explicitly published here can be granted to an integration key. */
export const integrationApiRoutes = [
  {
    permission: 'notifications:read',
    name: 'Consultar notificações de e-mails',
    description: 'Contagens de mensagens não lidas e conversas pendentes dos usuários autorizados.',
    method: 'GET',
    path: '/api/integrations/notifications',
  },
  {
    permission: 'messages:read',
    name: 'Consultar conteúdo de mensagens',
    description: 'Consulta completa e listagem incremental de mensagens das caixas autorizadas.',
    method: 'GET',
    path: '/api/integrations/messages',
  },
  {
    permission: 'messages:read',
    name: 'Consultar conteúdo de mensagens',
    description: 'Mensagens recebidas e enviadas de uma conversa autorizada.',
    method: 'GET',
    path: '/api/integrations/threads/:threadId',
  },
  {
    permission: 'attachments:download',
    name: 'Baixar anexos de mensagens',
    description:
      'Download autenticado, sujeito às permissões da mensagem e à análise de segurança.',
    method: 'GET',
    path: '/api/integrations/messages/:messageId/attachments/:attachmentId',
  },
  {
    permission: 'contacts:write',
    name: 'Sincronizar contatos',
    description:
      'Cria, atualiza e desvincula contatos espelhados de um sistema externo, como o cadastro de clientes.',
    method: 'PUT',
    path: '/api/integrations/contacts/:source/:externalId',
  },
  {
    permission: 'contacts:write',
    name: 'Sincronizar contatos',
    description: 'Envio em lote de até 50 cadastros para a sincronização completa.',
    method: 'POST',
    path: '/api/integrations/contacts/:source',
  },
  {
    permission: 'contacts:write',
    name: 'Sincronizar contatos',
    description: 'Consulta o vínculo de um cadastro externo.',
    method: 'GET',
    path: '/api/integrations/contacts/:source/:externalId',
  },
  {
    permission: 'contacts:write',
    name: 'Sincronizar contatos',
    description:
      'Desvincula o contato quando o cadastro externo é excluído. O contato continua no APMail.',
    method: 'DELETE',
    path: '/api/integrations/contacts/:source/:externalId',
  },
] as const;
