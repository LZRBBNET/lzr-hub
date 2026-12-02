import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, primaryKey, serial, text, uniqueIndex } from "drizzle-orm/pg-core";

const auditColumns = { createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull() };
export const customers = pgTable("customers", { id:text("id").primaryKey(), externalId:text("external_id").notNull().unique(), maskedDocument:text("masked_document").notNull(), name:text("name").notNull(), city:text("city").notNull(), neighborhood:text("neighborhood").notNull(), ...auditColumns });
export const networkIncidents = pgTable("network_incidents", { id:text("id").primaryKey(), title:text("title").notNull(), severity:text("severity").notNull(), status:text("status").notNull(), city:text("city").notNull(), neighborhood:text("neighborhood").notNull(), equipment:text("equipment"), affectedCustomers:integer("affected_customers").notNull().default(0), startedAt:text("started_at").notNull(), endedAt:text("ended_at"),
  /** `outage` (massiva) ou `maintenance` (manutenção programada, com janela). Define o aviso que sai aos clientes do bairro. */
  kind:text("kind").notNull().default("outage"), scheduledStart:text("scheduled_start"), scheduledEnd:text("scheduled_end"), ...auditColumns });
/**
 * Alerta de rede real, ingerido do grupo do Telegram onde o monitoramento
 * (fonte exata ainda não confirmada) posta queda e normalização. `equipment`
 * fica com o código bruto do nome do equipamento — CDB, ARYB, SUP, POV, ESC
 * parecem indicar local, mas decodificar sem confirmação seria inventar
 * geografia. `correlationKey` casa o par queda/normalização (por id do evento
 * quando existe, senão por equipamento+descrição) — sem duplicar a linha, um
 * update fecha o alerta já aberto. `rawText` nunca é descartado, mesmo quando
 * o formato não é reconhecido (`parsed:false`): perder o alerta caído por não
 * bater com a regex é pior do que mostrá-lo cru.
 */
export const networkAlerts = pgTable("network_alerts", {
  id: text("id").primaryKey(),
  source: text("source").notNull(),
  kind: text("kind").notNull(),
  equipment: text("equipment").notNull(),
  description: text("description"),
  status: text("status").notNull(),
  externalEventId: text("external_event_id"),
  correlationKey: text("correlation_key").notNull(),
  startedAt: text("started_at").notNull(),
  resolvedAt: text("resolved_at"),
  rawText: text("raw_text").notNull(),
  parsed: boolean("parsed").notNull().default(true),
  ...auditColumns,
}, (table) => ({
  byCorrelation: index("network_alerts_correlation_idx").on(table.correlationKey),
}));
/**
 * Ledger de aviso de massiva: uma linha por massiva+cliente+tipo (abertura ou
 * normalização). A unicidade é o que garante que ninguém recebe o mesmo aviso
 * duas vezes — mesma lógica do ledger da régua de cobrança, restrição do banco
 * em vez de promessa da lógica de cima.
 */
export const massNoticeDispatches = pgTable("mass_notice_dispatches", {
  id: text("id").primaryKey(),
  incidentId: text("incident_id").notNull(),
  customerId: text("customer_id").notNull(),
  kind: text("kind").notNull(),
  status: text("status").notNull(),
  correlationId: text("correlation_id").notNull(),
  ...auditColumns,
}, (table) => ({
  onceByKind: uniqueIndex("mass_notice_dispatches_once").on(table.incidentId, table.customerId, table.kind),
}));
/**
 * Ledger de escrita no IXC (issue #20). Uma linha por tentativa, não só por
 * sucesso: "blocked" (política ou fase recusou) e "failed" (IXC respondeu erro)
 * ficam registrados do mesmo jeito que "success" — é a trilha de auditoria que
 * a issue exige, e ela precisa existir mesmo enquanto nada é escrito de
 * verdade. Único por (operation, idempotencyKey): reenviar a mesma chave
 * nunca dispara duas vezes.
 */
export const ixcWriteOperations = pgTable("ixc_write_operations", {
  id: text("id").primaryKey(),
  operation: text("operation").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  customerId: text("customer_id").notNull(),
  invoiceId: text("invoice_id"),
  status: text("status").notNull(),
  requestedBy: text("requested_by").notNull(),
  detail: text("detail"),
  correlationId: text("correlation_id").notNull(),
  ...auditColumns,
}, (table) => ({
  onceByKey: uniqueIndex("ixc_write_operations_idempotency").on(table.operation, table.idempotencyKey),
}));
/**
 * Promessa de pagamento (issue #16). Registrada no HUB, nunca no IXC — a
 * issue é explícita: "para gerar negociação DENTRO do IXC depende do épico de
 * escrita, até lá a IA registra a promessa só no HUB". `status` começa
 * "pending" e só muda quando alguém consulta contra a fatura real: "fulfilled"
 * se a fatura fechou, "broken" se a data passou e a fatura segue aberta.
 */
export const paymentPromises = pgTable("payment_promises", {
  id: text("id").primaryKey(),
  invoiceId: text("invoice_id").notNull(),
  customerId: text("customer_id").notNull(),
  promisedFor: text("promised_for").notNull(),
  status: text("status").notNull(),
  registeredBy: text("registered_by").notNull(),
  correlationId: text("correlation_id").notNull(),
  ...auditColumns,
});
/**
 * Chat interno entre a equipe (issue #10). Existe para o atendente tirar dúvida
 * com o técnico sem sair da tela e sem usar WhatsApp pessoal — e para essa
 * conversa ficar registrada junto do atendimento, em vez de sumir.
 *
 * `linkedConversationId` é opcional e guarda o `externalConversationId` do
 * atendimento discutido, quando houver. Fica solto de propósito: uma conversa
 * interna pode ser sobre um cliente, sobre um problema de rede, ou sobre nada
 * em particular.
 */
export const internalThreads = pgTable("internal_threads", {
  id: text("id").primaryKey(),
  subject: text("subject").notNull(),
  linkedConversationId: text("linked_conversation_id"),
  createdBy: text("created_by").notNull(),
  lastMessageAt: text("last_message_at").notNull(),
  ...auditColumns,
});
/**
 * Quem participa de cada conversa. É a tabela que faz o RBAC valer: quem não
 * tem linha aqui não lê a conversa, e a consulta parte daqui — nunca da lista
 * de conversas filtrada depois.
 */
export const internalParticipants = pgTable("internal_participants", {
  threadId: text("thread_id").notNull(),
  userId: text("user_id").notNull(),
  /** Última leitura, para marcar mensagem nova sem precisar de outra tabela. */
  lastReadAt: text("last_read_at"),
  ...auditColumns,
}, (table) => ({
  once: uniqueIndex("internal_participants_once").on(table.threadId, table.userId),
  byUser: index("internal_participants_user_idx").on(table.userId),
}));
export const internalMessages = pgTable("internal_messages", {
  id: text("id").primaryKey(),
  threadId: text("thread_id").notNull(),
  authorId: text("author_id").notNull(),
  body: text("body").notNull(),
  ...auditColumns,
}, (table) => ({
  byThread: index("internal_messages_thread_idx").on(table.threadId, table.createdAt),
}));
export const collectionRules = pgTable("collection_rules", { id:text("id").primaryKey(), name:text("name").notNull(), status:text("status").notNull(), version:integer("version").notNull().default(1), authorId:text("author_id").notNull(), ...auditColumns });
export const collectionRuleSteps = pgTable("collection_rule_steps", { id:text("id").primaryKey(), ruleId:text("rule_id").notNull(), offsetDays:integer("offset_days").notNull(), channel:text("channel").notNull(), templateId:text("template_id").notNull(), attempts:integer("attempts").notNull().default(1), active:boolean("active").notNull().default(true), ...auditColumns });
/**
 * Ledger de disparo da régua: uma linha por fatura+etapa+data. A unicidade
 * (invoiceId, stepId, scheduledFor) é o que garante "zero duplicidade de
 * cobrança" — não como promessa da lógica de cima, mas como restrição do
 * banco. Rodar o disparo do dia duas vezes por engano não duplica nada.
 */
export const collectionDispatches = pgTable("collection_dispatches", {
  id: text("id").primaryKey(),
  invoiceId: text("invoice_id").notNull(),
  customerId: text("customer_id").notNull(),
  ruleId: text("rule_id").notNull(),
  stepId: text("step_id").notNull(),
  scheduledFor: text("scheduled_for").notNull(),
  status: text("status").notNull(),
  channel: text("channel").notNull(),
  correlationId: text("correlation_id").notNull(),
  ...auditColumns,
}, (table) => ({
  onceByStep: uniqueIndex("collection_dispatches_once").on(table.invoiceId, table.stepId, table.scheduledFor),
}));
export const collectionCampaigns = pgTable("collection_campaigns", { id:text("id").primaryKey(), name:text("name").notNull(), segment:text("segment").notNull(), status:text("status").notNull(), audience:integer("audience").notNull().default(0), recoveredCents:integer("recovered_cents").notNull().default(0), ...auditColumns });
/**
 * Lead do funil comercial (issue #17). A tabela existia desde o início e nunca
 * recebeu uma linha; as colunas abaixo de `ownerId` foram acrescentadas quando
 * o CRM passou a existir de verdade.
 *
 * `contactKey` é o identificador da conversa que originou o lead (o número do
 * WhatsApp, hoje). Ele é **único**: o mesmo contato escrevendo dez vezes é um
 * lead só, e a unicidade fica no banco porque checar na aplicação é o tipo de
 * trava que falha na décima corrida simultânea.
 *
 * `maskedPhone` guarda o número já mascarado para exibição; a chave crua fica
 * em `contactKey` porque é ela que precisa casar exatamente.
 */
export const leads = pgTable("leads", {
  id:text("id").primaryKey(), name:text("name").notNull(), maskedPhone:text("masked_phone").notNull(),
  city:text("city").notNull(), neighborhood:text("neighborhood").notNull(), source:text("source").notNull(),
  stage:text("stage").notNull(), score:integer("score").notNull().default(0), ownerId:text("owner_id"),
  contactKey:text("contact_key"),
  note:text("note"),
  /** Quando saiu do funil, ganhando ou perdendo. Null enquanto está em andamento. */
  closedAt:text("closed_at"),
  /** Preenchido só quando o lead é perdido — ganhar não pede justificativa. */
  lostReason:text("lost_reason"),
  /** Cadastro criado no IXC a partir deste lead. Preenchido, impede um segundo cadastro do mesmo. */
  ixcCustomerId:text("ixc_customer_id"),
  ...auditColumns,
}, (table) => [uniqueIndex("leads_contact_key_idx").on(table.contactKey)]);

/**
 * O que aconteceu com o lead: mudança de etapa, contato feito, proposta enviada.
 *
 * Existe por dois motivos. O primeiro é o cartão do lead mostrar história em vez
 * de só um estado. O segundo é **medir ciclo de venda**: sem a data em que o
 * lead entrou em cada etapa, "tempo médio até fechar" não tem como ser
 * calculado, e foi exatamente o que a tela dizia que não sabia responder.
 */
export const leadActivities = pgTable("lead_activities", {
  id:text("id").primaryKey(),
  leadId:text("lead_id").notNull(),
  /** `stage_change` | `contact` | `note` */
  kind:text("kind").notNull(),
  fromStage:text("from_stage"),
  toStage:text("to_stage"),
  detail:text("detail").notNull(),
  actorId:text("actor_id").notNull(),
  createdAt:text("created_at").notNull(),
}, (table) => [index("lead_activities_lead_idx").on(table.leadId, table.createdAt)]);
/**
 * Meta comercial do mês. Uma linha por competência (`2026-08`), da empresa
 * inteira — não por equipe: atribuir contrato a vendedor exigiria um campo do
 * IXC que ainda não foi confirmado, e meta por equipe calculada em cima de
 * atribuição inventada não mede nada.
 *
 * O **realizado** não mora aqui: vem do IXC no momento da consulta. Guardar o
 * realizado seria guardar uma cópia que envelhece.
 */
export const salesGoals = pgTable("sales_goals", {
  id: text("id").primaryKey(),
  /** Competência no formato `AAAA-MM`. */
  period: text("period").notNull(),
  targetContracts: integer("target_contracts").notNull(),
  /** Opcional: nem toda operação define meta de receita, só de volume. */
  targetRevenueCents: integer("target_revenue_cents"),
  note: text("note"),
  createdBy: text("created_by").notNull(),
  ...auditColumns,
}, (table) => [uniqueIndex("sales_goals_period_idx").on(table.period)]);

/**
 * Equipe de atendimento e a fila que ela recebe.
 *
 * `queue` é a fila de transbordo para onde a conversa vai quando a IA passa
 * para humano — precisa casar com o motivo registrado em `conversation_outcomes`.
 */
export const teams = pgTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  queue: text("queue").notNull(),
  description: text("description"),
  active: boolean("active").notNull().default(true),
  /**
   * Motivos de transbordo que a equipe assume, validados contra `HANDOFF_REASONS`.
   * É o que liga a equipe a dado medido: sem isso a tela não teria como dizer
   * quantos atendimentos caíram nela.
   */
  handoffReasons: jsonb("handoff_reasons").notNull().default([]),
  ...auditColumns,
}, (table) => [uniqueIndex("teams_name_idx").on(table.name)]);

/** Vínculo de pessoa com equipe. Uma pessoa pode estar em mais de uma. */
export const teamMembers = pgTable("team_members", {
  id: text("id").primaryKey(),
  teamId: text("team_id").notNull(),
  userId: text("user_id").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [uniqueIndex("team_members_pair_idx").on(table.teamId, table.userId), index("team_members_user_idx").on(table.userId)]);

export const knowledgeDocuments = pgTable("knowledge_documents", { id:text("id").primaryKey(), title:text("title").notNull(), category:text("category").notNull(), content:text("content").notNull(), status:text("status").notNull(), version:integer("version").notNull().default(1), metadata:jsonb("metadata"), validUntil:text("valid_until"), ...auditColumns });
export const auditEvents = pgTable("audit_events", { id:text("id").primaryKey(), actorId:text("actor_id").notNull(), role:text("role").notNull(), action:text("action").notNull(), entity:text("entity").notNull(), beforeMasked:text("before_masked"), afterMasked:text("after_masked"), reason:text("reason").notNull(), correlationId:text("correlation_id").notNull(), result:text("result").notNull(), origin:text("origin").notNull(), createdAt:text("created_at").notNull() });

export const integrationCache = pgTable("integration_cache", {
  cacheKey: text("cache_key").primaryKey(),
  provider: text("provider").notNull(),
  subjectId: text("subject_id").notNull(),
  payloadMasked: jsonb("payload_masked").notNull(),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [index("integration_cache_subject_idx").on(table.provider, table.subjectId), index("integration_cache_expiry_idx").on(table.expiresAt)]);

export const syncJobs = pgTable("sync_jobs", {
  id: text("id").primaryKey(),
  jobType: text("job_type").notNull(),
  subjectId: text("subject_id").notNull(),
  status: text("status").notNull(),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(2),
  correlationId: text("correlation_id").notNull(),
  errorCode: text("error_code"),
  scheduledAt: text("scheduled_at").notNull(),
  finishedAt: text("finished_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [uniqueIndex("sync_jobs_dedupe_idx").on(table.jobType, table.subjectId, table.scheduledAt), index("sync_jobs_status_idx").on(table.status, table.scheduledAt)]);

/**
 * Auditoria de contratos: um resultado por contrato novo do IXC, conferindo o
 * cadastro do cliente (celular/WhatsApp, e-mail, número do endereço).
 *
 * `first_issues` guarda o que estava errado **na primeira conferência** e não
 * muda mais — é o fato de auditoria ("o contrato nasceu sem e-mail"). `issues`
 * é o estado de agora, refeito a cada nova conferência; quando esvazia, o
 * status vira `resolved`. Nenhum telefone ou e-mail é copiado para cá: só se o
 * campo serve ou não, e o valor do Número quando ele está fora do padrão.
 */
export const contractAudits = pgTable("contract_audits", {
  contractId: text("contract_id").primaryKey(),
  customerId: text("customer_id").notNull(),
  customerName: text("customer_name"),
  plan: text("plan"),
  contractStatus: text("contract_status"),
  contractCreatedAt: text("contract_created_at"),
  sellerId: text("seller_id"),
  /**
   * Quem inseriu o contrato no IXC, pelo log de alterações (`ixc_logs`) — o nome
   * do usuário como o IXC o mostra. Não é o vendedor: medido na base real, o
   * vendedor creditado e quem digitou nem sempre são a mesma pessoa.
   */
  createdBy: text("created_by"),
  /**
   * Quando o log foi consultado. Separa "ainda não procurado" (nulo) de
   * "procurado e o log não tem a inserção" (preenchido, com `created_by` nulo).
   */
  creatorCheckedAt: text("creator_checked_at"),
  /** `ok`, `pending`, `resolved` ou `unverified` (cadastro não encontrado). */
  status: text("status").notNull(),
  issues: jsonb("issues").notNull(),
  firstIssues: jsonb("first_issues").notNull(),
  detail: text("detail"),
  checks: integer("checks").notNull().default(1),
  firstCheckedAt: text("first_checked_at").notNull(),
  lastCheckedAt: text("last_checked_at").notNull(),
  resolvedAt: text("resolved_at"),
}, (table) => [index("contract_audits_status_idx").on(table.status, table.lastCheckedAt)]);

/** Cada passada da auditoria: quando, quem disparou, o que conferiu e por que parou. */
export const contractAuditRuns = pgTable("contract_audit_runs", {
  id: text("id").primaryKey(),
  trigger: text("trigger").notNull(),
  actor: text("actor"),
  startedAt: text("started_at").notNull(),
  finishedAt: text("finished_at"),
  newChecked: integer("new_checked").notNull().default(0),
  rechecked: integer("rechecked").notNull().default(0),
  resolved: integer("resolved").notNull().default(0),
  stoppedReason: text("stopped_reason"),
  correlationId: text("correlation_id").notNull(),
}, (table) => [index("contract_audit_runs_started_idx").on(table.startedAt)]);

export const syncCheckpoints = pgTable("sync_checkpoints", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  subjectId: text("subject_id").notNull(),
  cursorMasked: text("cursor_masked"),
  lastSuccessAt: text("last_success_at"),
  lastAttemptAt: text("last_attempt_at").notNull(),
  status: text("status").notNull(),
  correlationId: text("correlation_id").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [uniqueIndex("sync_checkpoints_provider_subject_idx").on(table.provider, table.subjectId)]);

export const serviceHealthEvents = pgTable("service_health_events", {
  id: text("id").primaryKey(),
  service: text("service").notNull(),
  state: text("state").notNull(),
  latencyMs: integer("latency_ms"),
  correlationId: text("correlation_id").notNull(),
  detailCode: text("detail_code").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [index("service_health_created_idx").on(table.service, table.createdAt)]);

export const ixcSmokeResults = pgTable("ixc_smoke_results", {
  id: text("id").primaryKey(),
  runId: text("run_id").notNull(),
  operation: text("operation").notNull(),
  status: text("status").notNull(),
  latencyMs: integer("latency_ms").notNull().default(0),
  cacheState: text("cache_state").notNull().default("none"),
  recordCount: integer("record_count").notNull().default(0),
  errorCode: text("error_code"),
  correlationId: text("correlation_id").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [index("ixc_smoke_run_idx").on(table.runId, table.createdAt), index("ixc_smoke_status_idx").on(table.status, table.createdAt)]);

export const channelMessages = pgTable("channel_messages", {
  id: text("id").primaryKey(),
  channel: text("channel").notNull(),
  externalConversationId: text("external_conversation_id").notNull(),
  role: text("role").notNull(),
  content: text("content").notNull(),
  /**
   * Liga a mensagem ao rastro de auditoria e ao desfecho. Sem ela, do registro
   * de auditoria não se chegava à frase exata — só por conversa e horário, que
   * é aproximação. É **anulável** porque mensagem gravada antes disto existir
   * não tem como ser preenchida, e inventar um valor seria pior que admitir.
   */
  correlationId: text("correlation_id"),
  /**
   * Quem escreveu a resposta que o cliente recebeu: o e-mail do atendente,
   * `ia` quando a resposta automática saiu pelo próprio canal (Meta), ou nulo.
   * Nulo significa **não registrado** (mensagem do cliente, sugestão da IA ou
   * anterior a esta coluna) — nunca "foi a IA", que seria inventar autoria.
   */
  sentBy: text("sent_by"),
  /**
   * Id da mensagem na Meta (`wamid...`): o do cliente, quando veio por ela, ou o
   * devolvido no envio. Serve para marcar como lida e, depois, casar recibo de
   * entrega. Anulável: o que foi gravado antes não tem como ser preenchido.
   */
  externalMessageId: text("external_message_id"),
  /**
   * Recibo da Meta para a resposta enviada: `sent`, `delivered`, `read` ou
   * `failed`. Nulo = nenhum recibo chegou — a Meta aceitou, e só isso se sabe.
   * Nunca anda para trás: "entregue" que chega depois de "lida" não rebaixa.
   */
  deliveryStatus: text("delivery_status"),
  /** Motivo da falha, como a Meta descreveu, já traduzido. Só com `failed`. */
  deliveryError: text("delivery_error"),
  deliveryUpdatedAt: text("delivery_updated_at"),
  createdAt: text("created_at").notNull(),
}, (table) => [
  index("channel_messages_conversation_idx").on(table.channel, table.externalConversationId, table.createdAt),
  // O recibo de entrega chega só com o `wamid`: sem índice, cada recibo varreria a tabela.
  index("channel_messages_external_id_idx").on(table.externalMessageId),
]);

/**
 * Nome do perfil de WhatsApp de quem escreveu, o último visto. É o que a pessoa
 * escolheu para si — serve para o atendente reconhecer a conversa, **nunca** para
 * identificar o cliente, que continua sendo pelo telefone cruzado com o IXC.
 */
export const channelContacts = pgTable("channel_contacts", {
  channel: text("channel").notNull(),
  externalConversationId: text("external_conversation_id").notNull(),
  displayName: text("display_name").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [primaryKey({ columns: [table.channel, table.externalConversationId] })]);

/**
 * Quem cuida de cada conversa. Só existe linha onde alguém agiu: sem linha, a
 * conversa está aberta e sem responsável — é a IA quem atende.
 *
 * Reabrir não é gravado: resolvida que recebeu fala nova do cliente depois de
 * `resolved_at` está aberta (ver `effectiveState` em
 * `lib/platform/conversation-state-shared.ts`). `assignee_name` é cópia do nome
 * no momento em que assumiu — a tela não precisa juntar com `users`, e conta
 * desativada continua aparecendo como quem atendeu.
 */
export const conversationStates = pgTable("conversation_states", {
  channel: text("channel").notNull(),
  externalConversationId: text("external_conversation_id").notNull(),
  status: text("status").notNull(),
  assigneeId: text("assignee_id"),
  assigneeName: text("assignee_name"),
  assignedAt: text("assigned_at"),
  resolvedAt: text("resolved_at"),
  resolvedBy: text("resolved_by"),
  updatedAt: text("updated_at").notNull(),
}, (table) => [primaryKey({ columns: [table.channel, table.externalConversationId] })]);

/**
 * Atendimento: o que vai da primeira fala do cliente até ser resolvido (ou ficar
 * 24 horas parado). A conversa é a mesma para sempre; o atendimento é o que tem
 * protocolo, assunto e setor.
 *
 * `seq` dá o número do protocolo (`AAAAMMDD` + `seq` com 6 dígitos) — o banco
 * garante que não se repete. `protocol` é anulável só porque nasce num segundo
 * passo: sem ele, o atendimento continua e a tela diz "não gerado".
 *
 * Um atendimento aberto por conversa, garantido pelo índice parcial: duas
 * mensagens chegando juntas não abrem dois protocolos.
 *
 * Do IXC fica só o código do cliente — nada de nome, documento ou telefone: a
 * tela consulta o cadastro quando precisa.
 */
export const supportTickets = pgTable("support_tickets", {
  id: text("id").primaryKey(),
  seq: serial("seq").notNull(),
  protocol: text("protocol"),
  channel: text("channel").notNull(),
  externalConversationId: text("external_conversation_id").notNull(),
  /** `open` | `closed`. */
  status: text("status").notNull(),
  openedAt: text("opened_at").notNull(),
  lastCustomerAt: text("last_customer_at").notNull(),
  closedAt: text("closed_at"),
  /** `resolved` (alguém resolveu a conversa) | `inactivity` (24 horas sem o cliente falar). */
  closedReason: text("closed_reason"),
  /** `pending` | `identified` | `not_found` (nenhum ou mais de um cadastro) | `unavailable` (IXC não respondeu). */
  identification: text("identification").notNull(),
  ixcCustomerId: text("ixc_customer_id"),
  intent: text("intent"),
  /** `llm` | `rules` | `menu` (o cliente escolheu no menu de confirmação). */
  intentSource: text("intent_source"),
  intentConfidence: integer("intent_confidence"),
  /** Setor de destino (`tecnico`, `financeiro`, `comercial`, `atendimento`) — o mesmo rótulo de fila de Equipes. */
  queue: text("queue"),
  /** `new` | `clarifying` (a IA perguntou o assunto) | `routed` (assunto definido). */
  stage: text("stage").notNull(),
  /** Quando o protocolo saiu numa resposta entregue. Nulo = o cliente ainda não o recebeu. */
  protocolSentAt: text("protocol_sent_at"),
  /**
   * Diagnóstico de conexão (contrato bloqueado? login online? massiva? OS aberta?)
   * feito uma vez por atendimento técnico — ver `connection-diagnosis-shared.ts`.
   * Fica gravado porque o IXC tem limite por minuto: abrir a conversa não refaz a consulta.
   */
  diagnosis: jsonb("diagnosis"),
  /**
   * Segunda via com confirmação do titular: etapa, tentativas, faturas lidas do
   * IXC e o rascunho — ver `invoice-self-service-shared.ts`. O CPF **não** fica
   * aqui: só o resultado da conferência.
   */
  selfService: jsonb("self_service"),
  /**
   * Pedido montado pela IA no modo autônomo (assunto, ficha em texto, quando): o que a
   * equipe precisa para executar sem perguntar de novo. Texto sanitizado — sem CPF,
   * e-mail ou telefone; endereço fica quando o pedido é de instalação ou mudança.
   */
  intake: jsonb("intake"),
  /**
   * Localização que o cliente mandou pelo WhatsApp neste atendimento (latitude, longitude, quando). Vai só para a OS
   * (Vinícius, 01/12): o cadastro do cliente no IXC não é alterado.
   */
  location: jsonb("location"),
}, (table) => [
  uniqueIndex("support_tickets_open_idx").on(table.channel, table.externalConversationId).where(sql`${table.status} = 'open'`),
  uniqueIndex("support_tickets_protocol_idx").on(table.protocol),
  index("support_tickets_conversation_idx").on(table.externalConversationId),
]);

/**
 * Respostas aprovadas que o canal usa no lugar do texto de homologação do
 * pipeline. Uma por intenção; só existe linha onde alguém editou — o resto cai no
 * padrão que mora no código. `version` sobe a cada edição e o texto antigo fica
 * na auditoria, então dá para saber o que o cliente leu em cada data.
 */
export const agentReplyTemplates = pgTable("agent_reply_templates", {
  intent: text("intent").primaryKey(),
  content: text("content").notNull(),
  version: integer("version").notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const channelIdempotencyKeys = pgTable("channel_idempotency_keys", {
  idempotencyKey: text("idempotency_key").primaryKey(),
  channel: text("channel").notNull(),
  externalConversationId: text("external_conversation_id").notNull(),
  responseJson: jsonb("response_json").notNull(),
  createdAt: text("created_at").notNull(),
});

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  role: text("role").notNull(),
  passwordHash: text("password_hash").notNull(),
  passwordSalt: text("password_salt").notNull(),
  active: boolean("active").notNull().default(true),
  /** Senha gerada pelo sistema: a pessoa precisa definir a sua no primeiro acesso. */
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  lastLoginAt: text("last_login_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Pedido de recuperação de senha.
 *
 * O projeto não tem envio de e-mail, então não existe link de redefinição: a
 * pessoa registra o pedido e quem administra resolve gerando uma senha nova.
 * Guardamos o e-mail **como digitado**, exista a conta ou não — recusar o
 * pedido de um e-mail inexistente revelaria quais contas existem.
 */
export const passwordResetRequests = pgTable("password_reset_requests", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  status: text("status").notNull().default("pending"),
  note: text("note"),
  resolvedBy: text("resolved_by"),
  resolvedAt: text("resolved_at"),
  createdAt: text("created_at").notNull(),
}, (table) => [index("password_reset_status_idx").on(table.status, table.createdAt)]);

/** Guardamos só o hash do token: vazamento do banco não concede sessão a ninguém. */
export const sessions = pgTable("sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id").notNull(),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [index("sessions_user_idx").on(table.userId), index("sessions_expiry_idx").on(table.expiresAt)]);

export const conversationOutcomes = pgTable("conversation_outcomes", {
  id: text("id").primaryKey(),
  channel: text("channel").notNull(),
  externalConversationId: text("external_conversation_id").notNull(),
  intent: text("intent").notNull(),
  finalStatus: text("final_status").notNull(),
  handoff: boolean("handoff").notNull().default(false),
  handoffReason: text("handoff_reason"),
  /**
   * Procedência da classificação: `llm` ou `rules`.
   *
   * O fallback é silencioso de propósito — se o modelo demora, a regex assume e
   * o atendimento não para. Mas sem registrar qual dos dois decidiu, ninguém
   * consegue explicar depois por que a IA entendeu o que entendeu, e as duas
   * têm qualidade bem diferente.
   */
  intentSource: text("intent_source"),
  /** Confiança em pontos percentuais inteiros (0–100). Inteiro evita float na auditoria. */
  intentConfidence: integer("intent_confidence"),
  /** Modelo que classificou, quando foi o modelo. Null quando foi a regex. */
  intentModel: text("intent_model"),
  /**
   * Commit que produziu a resposta. Mudar o prompt ou as regras não pode tornar
   * o passado inexplicável — sem isto, "por que ela disse aquilo?" fica sem
   * resposta depois do primeiro deploy.
   */
  appVersion: text("app_version"),
  correlationId: text("correlation_id").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [index("conversation_outcomes_created_idx").on(table.createdAt), index("conversation_outcomes_conversation_idx").on(table.channel, table.externalConversationId)]);

export const csatRatings = pgTable("csat_ratings", {
  id: text("id").primaryKey(),
  channel: text("channel").notNull(),
  externalConversationId: text("external_conversation_id").notNull(),
  score: integer("score").notNull(),
  comment: text("comment"),
  createdAt: text("created_at").notNull(),
}, (table) => [uniqueIndex("csat_ratings_conversation_idx").on(table.channel, table.externalConversationId), index("csat_ratings_created_idx").on(table.createdAt)]);

export const pilotEvents = pgTable("pilot_events", {
  id: text("id").primaryKey(),
  eventType: text("event_type").notNull(),
  module: text("module").notNull(),
  severity: text("severity").notNull().default("info"),
  descriptionSanitized: text("description_sanitized").notNull(),
  stepsSanitized: text("steps_sanitized"),
  expectedSanitized: text("expected_sanitized"),
  actualSanitized: text("actual_sanitized"),
  screenshotRef: text("screenshot_ref"),
  participantAlias: text("participant_alias").notNull(),
  metricName: text("metric_name"),
  metricValue: integer("metric_value"),
  status: text("status").notNull().default("open"),
  ownerRole: text("owner_role"),
  correlationId: text("correlation_id").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [index("pilot_events_type_idx").on(table.eventType, table.createdAt), index("pilot_events_status_idx").on(table.status, table.severity)]);

/**
 * Mensagens que a BBNET manda primeiro (cobrança, avisos de rede). Uma linha por aviso, cliente e
 * referência (fatura ou massiva): o índice único é o que impede mandar a mesma cobrança duas
 * vezes quando o agendamento roda de novo. A reserva vem antes do envio.
 */
export const outboundMessages = pgTable("outbound_messages", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  refId: text("ref_id").notNull(),
  customerId: text("customer_id").notNull(),
  phone: text("phone").notNull(),
  template: text("template").notNull(),
  status: text("status").notNull(),
  externalMessageId: text("external_message_id"),
  detail: text("detail"),
  ...auditColumns,
}, (table) => [
  uniqueIndex("outbound_messages_once_idx").on(table.kind, table.refId, table.customerId),
  index("outbound_messages_created_idx").on(table.createdAt),
]);

/** Quem respondeu SAIR: não recebe aviso automático. O atendimento continua normal. */
export const whatsappOptOuts = pgTable("whatsapp_opt_outs", {
  phone: text("phone").primaryKey(),
  source: text("source").notNull(),
  ...auditColumns,
});

/**
 * Para quem a IA manda a OS, por cidade (código interno do IXC) e tipo de equipe (moto ou carro).
 * Mora no banco, não no código: o repositório é público e aqui há nome de funcionário. Uma cidade
 * atendida pelos técnicos de outra (Feira Nova → Glória) tem as próprias linhas, com os técnicos de lá.
 * Cidade sem linha (Itabaiana) → a OS nasce sem técnico e o setor técnico distribui.
 */
export const technicianRoutes = pgTable("technician_routes", {
  id: text("id").primaryKey(),
  cityId: text("city_id").notNull(),
  cityName: text("city_name").notNull(),
  vehicle: text("vehicle").notNull(),
  technicianId: text("technician_id").notNull(),
  technicianName: text("technician_name").notNull(),
  active: boolean("active").notNull().default(true),
  updatedBy: text("updated_by"),
  ...auditColumns,
}, (table) => [uniqueIndex("technician_routes_unique_idx").on(table.cityId, table.vehicle, table.technicianId)]);

/** Quem recebeu a última OS da cidade e tipo: é o que faz o empate alternar entre os técnicos. */
export const technicianRouteState = pgTable("technician_route_state", {
  cityId: text("city_id").notNull(),
  vehicle: text("vehicle").notNull(),
  lastTechnicianId: text("last_technician_id").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [primaryKey({ columns: [table.cityId, table.vehicle] })]);

/**
 * Atendente da loja de cada cidade: nome e WhatsApp, para o cartão de contato que a IA manda. Mora no banco, não no
 * código (o repositório é público e aqui há nome e telefone de funcionário). A cidade é o nome como o IXC devolve.
 */
export const storeAttendants = pgTable("store_attendants", {
  cityName: text("city_name").primaryKey(),
  attendantName: text("attendant_name").notNull(),
  phone: text("phone").notNull(),
  updatedBy: text("updated_by"),
  ...auditColumns,
});

/**
 * Números que a IA não atende por um tempo e manda falar com a atendente da cidade (01/12: quem recebeu a cobrança
 * indevida). `notifiedAt` = já recebeu o aviso com o cartão; até `until`, as falas ficam guardadas sem resposta.
 */
export const aiRedirects = pgTable("ai_redirects", {
  phone: text("phone").primaryKey(),
  customerId: text("customer_id").notNull(),
  cityName: text("city_name"),
  firstName: text("first_name"),
  /** As faturas dos avisos que esse número recebeu: o texto tranquiliza quem já pagou todas (conferido no IXC na hora). */
  invoiceIds: text("invoice_ids").notNull().default(""),
  reason: text("reason").notNull(),
  until: text("until").notNull(),
  notifiedAt: text("notified_at"),
  ...auditColumns,
});

/**
 * Quem recebe aviso interno pelo WhatsApp (hoje: OS aberta pela IA, para os gerentes). Mora no banco, não no código:
 * o repositório é público e aqui há nome e telefone de funcionário. Lista vazia = aviso desligado.
 */
export const staffNotifyRecipients = pgTable("staff_notify_recipients", {
  phone: text("phone").primaryKey(),
  name: text("name").notNull(),
  /** Equipe de gerentes que opera junta (02/12: "Equipe 1", "Equipe 2"): o aviso vai para todos da equipe. */
  team: text("team").notNull().default(""),
  /** Cidades (nome como o IXC devolve) e técnicos (nome no IXC) pelos quais a equipe responde. */
  cities: jsonb("cities").$type<string[]>().notNull().default([]),
  technicians: jsonb("technicians").$type<string[]>().notNull().default([]),
  active: boolean("active").notNull().default(true),
  updatedBy: text("updated_by"),
  ...auditColumns,
});
