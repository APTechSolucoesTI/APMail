# POP3, caixas locais e backups de e-mail

Entrega local de 07/10/2026, com correção de uploads em 09/10/2026. Requer migrations `0024_mail_archives_pop3.sql` e `0025_archive_chunk_upload.sql`, após as migrations anteriores, e API/web/worker da mesma versão. Commit e deploy pelo usuário.

## Tipos de caixa

- **IMAP e SMTP:** sincronização existente. Backups ficam em pastas locais separadas, preservadas durante a atualização das pastas IMAP.
- **POP3 e SMTP:** recebimento periódico por UIDL/LIST/RETR, testando POP3 e SMTP antes de salvar. Sem DELE: mensagens permanecem no provedor. Pastas, movimentos, exclusões e cópia de Enviados são locais; envio por SMTP, sem APPEND IMAP.
- **Arquivo local:** consulta/histórico alimentados por backups, sem credenciais ou conexão com provedor. Não envia mensagens; o usuário pode escolher outra caixa conectada como remetente. Acessos e cotas do APMail continuam aplicáveis.

Caixas conectadas podem alternar entre IMAP e POP3 na configuração. A troca testa o recebimento e o SMTP com a nova configuração antes de gravar, mantém o ID e reutiliza as pastas especiais existentes. Caixas de arquivo local mantêm seu protocolo. POP3 exige UIDL estável, credenciais criptografadas e TLS implícito ou STARTTLS.

## Caixas de transporte e mudança de provedor

A migration `0083_mailbox_transport.sql` permite configurar uma caixa POP3 como **Transporte**, com destino em outra caixa POP3 individual ou global da mesma empresa. O APMail entrega a mensagem internamente no destino e identifica o endereço de recebimento no cabeçalho. O destinatário atende usando as permissões e o remetente SMTP da caixa de destino. O histórico da origem permanece onde está.

Antes de trocar o provedor, guarde uma cópia protegida das configurações e credenciais anteriores, mantenha o servidor anterior acessível durante a conferência e valide o backup de e-mails por caixa. Configure e valide os destinos primeiro. Depois altere a conexão das caixas existentes mantendo os IDs e configure as caixas de transporte. Compare pastas e mensagens com o backup e importe as faltantes nas caixas originais. O POP3 consulta a caixa de entrada do provedor e as pastas antigas e os enviados dependem da cópia armazenada ou do backup. Para reverter a conexão, retire previamente os vínculos de transporte envolvidos e reaplique os parâmetros do provedor anterior.

POP3 e arquivos locais exibem **Não aplicável** para cota do provedor; não consultam capacidade de domínio. Cotas do APMail permanecem ativas. Totais de provedor da empresa consideram somente caixas IMAP com quota individual disponível.

## Importação

Desde a migration `0069_archive_order.sql`, novas importações permitem escolher **Original do arquivo / Outlook** (padrão) ou **Alfabética (A–Z)** antes do envio. A escolha e o manifesto de pastas ficam na tarefa e são mantidos nas retomadas. A posição é aplicada apenas às pastas criadas pela importação; pastas existentes mantêm sua ordem. Pastas vazias do PST/OST e entradas de diretório no ZIP também são preservadas quando há e-mails suportados no arquivo.

No PST/OST, a opção original usa a propriedade binária `PR_SORT_POSITION` (`0x30200102`) quando disponível por pasta; posições empatadas mantêm a sequência do arquivo. Sem essa propriedade, preserva a enumeração da hierarquia fornecida pelo libpff, que pode diferir da organização personalizada vista no Outlook. O importador não consegue recuperar preferências que não estejam gravadas no backup. ZIP segue a sequência das entradas. Importações antigas mantêm a enumeração anterior para conservar o significado de seu checkpoint.

Mensagens de novas importações entram como lidas para usuários atuais com acesso à pasta. O marcador usa a data da conversa importada, permitindo que recebimentos futuros voltem a aparecer como não lidos. Se o histórico se unir a uma conversa que já estava não lida, esse estado é preservado; duplicados e importações antigas não são marcados indiscriminadamente. A migration não altera mensagens, estados pessoais ou posições existentes.

Textos extraídos com caractere nulo (`0x00`) são normalizados antes de gravar no PostgreSQL: corpo, HTML, cabeçalhos, endereços, pastas e metadados de anexos. MIME original e arquivos binários permanecem intactos. Isso evita `invalid byte sequence for encoding "UTF8": 0x00` no meio de uma importação.

O botão **Retomar** aparece diretamente junto às importações com falha ou pausadas, preservando cursor, contadores, análise e origem. Não é necessário reenviar o PST. A origem só é removida após confirmar a conclusão no banco; falha na limpeza é repetida separadamente. Falha ao acessar a fila também permite tentar Retomar novamente.

O envio pertence à sessão do APMail: fechar o modal, trocar a aba de configuração ou navegar para outra tela não o interrompe. Um indicador global permite acompanhar o envio. Até o recebimento completo, mantenha o APMail aberto; após entrar na fila, o worker continua mesmo com o navegador fechado. Se o navegador fechar durante o envio, selecionar o mesmo arquivo retoma os blocos confirmados.

Validação desta correção: 96 testes TypeScript/JavaScript, 11 regressões Python e 19 integrações com PostgreSQL/Redis locais. Inclui falhas repetidas na segunda mensagem, falha da fila, falha na limpeza, NUL em corpos/cabeçalhos/metadados e preservação binária de MIME/anexos. No navegador local, Retomar concluiu uma tarefa parcialmente gravada e um envio de 32 MiB terminou após fechar o painel e navegar para outra tela. Revisão em 1440×900, 768×1024 e 390×844, temas claro/escuro; lint, typecheck e build aprovados. Nenhuma migration ou dependência nova. A retomada da tarefa real em produção depende do deploy de API/web/worker pelo usuário; não cancelar nem reenviar essa tarefa.

No cadastro e em **Configurações → Caixas de e-mail → caixa → Importação e backup**, para proprietário/admin da empresa. Superadmin gerencia configuração/cotas sem acessar conteúdos ou backups.

| Entrada   | Tratamento                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------ |
| PST / OST | libpff/pypff: reconstrução de MIME, pastas, cabeçalhos disponíveis, texto/HTML e anexos, incluindo CID |
| MBOX      | Mensagens sequenciais, com separadores e escape mboxrd                                                 |
| EML       | Mensagem MIME preservada                                                                               |
| EMLX      | MIME após o cabeçalho de tamanho; plist não importado                                                  |
| ZIP       | EML/EMLX/MBOX e suas pastas internas; outros arquivos ignorados                                        |

Somente e-mails, sem contatos/calendários/tarefas. Arquivos corrompidos, criptografados ou variantes PST/OST não suportadas podem falhar com diagnóstico na listagem. Extensão e assinatura são conferidas. ZIP recusa caminhos inválidos, links, senha, mais de 100.000 entradas ou expansão acima de 20 GiB.

**Destino das pastas:** importar diretamente em uma caixa POP3/IMAP integra Entrada, Enviados, Rascunhos, Lixeira e Spam às respectivas pastas da caixa. Os invólucros conhecidos do Outlook são removidos; subpastas permanecem sob a pasta correspondente e pastas personalizadas da raiz continuam na raiz. EML/EMLX/MBOX avulsos entram na Entrada. Pastas existentes são reutilizadas. Em caixa local separada, o histórico continua isolado sob Importados. O conteúdo importado mantém origem `archive`; não é enviado nem apagado no provedor.

`reorganizeArchiveFolders` permite corrigir a estrutura legada em transação, sob o bloqueio da caixa, após concluir importações e ações pendentes. A operação conserva IDs das pastas personalizadas quando possível, mensagens, arquivos e identidades de deduplicação; pastas antigas unidas ficam apenas desativadas. A união é bloqueada quando ampliaria permissões restritas. Fazer backup dos vínculos antes da operação e verificar contagens após o commit. Não há nova migration.

O leitor preserva como texto identificadores `Message-ID` malformados que causam `IndexError` no parser do Python 3.11, evitando interromper a análise inteira por esse cabeçalho. A correção exige reconstruir/publicar a imagem do worker; depois, basta **Retomar**, sem reenviar o PST.

Anexos do tipo `message/*`, incluindo relatórios de entrega (`message/delivery-status`) e e-mails anexados (`message/rfc822`), são reconstruídos como MIME estruturado. Isso corrige a interrupção da análise de PSTs válidos ao serializar um relatório de entrega como bytes comuns. Os blocos do relatório, a mensagem anexada, nomes de arquivos e CID são preservados; limites, cotas e checkpoints continuam aplicáveis. O nome do anexo também usa as propriedades MAPI quando o pypff do Debian não oferece `long_filename`.

Registros `ATTACH_NONE` do Outlook são marcadores sem conteúdo, não arquivos: o leitor não tenta abrir um stream inexistente. Apenas as propriedades MAPI necessárias são decodificadas. Texto de metadados com UTF-16 inválido é recuperado com caracteres de substituição, preservando a parte legível e permitindo importar o corpo e os anexos disponíveis.

Validação local em 13/10/2026: leitura e reconstrução MIME completas de `josealmir_antigo.pst` (8,59 GiB, 14.419 e-mails) e do PST da Annia (7,52 GiB, 55.588 e-mails), com pypff 20260926 no Windows. As seis mensagens selecionadas nos pontos de falha foram gravadas pela API/worker em uma caixa POP3 isolada, com MIME persistido e reimportação sem duplicação. Passaram 11 regressões Python (3.11 e 3.12), 92 testes existentes, 15 integrações de importação, lint, typecheck e build. Os PSTs completos foram validados no leitor; a gravação integral deles em produção depende do deploy pelo usuário. Esta correção não exige nova migration nem mudança de dependências do worker.

Limites: **20 GiB por arquivo e 50 MiB por mensagem**. O navegador envia blocos de até **4 MiB**, com checkpoint de bytes confirmado no banco e contabilidade física por empresa/caixa. Não cria uma segunda cópia integral nem carrega o backup inteiro em memória. Respostas perdidas são resolvidas consultando o checkpoint; falhas temporárias têm até três tentativas. Interromper o envio preserva os blocos recebidos. Selecionar novamente o mesmo arquivo (nome, tamanho e SHA-256 dos primeiros/últimos 64 KiB) permite continuar, inclusive após recarregar a página. A mesma amostra é verificada no servidor ao concluir; trata-se de identificação para retomada, não de hash integral do backup. Cancelar a importação remove a origem parcial/completa. Upload abandonado expira após 36 horas sem atividade. API bloqueia ordem/tamanho incorretos e não inicia o worker antes de receber o arquivo completo.

Processamento sequencial. Subprocesso PST/OST sem shell, com limite de 30 minutos **sem produzir uma mensagem**, renovado a cada mensagem; não limita a duração total de um arquivo grande. A leitura do stdout acompanha o consumo pelo worker, com limite por linha/mensagem: não drena o conversor para uma fila crescente em memória quando o banco estiver mais lento. A montagem de linhas usa segmentos, sem copiar repetidamente todo o prefixo acumulado.

Após receber o arquivo inteiro, uma primeira leitura calcula a quantidade de mensagens e o tamanho real do MIME extraído/construído, sem gravar uma cópia descompactada no volume. A tela diferencia **Envio incompleto → Na fila → Analisando arquivo → Importando → Concluída/Pausada/Falha**, mostra os bytes recebidos, contagem durante a análise e progresso de processamento após conhecer o total. A análise exige uma leitura adicional do arquivo; em PST/OST, executa o conversor uma vez para analisar e outra para importar. Retomadas de processamento aproveitam a análise concluída.

**Arquivo original** é o contêiner recebido. **Mensagens extraídas** soma MIME, inclusive duplicados; não é uma promessa de consumo final nem reserva de quota. **Adicionado ao APMail** soma o crescimento real confirmado nas transações das mensagens, sob o bloqueio da empresa: MIME, corpos, anexos e metadados das mensagens/conversas. Exclui o arquivo original, os cadastros de pastas e a auditoria; esses dados também entram no consumo completo das barras. É um total histórico das mensagens importadas, sem recalcular exclusões posteriores. As barras mostram o consumo atual completo da caixa e empresa, incluindo a origem até a conclusão/cancelamento. Não é possível deduzir o tamanho extraído do PST apenas pelo tamanho do arquivo; só fica conhecido após sua análise. Os contadores não adicionam cobrança lógica e podem atualizar com a cota cheia.

**Gerenciar armazenamento**, na listagem de caixas e na importação, abre **Configurações → Empresa → Distribuição entre caixas**. O admin/proprietário escolhe distribuição automática ou personalizada em %, GB, GiB, MB e demais unidades. A plataforma define o limite da empresa; a soma das caixas não pode ultrapassá-lo.

Prévia no servidor compara bytes com o restante da **empresa e da caixa**. Exceder qualquer cota bloqueia; projeção a partir de 90% mostra aviso. Criação, upload real e ingestão revalidam capacidade sob bloqueio transacional; tamanho recebido deve coincidir com o declarado.

Origem ocupa espaço até concluir; MIME/corpos/anexos/metadados convertidos também consomem capacidade. Arquivo que cabe pode pausar ao expandir. **Cursor confirmado na mesma transação que grava a mensagem**, sem pular registros após falha/crash. Fonte preservada até retomar/cancelar. Ampliação/redistribuição disponibiliza retomada, também acionável na interface. Agendador recupera trabalhos que ficaram sem execução.

Duplicados: hash MIME na mesma caixa e, quando disponível, Message-ID contra mensagens ativas. Não deduplica entre empresas/caixas distintas. Histórico segue a janela de filas de 0–90 dias; 0 mantém histórico sem fila. POP3 classifica normalmente mensagens recebidas após concluir sua primeira sincronização.

## Backup e liberação de espaço

Exportação: **PST — Outlook**, **MBOX** ou **EML em ZIP**, incluindo mensagens e anexos disponíveis. MBOX/ZIP continuam por stream sem arquivo permanente no volume. ZIP conserva caminhos de pastas; MBOX reúne mensagens em um único arquivo. API aceita `folder_id` opcional. Por padrão não inclui excluídas; `include_deleted=true`, usado no backup anterior à exclusão da caixa, inclui mensagens excluídas cujo conteúdo ainda existe. Conteúdo já eliminado não pode ser recuperado pelo backup. A exportação não exclui conteúdo automaticamente.

### PST nativo

Em **Exportar backup**, selecione **PST — Outlook → Gerar PST**. A tarefa persistida entra na fila do servidor; fechar o painel, navegador ou computador do usuário não interrompe a geração. A lista **Backups PST** mostra progresso, falha com **Tentar novamente**, cancelamento e download autenticado. Apenas uma geração por caixa pode ficar ativa. Cada download fica disponível por **24 horas** após concluir; a manutenção remove arquivos expirados. Cancelar/descartar afeta somente os arquivos temporários dessa exportação.

O worker prepara um MBOX por pasta com checkpoint por mensagem na mesma transação dos bytes confirmados. Após uma falha, a retomada aproveita as mensagens preparadas e reconstrói o PST incompleto. Reinício inesperado do worker é recuperado pelo agendador. Mensagens posteriores à solicitação não entram nesse backup; o conteúdo disponível na retomada é respeitado. Arquivos temporários, fontes e PST entram na cota da empresa/caixa. A admissão estima até três vezes o tamanho das mensagens mais 4 MiB; o crescimento real também é verificado. Libere/amplie a cota e retome se faltar espaço.

A escrita usa o [CLI ContinuMail](https://github.com/ContinuMail/continumail-converter) com fonte/commit/hash fixados, compilado em .NET 8 e incluído na imagem do worker. [Configuração e licenças](../tools/pst-export/UPSTREAM.md). O PST conserva hierarquia de pastas, inclusive vazias, endereços, datas, textos, HTML e anexos/CID disponíveis. Usa os corpos normalizados do banco para evitar corte de texto em caracteres NUL de arquivos antigos; anexos binários mantêm os bytes. Relatórios MIME estruturados podem normalizar finais de linha. Não exporta contatos, calendários ou tarefas. Backups grandes são divididos em PSTs de aproximadamente **40 GiB**; baixe todas as partes. A geração só libera download se a contagem final coincidir com as mensagens preparadas, sem registros ignorados nem avisos de conversão. Trinta minutos sem evento do gerador encerram a tentativa, preservando as fontes para retomada.

Rotas: `GET/POST /api/mailboxes/:id/archive-exports`, `POST .../:taskId/resume`, `POST .../:taskId/cancel` e `GET .../:taskId/files/:fileId`. Exigem proprietário/admin com leitura da caixa; revalidam empresa, caixa, arquivo, estado e validade. Caminhos internos não são expostos. Download suporta HTTP Range para continuação pelo cliente.

**OST não é oferecido como formato de backup.** MBOX e ZIP/EML continuam disponíveis e podem ser reimportados diretamente. O conversor de leitura [libpff](https://github.com/libyal/libpff) permanece responsável pela importação PST/OST; o exportador PST é independente. ZIP/MBOX nunca recebem extensão PST/OST.

POP3 e EML/EMLX/MBOX preservam MIME disponível. PST/OST e mensagens IMAP antigas são reconstruídos com corpos/anexos armazenados. Conteúdo que não foi armazenado no APMail não é recuperado do provedor pela exportação. Conferir o download antes de excluir.

**Liberar conteúdo de e-mails já excluídos** exige confirmação e remove corpos/MIME/anexos de até 1.000 cópias POP3/locais/importadas por operação. Preserva anexos usados por rascunhos/envios, mensagens ativas e identificadores mínimos/chaves de origem que impedem novo download pelo POP3. Não limpa remotamente o IMAP.

Remoção física pendente conserva bytes contabilizados e é repetida pela manutenção. Cancelar conserva mensagens já gravadas e remove a origem. Uploads são encerrados após 36 horas **sem novos blocos confirmados**, usando `updated_at`, em vez de limitar a idade total de um envio ativo. A limpeza revalida atividade/estado com o mesmo bloqueio transacional do uploader; não apaga o arquivo de um envio retomado entre a seleção e a remoção. Importações pausadas/falhas com origem recebida ficam disponíveis para retomar/cancelar.

### Excluir caixas e remover usuários

Em **Configurações → Caixas de e-mail → Mais ações → Excluir caixa e conteúdos**: primeira etapa explica o alcance e oferece MBOX/ZIP com todo o conteúdo local ainda disponível; segunda exige digitar o endereço exato e confirmar que conferiu o backup ou decidiu prosseguir sem ele. Nenhuma exclusão ocorre ao baixar o backup. O navegador não consegue comprovar que o usuário terminou/conferiu seu download: a confirmação é explícita.

A API exige admin/proprietário, confirmação e endereço correto. Bloqueia envios em andamento e anexos da caixa usados em envios de outras caixas. Após a solicitação, remove acesso/credenciais, cancela envios pendentes/importações e redistribui cotas automáticas. A manutenção aguarda o bloqueio da caixa e apaga mensagens, anexos, MIME, pastas, rascunhos/envios, regras, fontes de importação e arquivos atribuídos à caixa. Não apaga dados IMAP/POP3 no provedor nem contatos/etiquetas/arquivos de outras caixas. A caixa fica como identificação de auditoria, sem conteúdo recuperável; registros de auditoria e identificadores do catálogo permanecem. Falhas de remoção mantêm os bytes cobrados e a solicitação visível na listagem, com novas tentativas pelo agendador. Uma solicitação concluída desaparece dessa lista.

Em **Configurações → Equipe e acessos**, a lixeira oferece **Remover da empresa**. Remove da listagem e revoga os acessos àquela tenância; preserva conta, autoria, contatos privados e acessos a outras empresas. Vínculo fica `removed` para preservar integridade do histórico, sem acesso; novo convite permite retorno, apenas com as novas permissões escolhidas. Não permite remover a si mesmo nem, para admin comum, um proprietário. O último proprietário ativo continua protegido pelo banco.

## Armazenamento, acesso e publicação

- Origens: `mail-imports/<tenant>/<mailbox>/<import-id>.<ext>`.
- MIME: `mail-raw/<tenant>/<mailbox>/<message-id>.eml`.
- Anexos: `attachments/<tenant>/<mailbox>/<message-id>/<attachment-id>`.
- PST/fontes temporárias: `mail-exports/<tenant>/<mailbox>/<export-id>/`.
- Catálogo/referências/consumo incluem bytes físicos e payload lógico, na empresa/caixa proprietária. Caminhos internos não aparecem na listagem.
- Permissão atual e isolamento são verificados no servidor. Leitura de mensagens/anexos respeita conversa/pasta. Auditoria registra criação, conclusão, exportação, cancelamento e limpeza; logs não recebem conteúdo/credenciais.

Dockerfile do worker usa Debian Bookworm em build/runtime, instala [python3-pypff](https://packages.debian.org/bookworm/python/python3-pypff), inclui `apps/worker/scripts/read-pff.py` e compila/embute o gerador PST com runtime .NET 8. Fora do Docker, instalar Python 3/pypff e publicar o CLI indicado em `tools/pst-export/UPSTREAM.md`; configure `PST_EXPORT_COMMAND` e `PST_EXPORT_DLL`.

`pnpm test` inclui os testes de regressão do reconstrutor MIME em Python. Requer `python3` no PATH; os testes unitários não exigem instalar pypff. Para executar somente esses casos: `pnpm --filter @apmail/worker test:pff`.

Nginx aceita PATCH em blocos e mantém POST por stream para clientes internos/anteriores (20 GiB, timeout de uma hora, sem buffering na rota específica). O fluxo do navegador evita enviar um arquivo inteiro acima dos limites por requisição de proxies como [Cloudflare](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/). Exportação sem buffering e timeout ampliado. API e worker precisam do mesmo volume de armazenamento. Aplicar as migrations 0025–0028 junto da nova API/web/worker, sem reset. Importações antigas concluídas/na fila recebem checkpoint completo; envios antigos que não chegaram ao servidor podem ser cancelados e iniciados novamente. Métricas de processamento de importações antigas não são reconstruídas retroativamente; aparecem após a análise/retomada compatível.

Para o exportador PST, aplicar também **0029_pst_exports.sql**, que adiciona tarefas, arquivos, índices de isolamento/atividade e referências de armazenamento, sem alterar mensagens existentes. Atualizar **API, web e worker** juntos. O Dokploy compila o gerador dentro da imagem; não é necessário Outlook no servidor. Em QA, o teste de integração nativo exige `PST_EXPORT_COMMAND_TEST` e `PST_EXPORT_DLL_TEST` apontando para o CLI publicado, além de `DATABASE_URL_TEST`, `REDIS_URL_TEST` e Python/pypff. Sem essas duas variáveis do gerador, esse caso nativo fica explicitamente ignorado.

## Busca global

Deduplicação por categoria/ID no servidor e cliente. Homônimos com IDs diferentes continuam separados. Cliques passam pathname/query separadamente ao Router, preservando pasta, conversa, fila, busca e rascunho. Destinos externos são recusados; telas de destino revalidam autorização.
