import { MAX_VISIT_PILOT_CONTRACTS, visitAddressPilot } from "@/lib/platform/visit-address-pilot";
import { DbConversationDelivery } from "@/lib/platform/conversation-delivery-service";
import { NextResponse } from "next/server";
import { createHash, randomUUID } from "node:crypto";
import { getDb } from "@/db";
import { claimTechnicalFollowup, reserveTechnicalInbound } from "@/lib/platform/technical-inbound-repository";
import { CHANNEL_NAME, D1ChannelRepository, MAX_MESSAGE_LENGTH, WELCOME_OS_FOOTER, isAutomatedReply, isCourtesyAfterDispatch, isDispatchQuestion, queuedTicketFollowupKind, queuedTicketAnchor, processChannelMessage, recordUnsupportedMessage } from "@/lib/platform/n8n-channel-service";
import { DbContactsRepository, rememberContactName } from "@/lib/platform/channel-contacts";
import { DbDeliveryRepository, applyStatuses } from "@/lib/platform/delivery-status-service";
import { DbReplyTemplatesRepository, loadOverrides } from "@/lib/platform/reply-templates-service";
import { DbSupportMetricsRepository } from "@/lib/platform/support-metrics";
import { DbCrmRepository, captureLeadFromContact } from "@/lib/platform/crm-service";
import { getIxcRuntime } from "@/lib/integrations/ixc/runtime";
import { parseMetaMessages, parseMetaStatuses, parseMetaWebhook, signatureIsValid } from "@/lib/integrations/meta/webhook-parser";
import { DbConversationStateRepository, botMayReplyNow } from "@/lib/platform/conversation-state-service";
import { DbReplyRepository } from "@/lib/platform/attendant-reply-service";
import { metaAutoReplyOptions, metaAutoReplySender } from "@/lib/platform/meta-auto-reply-service";
import { metaSendConfigFromEnv, sendContactCard, sendTemplateMessage, sendTextMessage } from "@/lib/integrations/meta/cloud-client";

import { DbStaffNotifyRepository, notifyOsOpened } from "@/lib/platform/staff-notify-service";
import { DbBillingApologyRepository, notifyRedirect } from "@/lib/platform/billing-apology-service";
import type { MetaInbound } from "@/lib/integrations/meta/webhook-parser";
import { downloadMetaMedia } from "@/lib/integrations/meta/media";
import { AUDIO_REPLY, STICKER_GREETING, mediaReply } from "@/lib/platform/media-reply-shared";
import { transcribeAudio, transcriptionConfigFromEnv } from "@/lib/integrations/openai/transcription";
import { DbOutboundRepository } from "@/lib/platform/outbound-service";
import { OPT_IN_REPLY, OPT_OUT_REPLY, canonicalPhone, dispatchedTemplateOf, isOptIn, isOptOut } from "@/lib/platform/outbound-shared";
import { fetchPixCode } from "@/lib/integrations/ixc/write-client";
import { DbTicketRepository, ixcDiagnose, ixcVisitAddress, ixcInvoiceLookup, startTriage, type TicketRow } from "@/lib/platform/triage-service";
import { LOCATION_ASK_MARK, LOCATION_RECEIVED_PERIOD_TEXT } from "@/lib/platform/location-shared";
import { DbIncidentsRepository } from "@/lib/platform/incidents-service";
import { hasRecentProtectedTechnicalAnchor, publicGreeting, publicTechnicalQuestion } from "@/lib/platform/meta-technical-emergency";
import { extractCurrentTechnicalPilot, matchesProtectedTechnicalConversation, protectedLaneEnabled, technicalConversationRelease, technicalPilotRoute } from "@/lib/platform/technical-conversation-pilot";
import { currentTechnicalComplaint, currentTicketGates } from "@/lib/platform/current-support-tone";
import { trustScopeStage, trustStageMarker, type TrustActionStage } from "@/lib/platform/trust-unlock-stage";
import { botMayReply, windowOpen } from "@/lib/platform/conversation-state-shared";
import { ownerFinanceAnchor, ownerFinanceInbound, ownerFinancePilotScope, ownerFinancePilotTraffic, OWNER_FINANCE_REPLY, planOwnerFinancePilot,
  reserveOwnerFinanceInbound, ownerFinanceScopeMaySpeak } from "@/lib/platform/owner-finance-pilot";
import { isBusinessHours, withLocalVisitPeriod } from "@/lib/platform/triage-shared";
import { askDoubtBot, doubtBotAnswerer, doubtBotConfigFromEnv } from "@/lib/platform/doubt-bot-service";
import { DbKnowledgeRepository } from "@/lib/platform/knowledge-service";
import { openAiServiceOrder } from "@/lib/platform/ai-service-order";
import { DbIxcWriteOperationsRepository } from "@/lib/platform/ixc-write-service";
import { DbTechnicianRoutesRepository } from "@/lib/platform/technician-routes-service";
import { openServiceOrder, trustUnlock } from "@/lib/integrations/ixc/write-client";
import { aiTrustUnlock } from "@/lib/platform/ai-trust-unlock";
import { logUnauthenticatedAction } from "@/lib/platform/audit-log";
import { isPilotAddressReply, ownerSupportPilot, ownerSupportPilotCustomer, readonlyAddressDiagnosis, readonlySupportResult } from "@/lib/platform/owner-support-readonly-pilot";
import { ownerSupportPilotWindow } from "@/lib/platform/owner-support-pilot-window";

/**
 * Webhook oficial do **WhatsApp Business Platform (Cloud API)**.
 *
 * Substitui o caminho da Evolution/Baileys, que é não oficial e fez a Meta
 * avisar que a conta poderia ser restringida. Tudo depois do webhook é o mesmo
 * pipeline já testado: classificação, sugestão, captação de lead, métricas.
 *
 * `FEATURE_META_WHATSAPP` liga esta rota. A flag existia no `.env` desde o
 * início do projeto sem nada por trás; agora tem.
 */
/** Marca na tela que a fala do cliente era áudio: o atendente sabe que pode haver erro de transcrição. */
const AUDIO_TRANSCRIBED_PREFIX = "[Áudio transcrito]";
const metaEnabled = () => process.env.FEATURE_META_WHATSAPP === "true";
const DIRECT_HUMAN_TEST_FROM = 0;
const DIRECT_HUMAN_TEST_UNTIL = 0;
const autoReplyEnabled = () => process.env.FEATURE_N8N_AUTOREPLY === "true";
/** A IA manda vencimento, valor e linha digitável ao cliente. Nasce desligada, como toda flag com efeito no mundo. */
const aiInvoiceEnabled = () => process.env.FEATURE_AI_INVOICE === "true";
/**
 * Fora do horário comercial (seg–sex, 8h–12h e 14h–18h) a IA responde sozinha:
 * lista de assuntos, respostas aprovadas e autoatendimento. Dentro do horário,
 * só com `FEATURE_N8N_AUTOREPLY`. Nasce desligada como toda flag com efeito no mundo.
 */
const offHoursAutoReplyEnabled = () => process.env.FEATURE_OFF_HOURS_AUTOREPLY === "true";
/**
 * Modo autônomo: a IA atende sozinha, a qualquer hora, e conduz a conversa — responde
 * cada fala pela base de conhecimento (n8n), roda os autoatendimentos e só passa para o
 * atendente o que exige gente. Precisa do n8n configurado (`N8N_BOT_URL`/`N8N_BOT_SECRET`):
 * sem ele, a flag não liga nada — respostas fixas a cada fala seriam piores que o modo atual.
 */
/**
 * A IA abre a OS no IXC sozinha quando o pedido técnico fica pronto (modo autônomo). Também
 * exige `FEATURE_IXC_WRITE`. Nasce desligada: abre chamado real na fila da equipe técnica.
 */
const aiServiceOrderEnabled = () => process.env.FEATURE_AI_SERVICE_ORDER === "true";
/** A IA libera a internet em confiança pela regra da BBNET. Também exige `FEATURE_IXC_WRITE`. Nasce desligada. */
const aiTrustUnlockEnabled = () => process.env.FEATURE_AI_TRUST_UNLOCK === "true";
const aiAgentConfig = () => (process.env.FEATURE_AI_AGENT === "true" ? doubtBotConfigFromEnv() : undefined);

/**
 * Verificação do webhook: a Meta chama com `hub.challenge` e espera o valor de
 * volta, cru. É o handshake que prova que a URL é nossa.
 *
 * ⚠️ O `hub.verify_token` é escolhido por você no painel da Meta e conferido
 * aqui. Ele **não** é o segredo que protege as mensagens — esse é a assinatura
 * do POST. Confundir os dois deixaria o webhook aberto.
 */
export async function GET(request: Request) {
  if (!metaEnabled()) return NextResponse.json({ error: "Canal Meta desativado" }, { status: 503 });
  const url = new URL(request.url);
  const verifyToken = process.env.META_VERIFY_TOKEN?.trim();
  if (!verifyToken) return NextResponse.json({ error: "META_VERIFY_TOKEN não configurado" }, { status: 503 });

  if (url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === verifyToken) {
    // Texto puro, não JSON: a Meta compara o corpo com o desafio que enviou.
    return new Response(url.searchParams.get("hub.challenge") ?? "", {
      status: 200, headers: { "content-type": "text/plain" },
    });
  }
  return NextResponse.json({ error: "Verificação recusada" }, { status: 403 });
}

/**
 * Erro no processamento do webhook virava 500 sem rastro (02/12: "estou sem internet" sem resposta e sem registro).
 * Agora fica no log do servidor e na auditoria — sem o texto do cliente — e a Meta recebe o 500 e reentrega.
 */
export async function POST(request: Request) {
  try {
    return await handleWebhook(request);
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : "erro desconhecido";
    console.error("[meta-webhook] falha ao processar", error);
    await logUnauthenticatedAction({ action: "whatsapp.inbound.failed", entity: "whatsapp", result: "failed", correlationId: randomUUID(), actorNotApplicable: true,
      reason: `Falha ao processar mensagem do WhatsApp: ${detail}` }).catch(() => undefined);
    return NextResponse.json({ error: "Falha ao processar" }, { status: 500 });
  }
}

async function handleWebhook(request: Request) {
  if (!metaEnabled()) return NextResponse.json({ error: "Canal Meta desativado" }, { status: 503 });
  const appSecret = process.env.META_APP_SECRET?.trim();
  // Sem segredo não dá para verificar assinatura — e aceitar sem verificar
  // deixaria qualquer um postar mensagem de cliente na nossa fila.
  if (!appSecret) return NextResponse.json({ error: "META_APP_SECRET não configurado" }, { status: 503 });

  // O corpo precisa ser lido cru: a assinatura é sobre os bytes exatos, e
  // reserializar o JSON muda espaçamento e ordem, quebrando o HMAC.
  const rawBody = await request.text();
  if (!signatureIsValid(rawBody, request.headers.get("x-hub-signature-256"), appSecret)) {
    return NextResponse.json({ error: "Assinatura inválida" }, { status: 401 });
  }

  let payload: unknown;
  try { payload = JSON.parse(rawBody); } catch { return NextResponse.json({ error: "Corpo inválido" }, { status: 400 }); }

  // Um POST pode trazer várias mensagens e recibos de entrega juntos. Ler só o
  // primeiro item, como antes, perdia o resto em silêncio.
  const messages = parseMetaMessages(payload, { reportCanonicalSender: true, reportReplyContext: true });
  const statuses = parseMetaStatuses(payload);
  if (messages.length === 0 && statuses.length === 0) {
    // Evento ignorado responde 200: a Meta reenvia o que não recebe 200, e um
    // evento recusado viraria reentrega infinita de algo que não queremos processar.
    const parsed = parseMetaWebhook(payload);
    return NextResponse.json({ ignored: true, reason: parsed.ok ? "sem-mensagem" : parsed.skip });
  }

  const db = await getDb();
  const channel = new D1ChannelRepository(db);
  const updated = statuses.length > 0 ? await applyStatuses(new DbDeliveryRepository(db), statuses) : 0;
  const transcription = transcriptionConfigFromEnv();
  const templates = messages.some((message) => message.kind === "text" || (message.kind === "audio" && transcription)) ? await loadOverrides(new DbReplyTemplatesRepository(db)) : undefined;
  const sendConfig = metaSendConfigFromEnv();
  const tickets = new DbTicketRepository(db);

  const results = [];
  for (const original of messages) {
    let message = original;
    // Áudio do cliente (FEATURE_AUDIO_TRANSCRIPTION): vira texto e segue o caminho de qualquer fala. O arquivo não é gravado.
    // Reentrega do webhook não baixa nem transcreve de novo; falha cai no caminho do áudio sem texto (a IA pede para escrever).
    let storedText: string | undefined;
    if (message.kind === "audio" && message.mediaId && sendConfig && transcription) {
      const done = await channel.findIdempotent(message.messageId);
      if (done) { results.push(done); continue; }
      const file = await downloadMetaMedia(sendConfig, message.mediaId);
      const spoken = file.ok ? await transcribeAudio(transcription, file) : undefined;
      if (spoken?.ok) {
        const text = spoken.text.slice(0, MAX_MESSAGE_LENGTH);
        message = { ...message, kind: "text", text };
        storedText = `${AUDIO_TRANSCRIBED_PREFIX} ${text}`;
      } else {
        await logUnauthenticatedAction({
          action: "whatsapp.audio.transcription_failed", entity: `conversation:${message.phone}`, result: "failed", correlationId: message.messageId, actorNotApplicable: true,
          reason: `Áudio do cliente sem transcrição: ${file.ok ? spoken?.reason : file.reason}`,
        }).catch(() => undefined);
      }
    }
    const correlationId = randomUUID();
    // Publicação privada: este caminho não carrega a IA de cobrança e não tem função de escrita do IXC.
    const pilotScope = () => ownerSupportPilotCustomer(ownerSupportPilotWindow, process.env, original, sendConfig?.phoneNumberId);
    const pilotCustomer = pilotScope();
    const pilotOpening = !!ownerSupportPilot(ownerSupportPilotWindow, process.env, original, sendConfig?.phoneNumberId);
    const pilotReplies = new DbReplyRepository(db);
    const stageKey = `support-address-pilot:${ownerSupportPilotWindow.from}:opening`;
    const openingState = !pilotOpening && pilotCustomer ? await pilotReplies.claimState(stageKey).catch(() => undefined) : undefined;
    const pilotAddress = openingState?.status === "sent" && original.kind === "text" &&
      isPilotAddressReply(original.text, original.sentAt, Number(openingState.context));
    if (pilotCustomer && sendConfig && (pilotOpening || pilotAddress)) {
      try {
        const open = await tickets.findOpen(CHANNEL_NAME, original.phone);
        const gates = currentTicketGates(open);
        const state = await new DbConversationStateRepository(db).get(CHANNEL_NAME, original.phone);
        const stale = state?.status === "resolved" && !(Date.parse(original.sentAt ?? "") > Date.parse(state.resolvedAt ?? ""));
        if (stale || gates.humanHandoff || !botMayReply(state) || pilotScope() !== pilotCustomer) {
          console.info("lzr.owner_support_pilot", "held");
          results.push({ status: "internal_signal_probe_held" });
          continue;
        }
        const replies = pilotReplies;
        const turnKey = pilotOpening ? stageKey : `support-address-pilot:${ownerSupportPilotWindow.from}:address`;
        if (!await replies.claim(turnKey, CHANNEL_NAME, original.phone)) {
          results.push({ status: "internal_signal_probe_duplicate" });
          continue;
        }
        const { provider, config } = getIxcRuntime();
        let outcome = pilotOpening ? readonlySupportResult(undefined) :
          { code: "address_no_read", text: "Não consegui confirmar o cadastro no IXC agora. Não consultei outro endereço nem abri O.S." };
        let ixcRead = false;
        if (provider && config.ixcMode === "staging-readonly" &&
            (process.env.FEATURE_SYNTHETIC_INVOICES === undefined || process.env.FEATURE_SYNTHETIC_INVOICES === "false")) {
          const matched = await provider.matchCustomerByPhone(original.phone, correlationId).catch(() => undefined);
          if (matched?.kind === "one" && matched.customer.id === pilotCustomer && pilotScope() === pilotCustomer) {
            const diagnose = ixcDiagnose(provider, new DbIncidentsRepository(db), correlationId);
            if (pilotOpening) {
              const ids = await provider.listActiveContracts(pilotCustomer, correlationId).catch(() => undefined);
              if (ids?.complete && ids.ids.length > 1) {
                ixcRead = true;
                outcome = { code: "multiple", text: "Vi que você tem mais de um endereço com a BB NET. Qual é a rua e o número do endereço que está sem internet?" };
              } else if (ids?.complete && ids.ids.length === 1 && pilotScope() === pilotCustomer) {
                const diagnosis = await diagnose(pilotCustomer).catch(() => undefined);
                ixcRead = !!diagnosis;
                outcome = readonlySupportResult(diagnosis);
              }
            } else {
              outcome = await readonlyAddressDiagnosis(original.text, (text) => ixcVisitAddress(provider, correlationId)(pilotCustomer, text),
                async ({ contractId, loginId, addressKey }) => {
                  const diagnosis = await diagnose(pilotCustomer, { contractId, loginId, addressKey });
                  ixcRead = !!diagnosis;
                  return diagnosis;
                }, () => pilotScope() === pilotCustomer);
            }
          }
        }
        const guardedConfig = { ...sendConfig, fetcher: (url: RequestInfo | URL, options?: RequestInit) => {
          const payload = JSON.parse(String(options?.body ?? "{}")) as { to?: string; type?: string; text?: { body?: string } };
          if (pilotScope() !== pilotCustomer || payload.to !== original.phone || payload.type !== "text" || payload.text?.body !== outcome.text)
            return Promise.reject(new Error("OWNER_SUPPORT_PILOT_SCOPE_CHANGED"));
          return fetch(url, { ...options, redirect: "error" });
        } };
        const send = metaAutoReplySender({
          claims: replies, channel: CHANNEL_NAME, customerMessageAt: original.sentAt, config: guardedConfig,
          delivery: new DbConversationDelivery(db, async (tx, scopeChannel, number) => scopeChannel === CHANNEL_NAME &&
            number === original.phone && pilotScope() === pilotCustomer &&
            !currentTicketGates(await new DbTicketRepository(tx).findOpen(scopeChannel, number)).humanHandoff),
        });
        const receipt = await send({ conversationId: original.phone, inboundMessageId: original.messageId, text: outcome.text });
        if (receipt.sent && receipt.messageId && pilotOpening && outcome.code === "multiple")
          await replies.setClaimState(stageKey, { status: "sent", messageId: receipt.messageId, context: String(Date.now()) });
        console.info("lzr.owner_support_address_pilot", outcome.code, ixcRead ? "ixc-read" : "ixc-unconfirmed",
          receipt.sent ? "meta-accepted" : "not-confirmed");
        if (receipt.sent && receipt.messageId)
          await channel.saveMessages(CHANNEL_NAME, original.phone, [{ role: "agent", content: outcome.text,
            correlationId, externalMessageId: receipt.messageId, sentBy: "ia" }]).catch(() => undefined);
        results.push({ status: receipt.sent ? "internal_signal_probe_accepted" : "internal_signal_probe_held" });
      } catch {
        console.info("lzr.owner_support_pilot", "held");
        results.push({ status: "internal_signal_probe_held" });
      }
      continue;
    }
    // Quem recebeu a cobrança indevida de 01/12: na próxima fala, desculpas e o cartão da atendente da cidade; depois,
    // silêncio da IA (as falas ficam guardadas). Antes de qualquer outro caminho: a IA não atende esses números.
    const redirected = await billingRedirectTurn(db, channel, sendConfig, message, storedText, correlationId).catch(() => undefined);
    if (redirected) { results.push(redirected); continue; }
    if (message.kind === "text" && ownerFinancePilotTraffic(process.env, message)) {
      const pilotPlan = planOwnerFinancePilot(message.text);
      const pilot = ownerFinancePilotScope(process.env, message, sendConfig?.phoneNumberId);
      // A selected pilot message with missing/stale proof cannot fall through
      // to general billing, which may execute a distinct, real Pix workflow.
      if (!pilotPlan || !pilot || !sendConfig) { results.push({ status: "owner_finance_pilot_held" }); continue; }
      const currentScope = () => {
        const rechecked = ownerFinancePilotScope(process.env, message, sendConfig.phoneNumberId);
        return !!rechecked && rechecked.startedAt === pilot.startedAt && rechecked.endsAt === pilot.endsAt;
      };
      try {
        const ticket = await tickets.findOpen(CHANNEL_NAME, message.phone);
        if (!currentScope() || !ownerFinanceScopeMaySpeak(ticket)) {
          results.push({ status: "owner_finance_pilot_held" }); continue;
        }
        const anchor = pilotPlan.requiresAnchor
          ? ownerFinanceAnchor(await channel.getHistory(CHANNEL_NAME, message.phone), message, pilot) : undefined;
        if (pilotPlan.requiresAnchor && !anchor) { results.push({ status: "owner_finance_pilot_held" }); continue; }
        const input = ownerFinanceInbound(message, pilotPlan.turn, correlationId);
        if (!await reserveOwnerFinanceInbound(db, CHANNEL_NAME, input, anchor)) {
          results.push({ status: "owner_finance_pilot_duplicate" }); continue;
        }
        const send = metaAutoReplySender({
          claims: new DbReplyRepository(db), channel: CHANNEL_NAME, customerMessageAt: message.sentAt,
          delivery: new DbConversationDelivery(db, async (tx, currentChannel, id) =>
            currentScope() && currentChannel === CHANNEL_NAME && id === pilot.sender &&
            ownerFinanceScopeMaySpeak(await new DbTicketRepository(tx).findOpen(CHANNEL_NAME, id))),
          config: { ...sendConfig, fetcher: (url, init) => {
            if (!currentScope()) return Promise.reject(Error("OWNER_FINANCE_PILOT_CLOSED"));
            return fetch(url, { ...init, redirect: "error" });
          } },
        });
        const text = OWNER_FINANCE_REPLY[pilotPlan.turn];
        const receipt = await send({ conversationId: message.phone, inboundMessageId: message.messageId, text });
        if (receipt.sent && receipt.messageId && /^wamid\.[A-Za-z0-9_=+\/-]{1,240}$/.test(receipt.messageId) &&
            (!receipt.text || receipt.text === text)) {
          await channel.saveMessages(CHANNEL_NAME, message.phone, [{ role: "agent", content: text,
            correlationId, externalMessageId: receipt.messageId, sentBy: "ia" }]);
          results.push({ status: "owner_finance_pilot_accepted" });
        } else results.push({ status: "owner_finance_pilot_held" });
      } catch { results.push({ status: "owner_finance_pilot_held" }); }
      continue;
    }
    const agentConfig = aiAgentConfig();
    // Perguntas de andamento não passam pela abertura de novo protocolo nem pelo agendamento.
    const caseIntent = message.kind === "text" ? queuedTicketFollowupKind(message.text) : undefined;
    if (agentConfig && caseIntent && message.canonicalSender && sendConfig &&
        message.phoneNumberId === sendConfig.phoneNumberId && /^wamid\.[A-Za-z0-9_=+\/-]{1,240}$/.test(message.messageId) &&
        !isAutomatedReply(message.text)) {
      const now = Date.now();
      const at = Date.parse(message.sentAt ?? "");
      const current = await tickets.findOpen(CHANNEL_NAME, message.phone).then(ticket => ({ ticket })).catch(() => undefined);
      const ticket = current?.ticket;
      const established = ticket?.stage === "handoff" || !!ticket?.intake || ticket?.queue === "tecnico";
      const anchored = caseIntent === "related" && queuedTicketAnchor(
        await channel.getHistory(CHANNEL_NAME, message.phone).catch(() => []), now, message.replyToMessageId);
      const statusOnly = caseIntent === "explicit" || anchored ||
        (established && caseIntent === "status") || (ticket?.stage === "handoff" && caseIntent === "greeting");
      if (statusOnly) {
        const inbound = { externalConversationId: message.phone, text: message.text, idempotencyKey: message.messageId, correlationId };
        if (!current || at > now || !windowOpen(message.sentAt, now) ||
            (ticket && !(at >= Math.floor(Date.parse(ticket.openedAt) / 1_000) * 1_000))) {
          results.push(await processChannelMessage(channel, inbound, undefined, { autoReply: false, queuedStatusOnly: { open: false, protocol: null } }));
          continue;
        }
        const states = new DbConversationStateRepository(db);
        const auto = await metaAutoReplyOptions({
          enabled: true, states, messages: channel, claims: new DbReplyRepository(db),
          delivery: new DbConversationDelivery(db, async (tx, currentChannel, id) => {
            if (currentChannel !== CHANNEL_NAME || id !== message.phone) return false;
            const recheck = await new DbTicketRepository(tx).findOpen(currentChannel, id);
            return recheck?.id === ticket?.id && recheck?.protocol === ticket?.protocol && recheck?.stage === ticket?.stage && recheck?.queue === ticket?.queue;
          }),
          config: sendConfig, channel: CHANNEL_NAME, customerMessageAt: message.sentAt, conversational: true,
        }, message.phone);
        results.push(await processChannelMessage(channel, inbound, new DbSupportMetricsRepository(db), { ...auto, now,
          queuedStatusOnly: { open: !!ticket, protocol: ticket?.protocol ?? null, withTeam: ticket?.stage === "handoff", queue: ticket?.queue } }));
        continue;
      }
    }
    const signedScope = {
      phone: message.phone, canonicalSender: message.canonicalSender, messageId: message.messageId,
      actualPhoneNumberId: message.phoneNumberId, expectedPhoneNumberId: sendConfig?.phoneNumberId,
    };
    const release = message.kind === "text" ? technicalConversationRelease(process.env, signedScope) : undefined;
    const releaseStillEnabled = () => {
      const current = technicalConversationRelease(process.env, signedScope);
      return current?.scope === release?.scope && current?.redLightLabel === release?.redLightLabel
        && current?.losGuidance === release?.losGuidance && !!current;
    };
    const protectedOptions = (auto: Awaited<ReturnType<typeof metaAutoReplyOptions>>, ticket?: TicketRow, useConversation = false) => ({
      channel: CHANNEL_NAME,
      ...currentTicketGates(ticket),
      reviewReason: process.env.FEATURE_META_TECHNICAL_REPLY_PAUSED === "true" ? "guard_operator_paused" as const : undefined,
      eligible: !!agentConfig && !!sendConfig && auto.autoReply && !!message.sentAt
        && Date.parse(message.sentAt) <= Date.now() && windowOpen(message.sentAt, Date.now())
        && message.phoneNumberId === sendConfig.phoneNumberId && message.canonicalSender === true
        && /^wamid\.[A-Za-z0-9_=+\/-]{1,240}$/.test(message.messageId),
      answer: agentConfig ? (input: Parameters<typeof askDoubtBot>[1]) =>
        useConversation && !releaseStillEnabled()
          ? Promise.resolve({ kind: "none" as const })
          : askDoubtBot({
            ...agentConfig, fetcher: (url, init) => fetch(url, { ...init, redirect: "error" }),
          }, input, []) : undefined,
      sender: useConversation && auto.send ? (input: Parameters<NonNullable<typeof auto.send>>[0]) => (
        releaseStillEnabled()
          ? auto.send!(input)
          : Promise.resolve({ sent: false as const, outcome: "blocked" as const, reason: "technical_conversation_closed" })
      ) : auto.send,
      reserveInbound: (input: Parameters<typeof reserveTechnicalInbound>[2]) => reserveTechnicalInbound(db, CHANNEL_NAME, input),
      providerSentAt: message.sentAt,
      ...(useConversation && release ? { pilot: true, pilotRedLightLabel: release.redLightLabel, pilotLosGuidance: release.losGuidance } : {}),
      continuation: (useConversation || process.env.FEATURE_META_TECHNICAL_CONTINUITY === "true") ? {
        sentAt: message.sentAt,
        replyToMessageId: message.replyToMessageId,
        claimAnchor: (anchor: string) => claimTechnicalFollowup(db, CHANNEL_NAME, message.phone, anchor),
      } : undefined,
    });
    // Cliente agressivo ou ameaçando fica sempre na faixa protegida; cumprimento, "sem internet" e o piloto de
    // perguntas fixas só enquanto a chave estiver ligada (padrão). Desligada, eles seguem o caminho normal da IA.
    const publicLane = protectedLaneEnabled(process.env);
    const baselineProtected = message.kind === "text" && Boolean(
      currentTechnicalComplaint(message.text) || (publicLane && (publicGreeting(message.text) || publicTechnicalQuestion(message.text))),
    );
    const pilotCandidate = publicLane && matchesProtectedTechnicalConversation(message.text, isOptIn(message.text) || isOptOut(message.text), release);
    if (baselineProtected || pilotCandidate) {
      // Handle bounded current openings/reports before inherited intent and any
      // IXC lookup. Actual conversation ownership is checked regardless of ticket age.
      if (!message.canonicalSender || !message.phoneNumberId || message.phoneNumberId !== process.env.META_PHONE_NUMBER_ID?.trim()
        || !/^wamid\.[A-Za-z0-9_=+\/-]{1,240}$/.test(message.messageId)) {
        results.push({ ignored: true, reason: "protected_conversation_scope_unverified" });
        continue;
      }
      const states = new DbConversationStateRepository(db);
      const [ticket, owner] = await Promise.all([tickets.findOpen(CHANNEL_NAME, message.phone), states.get(CHANNEL_NAME, message.phone)]);
      const gates = currentTicketGates(ticket);
      const requiresAnchor = pilotCandidate && release?.scope === "rollout" && !extractCurrentTechnicalPilot(message.text);
      const provenCandidate = pilotCandidate && (!requiresAnchor || (!gates.humanHandoff && !gates.privateFlowPending
        && await hasRecentProtectedTechnicalAnchor(channel, await channel.getHistory(CHANNEL_NAME, message.phone))));
      const lane = technicalPilotRoute({ baselineProtected, pilotCandidate: provenCandidate, ...gates });
      if (lane !== "legacy") {
        const afterResolution = owner?.status !== "resolved"
          || Date.parse(message.sentAt ?? "") > Date.parse(owner.resolvedAt ?? "");
        const auto = await metaAutoReplyOptions({
          enabled: !!agentConfig && afterResolution, states, messages: channel, claims: new DbReplyRepository(db),
          delivery: new DbConversationDelivery(db), config: sendConfig, channel: CHANNEL_NAME,
          customerMessageAt: message.sentAt, conversational: true,
        }, message.phone);
        results.push(await processChannelMessage(channel,
          { externalConversationId: message.phone, text: message.text, idempotencyKey: message.messageId, correlationId },
          undefined, { autoReply: false, technicalEmergency: protectedOptions(auto, ticket, lane === "pilot") },
        ));
        continue;
      }
      // Pilot-only short/ambiguous input must not divert an active private
      // answer or handoff. The original triage lane runs with pilot disabled.
    }
    const lookupCustomer = async (phone: string) => {
      const runtime = getIxcRuntime();
      if (!runtime.provider) throw new Error("IXC indisponível");
      const customer = await runtime.provider.findCustomerByPhone(phone, correlationId);
      return customer ? { id: customer.id } : undefined;
    };
    // Atendimento, protocolo e cliente identificado — uma consulta ao IXC por
    // atendimento, que a captação de lead aproveita em vez de repetir.
    const { provider, config: ixcConfig } = getIxcRuntime();
    const offHours = !isBusinessHours(new Date());
    const botSpeaks = !!agentConfig || autoReplyEnabled() || (offHoursAutoReplyEnabled() && offHours);
    // Robô de dúvidas (n8n): no modo autônomo, sempre; senão, só no horário comercial e só quando a IA não fala por outro caminho.
    const doubtBotConfig = agentConfig ?? (!botSpeaks && !offHours ? doubtBotConfigFromEnv() : undefined);
    const trustScope = trustScopeStage({kind:message.kind,transcribed:!!storedText,senderVerified:message.canonicalSender===true,
      receiver:message.phoneNumberId,expectedReceiver:sendConfig?.phoneNumberId,id:message.messageId,sentAt:message.sentAt},Date.now());
    const officialTrustMessage = trustScope === "eligible";
    const directHumanEnabled = officialTrustMessage &&
      process.env.FEATURE_META_TECHNICAL_REPLY_PAUSED === "true" && process.env.FEATURE_BILLING_REMINDERS === "false" &&
      Date.parse(message.sentAt ?? "") >= DIRECT_HUMAN_TEST_FROM &&
      process.env.META_VISIT_ADDRESS_TEST_SENDER === message.phone &&
      createHash("sha256").update(message.phone).digest("hex") === ownerSupportPilotWindow.senderHash &&
      Date.now() < DIRECT_HUMAN_TEST_UNTIL;
    // Não converte a localização em texto nem a habilita para ações financeiras.
    const signedLocation = message.kind === "location" && !!agentConfig && !publicLane &&
      process.env.FEATURE_META_TECHNICAL_REPLY_PAUSED !== "true" && trustScopeStage({
        kind: "text", transcribed: false, senderVerified: message.canonicalSender === true,
        receiver: message.phoneNumberId, expectedReceiver: sendConfig?.phoneNumberId, id: message.messageId, sentAt: message.sentAt,
      }, Date.now()) === "eligible";
    const visitPilotScope = () => agentConfig && !publicLane && process.env.FEATURE_META_TECHNICAL_REPLY_PAUSED !== "true"
      ? visitAddressPilot(process.env, { sender: message.phone, sentAt: message.sentAt, verified: officialTrustMessage || signedLocation }) : undefined;
    const visitPilotCustomer = visitPilotScope();
    const matchesVisitPilot = async () => {
      if (!provider || !visitPilotCustomer || visitPilotScope() !== visitPilotCustomer) return false;
      try {
        const match = await provider.matchCustomerByPhone(message.phone, correlationId);
        if (match.kind !== "one" || match.customer.id !== visitPilotCustomer) return false;
        const contracts = await provider.listActiveContracts(visitPilotCustomer, correlationId);
        return contracts.complete && contracts.ids.length >= 2 && contracts.ids.length <= MAX_VISIT_PILOT_CONTRACTS;
      } catch { return false; }
    };
    const visitPilotEligible = !!visitPilotCustomer && await matchesVisitPilot();
    // Fluxo de escrita somente na faixa legada já ativa; respeita a pausa técnica e a faixa protegida.
    // A opção não aceita cadastro fixo: toda unidade elegível precisa provar titular e endereço.
    const exactAddressEnabled = () => process.env.FEATURE_IXC_EXACT_VISIT_ADDRESS === "true" && !!agentConfig &&
      !!provider && !!sendConfig && !publicLane && process.env.FEATURE_META_TECHNICAL_REPLY_PAUSED !== "true" && officialTrustMessage;
    const exactAddressRollout = exactAddressEnabled();
    const visitScopeStillValid = async (customerId: string) => {
      if (!provider) return false;
      if (!exactAddressEnabled()) return visitPilotEligible && customerId === visitPilotCustomer && matchesVisitPilot();
      const match = await provider.matchCustomerByPhone(message.phone, correlationId);
      if (match.kind !== "one" || match.customer.id !== customerId) return false;
      const roster = await provider.listActiveContracts(customerId, correlationId);
      return roster.complete && roster.ids.length >= 2 && roster.ids.length <= MAX_VISIT_PILOT_CONTRACTS;
    };

    const waitingAddress = signedLocation && visitPilotEligible ? await tickets.findOpen(CHANNEL_NAME, message.phone).catch(() => undefined) : undefined;
    const technicalLocation = !!(waitingAddress?.intent === "technical_no_connection" && waitingAddress.ixcCustomerId === visitPilotCustomer && waitingAddress.diagnosis?.visitAddressPromptAt &&
      !waitingAddress.diagnosis.visitTroubleshooting && waitingAddress.stage !== "handoff");
    const officialTechnicalMessage = officialTrustMessage || technicalLocation;
    // Resposta a uma mensagem que a BBNET disparou (Vinícius, 01/12/2026) não abre atendimento nem protocolo:
    // - "obrigado" ao aniversário, à pesquisa ou às boas-vindas ganha cortesia;
    // - às boas-vindas, até 3 dias depois, qualquer fala: pergunta ganha uma resposta com o aviso da OS, e depois a IA fica quieta.
    // Pedido de verdade depois do aniversário ou da pesquisa segue o caminho normal, com protocolo.
    const dispatch = message.kind === "text" ? await dispatchContext(channel, tickets, message.phone, message.messageId) : undefined;
    const afterDispatch = dispatch && (dispatch.kind === "welcome" || isCourtesyAfterDispatch(message.text) || isDispatchQuestion(message.text)) ? dispatch.kind : undefined;
    // Saudação automática de outra empresa logo depois de um disparo nosso: não é atendimento, não abre protocolo.
    const automatedSender = !!dispatch && isAutomatedReply(message.text);
    const triage = afterDispatch || automatedSender ? undefined : await startTriage(tickets, {
      offHours: offHours && botSpeaks,
      // Modo autônomo: o diagnóstico vira dado para a IA conduzir o suporte, antes da resposta.
      agent: !!agentConfig,
      // O diagnóstico do IXC vai para a IA (Vinícius, 01/12: "analise por completo tudo sobre o cliente no IXC"). Desde
      // 20/11 ele ficava só no painel do atendente (`internalDiagnosisOnly`): a IA consultava e não podia usar o que viu.
      internalDiagnosisOnly: false,
      strictOpticalTriage: exactAddressRollout || visitPilotEligible,
      // Não habilita outra faixa nem altera as travas de entrega existentes.
      verifiedNoConnectionFlow: !!agentConfig && !publicLane && officialTechnicalMessage &&
        process.env.FEATURE_META_TECHNICAL_REPLY_PAUSED !== "true",
      visitAddress: provider && (exactAddressRollout || visitPilotEligible) ? async (customerId, address, pin) =>
        await visitScopeStillValid(customerId).catch(() => false)
          ? ixcVisitAddress(provider, correlationId)(customerId, address, pin) : undefined : undefined,
      visitPin: technicalLocation ? message.visitPin : undefined,
      // Pedido técnico pronto vira OS no IXC — com auditoria de cada tentativa, inclusive a bloqueada.
      serviceOrder: agentConfig && provider ? async (input) => {
        const result = await openAiServiceOrder({
          enabled: aiServiceOrderEnabled(), requireVisitAddress: true, requireCurrentOpticalEvidence: !!input.visitAddressProof || exactAddressRollout, provider, ledger: new DbIxcWriteOperationsRepository(db), correlationId,
          // Cidade → técnicos (tabela da operação, no banco): sem linha para a cidade, a OS nasce sem técnico.
          routes: new DbTechnicianRoutesRepository(db),
          open: async (order, corr) => {
            if (input.visitAddressProof && !await visitScopeStillValid(input.customerId).catch(() => false))
              throw new Error("VISIT_ADDRESS_PILOT_SCOPE_CHANGED");
            if (input.verifiedNoConnection) {
              const [owner, ticket] = await Promise.all([
                new DbConversationStateRepository(db).get(CHANNEL_NAME, message.phone), tickets.findOpen(CHANNEL_NAME, message.phone),
              ]);
              const pendingAddress = ticket?.diagnosis?.visitAddressProof;
              if (!officialTechnicalMessage || !botMayReply(owner) || ticket?.id !== input.ticketId ||
                  ticket.stage === "handoff" || ticket.ixcCustomerId !== input.customerId ||
                  (input.visitAddressProof && (visitPilotEligible || exactAddressRollout) &&
                    (!input.preferredVisitPeriod || !ticket.diagnosis?.visitAwaitingPeriod ||
                      pendingAddress?.addressKey !== input.visitAddressProof.addressKey)) ||
                  (await lookupCustomer(message.phone))?.id !== input.customerId)
                throw new Error("SERVICE_ORDER_SCOPE_CHANGED");
            }
            return openServiceOrder({ baseUrl: ixcConfig.ixcBaseUrl!, token: ixcConfig.ixcToken! }, order, corr);
          },
        }, input);
        if (result && (result.status !== "skipped" || input.intent === "technical_no_connection")) {
          await logUnauthenticatedAction({
            action: "ixc.write.service_order_open", entity: `customer:${input.customerId}`, result: result.status, correlationId, actorNotApplicable: true,
            reason: `OS pela IA (modo autônomo${input.protocol ? `, protocolo ${input.protocol}` : ""}): ${result.detail}`,
          }).catch(() => undefined);
        }
        // OS nova aberta pela IA: aviso aos gerentes (Vinícius, 02/12), em segundo plano — não atrasa a resposta ao cliente.
        if (result?.status === "success" && "orderId" in result && result.orderId && sendConfig) {
          const orderId = result.orderId;
          void notifyOsOpened({
            recipients: new DbStaffNotifyRepository(db), ledger: new DbOutboundRepository(db),
            send: (notice) => sendTemplateMessage(sendConfig, notice),
            contact: async (customerId) => (await provider.listCustomerContacts([customerId], correlationId))[0],
          }, { orderId, intent: input.intent, customerId: input.customerId, protocol: input.protocol, technicianName: result.technicianName, cityName: result.cityName }).then((report) => report.sent + report.failed > 0
            ? logUnauthenticatedAction({ action: "whatsapp.staff.os_notice", entity: `customer:${input.customerId}`, result: report.failed ? "partial" : "ok", correlationId, actorNotApplicable: true,
              reason: `Aviso aos gerentes da OS ${orderId} aberta pela IA: ${report.sent} enviado(s), ${report.failed} falha(s).` })
            : undefined).catch(() => undefined);
        }
        return result;
      } : undefined,
      trustIdentity: officialTechnicalMessage ? async (phone) => botMayReply(await new DbConversationStateRepository(db).get(CHANNEL_NAME, phone))
        ? lookupCustomer(phone) : undefined : undefined,
      trustInboundAt: officialTechnicalMessage ? message.sentAt : undefined,
      trustPromptDelivered: officialTrustMessage ? async (promptId) => {
        const lastVisible = (await channel.getHistory(CHANNEL_NAME, message.phone)).filter(row=>row.role!=="suggestion").at(-1);
        return lastVisible?.role==="agent" && lastVisible.externalMessageId===promptId &&
          (lastVisible.deliveryStatus==="delivered"||lastVisible.deliveryStatus==="read");
      } : undefined,
      trustUnlock: agentConfig && provider && officialTrustMessage ? async (input) => {
        const outcome = await aiTrustUnlock({
          enabled: aiTrustUnlockEnabled(), provider, ledger: new DbIxcWriteOperationsRepository(db), correlationId,
          unlock: async (contractId, corr) => {
            const [owner, ticket] = await Promise.all([new DbConversationStateRepository(db).get(CHANNEL_NAME, message.phone), tickets.findOpen(CHANNEL_NAME, message.phone)]);
            if (!botMayReply(owner) || ticket?.id !== input.ticketId || ticket.ixcCustomerId !== input.customerId ||
                ticket.stage === "handoff" || (await lookupCustomer(message.phone))?.id !== input.customerId)
              throw new Error("TRUST_UNLOCK_SCOPE_CHANGED");
            return trustUnlock({ baseUrl: ixcConfig.ixcBaseUrl!, token: ixcConfig.ixcToken! }, contractId, corr);
          },
        }, input);
        if (outcome.status !== "needs_cpf" && outcome.status !== "skipped") {
          await logUnauthenticatedAction({
            action: "ixc.write.trust_unlock", entity: `customer:${input.customerId}`, result: outcome.status, correlationId, actorNotApplicable: true,
            reason: `Desbloqueio de confiança pela IA: ${outcome.status}${"reason" in outcome && outcome.reason ? ` (${outcome.reason})` : ""}`,
          }).catch(() => undefined);
        }
        return outcome;
      } : undefined,
      channel: CHANNEL_NAME, conversationId: message.phone, lookup: lookupCustomer,
      // O mesmo, dizendo quando o número está em mais de um cadastro: a IA pede o CPF para abrir a OS em vez de desistir.
      identify: provider ? async (phone) => {
        const match = await provider.matchCustomerByPhone(phone, correlationId);
        return match.kind === "one" ? { id: match.customer.id } : match.kind === "many" ? { ambiguous: true } : undefined;
      } : undefined,
      customerByDocument: provider ? (document, phone) => provider.customerByDocumentWithPhone(document, phone, correlationId) : undefined,
      // Atendimento técnico de cliente identificado ganha diagnóstico (contrato, login, massiva, OS aberta).
      diagnose: provider ? ixcDiagnose(provider, new DbIncidentsRepository(db), correlationId) : undefined,
      // Segunda via: confere o titular pelo CPF. Os dados da fatura só saem pela IA com FEATURE_AI_INVOICE.
      invoice: provider ? {
        lookup: ixcInvoiceLookup(provider, correlationId, (invoiceId, corr) => fetchPixCode({ baseUrl: ixcConfig.ixcBaseUrl!, token: ixcConfig.ixcToken! }, invoiceId, corr)),
        sendData: aiInvoiceEnabled(),
        maySend: async () => aiInvoiceEnabled() && botMayReply(await new DbConversationStateRepository(db).get(CHANNEL_NAME, message.phone)),
        excludedIds: new Set((process.env.LZR_SELF_SERVICE_EXCLUDED_INVOICE_IDS ?? "").split(",").map(value => value.trim()).filter(value => /^[1-9]\d*$/.test(value))),
      } : undefined,
    });
    // `wamid` é a chave de idempotência: a Meta reenvia o webhook quando não
    // recebe 200, e sem isso a reentrega viraria atendimento em dobro.
    if (message.kind === "text" || technicalLocation) {
      if (message.text.length > MAX_MESSAGE_LENGTH) { results.push({ ignored: true, reason: "mensagem-longa" }); continue; }
      // SAIR / VOLTAR: descadastro dos avisos automáticos de fatura e rede. Não é atendimento — a IA
      // não entra, e o atendimento pelo WhatsApp continua. Reentrega do webhook não responde duas vezes.
      if (isOptOut(message.text) || isOptIn(message.text)) {
        const out = isOptOut(message.text);
        if (!(await channel.findIdempotent(message.messageId))) {
          await new DbOutboundRepository(db).setOptOut(canonicalPhone(message.phone), out, "whatsapp").catch(() => undefined);
          const reply = out ? OPT_OUT_REPLY : OPT_IN_REPLY;
          const sent = sendConfig ? await sendTextMessage(sendConfig, { to: message.phone, text: reply }) : undefined;
          await channel.saveMessages(CHANNEL_NAME, message.phone, [
            { role: "customer", content: message.text, correlationId, externalMessageId: message.messageId },
            { role: sent?.ok ? "agent" : "suggestion", content: reply, correlationId, ...(sent?.ok ? { externalMessageId: sent.messageId, sentBy: "ia" } : {}) },
          ]);
          await channel.saveIdempotency(message.messageId, CHANNEL_NAME, message.phone, { response: sent?.ok ? reply : null, autoReply: !!sent?.ok, status: out ? "opted_out" : "opted_in", handoff: false, correlationId });
        }
        results.push({ status: out ? "opted_out" : "opted_in" });
        continue;
      }
      // Com um humano à frente da conversa a IA só sugere: não responde por cima dele.
      // Quando responde, é pela Cloud API, e só fica gravado como enviado o que a Meta aceitou.
      // O robô de dúvidas usa as mesmas travas (humano, uma por espera, janela de 24 horas, idempotência).
      const auto = await metaAutoReplyOptions({
        enabled: botSpeaks || !!doubtBotConfig, states: new DbConversationStateRepository(db), messages: channel, claims: new DbReplyRepository(db),
        delivery: new DbConversationDelivery(db), config: sendConfig, channel: CHANNEL_NAME, customerMessageAt: message.sentAt,
        awaitingAnswer: triage?.awaitingAnswer,
        // Modo autônomo: conversa inteira, até um humano assumir.
        conversational: !!agentConfig,
      }, message.phone);
      results.push(await processChannelMessage(
        channel,
        { externalConversationId: message.phone, text: technicalLocation ? "[localização da visita]" : message.text, idempotencyKey: message.messageId, correlationId, storedText },
        new DbSupportMetricsRepository(db),
        {
          // Com o robô de dúvidas ligado e a IA sem falar por outro caminho, `send` é só do robô: o resto segue como sugestão.
          ...(botSpeaks ? auto : { autoReply: false }),
          doubtBot: doubtBotConfig && auto.autoReply && auto.send
            ? { send: auto.send, answer: doubtBotAnswerer(doubtBotConfig, () => new DbKnowledgeRepository(db).list(200)), agent: !!agentConfig, handedOff: triage?.handedOff }
            : undefined,
          templates,
          afterDispatch, automatedSender,
          afterDispatchAnswered: dispatch?.answered,
          triage: triage?.hooks, directHumanEnabled,
          trustActionUnavailable: trustScope !== "eligible" ? trustScope : !provider ? "ixc_provider_missing"
            : !triage ? "triage_missing" : triage.handedOff ? "ticket_handoff" : undefined,
          holdActionInbound: (held) => reserveTechnicalInbound(db, CHANNEL_NAME, {
            ...held, text: held.storedText ?? held.text.replace(/(?<!\d)(?:\d[.\-/ ]*){11,14}(?!\d)/g, "[documento omitido]"),
          }),
          onTrustActionStage: (stage:TrustActionStage) => console.info(trustStageMarker(stage)),
          // A faixa protegida tem uma segunda porta, dentro do atendimento normal: com estas opções o canal desvia
          // "oi", "sem internet" e qualquer intenção técnica para ela (e ela cala no que não reconhece). Desligada a
          // chave, o atendimento normal não recebe as opções. Cliente agressivo nem chega aqui: a primeira porta o pega.
          technicalEmergency: publicLane ? protectedOptions(auto, triage?.ticket) : undefined,
        },
        (input) => captureLeadFromContact(new DbCrmRepository(db), input, triage?.knownCustomer ?? lookupCustomer),
      ));
    } else if (message.kind === "location" && message.visitPin) {
      // Localização fora do piloto interno de endereço (que vai pelo caminho de cima): fica no atendimento e vai para a
      // OS da visita — só na OS, o cadastro do cliente no IXC não muda (Vinícius, 01/12). Se a IA tinha pedido, a próxima
      // pergunta é o período da visita.
      results.push(await customerLocationTurn(db, channel, tickets, sendConfig, message, correlationId, !!agentConfig));
    } else {
      const firstDelivery = !(await channel.findIdempotent(message.messageId));
      results.push(await recordUnsupportedMessage(channel, {
        externalConversationId: message.phone, idempotencyKey: message.messageId, correlationId, kind: message.kind, caption: message.caption,
      }));
      // Áudio sem transcrição, foto, vídeo, documento ou figurinha: no modo autônomo a IA responde (pede para escrever,
      // ou cumprimenta quem abriu com figurinha) em vez de deixar o cliente sem nada. Só na primeira entrega do webhook,
      // sem humano à frente da conversa e uma vez por rajada — a reserva cobre as fotos que chegam no mesmo segundo.
      if (firstDelivery && agentConfig && sendConfig && await botMayReplyNow(new DbConversationStateRepository(db), CHANNEL_NAME, message.phone).catch(() => false)) {
        const history = (await channel.getHistory(CHANNEL_NAME, message.phone).catch(() => [])).filter((row) => row.role !== "suggestion");
        const reply = mediaReply(message.kind, history, Date.now());
        const burst = `media-reply:${message.phone}:${reply === STICKER_GREETING ? "sticker" : reply === AUDIO_REPLY ? "audio" : "file"}:${Math.floor(Date.now() / 600000)}`;
        if (reply && await new DbReplyRepository(db).claim(burst, CHANNEL_NAME, message.phone, "media_reply").catch(() => false)) {
          const sent = await sendTextMessage(sendConfig, { to: message.phone, text: reply });
          if (sent.ok) await channel.saveMessages(CHANNEL_NAME, message.phone, [{ role: "agent", content: reply, correlationId, externalMessageId: sent.messageId, sentBy: "ia-agente" }]);
        }
      }
    }
    await rememberContactName(new DbContactsRepository(db), CHANNEL_NAME, message.phone, message.profileName);
  }

  return NextResponse.json({ results, statuses: updated });
}

const WELCOME_WINDOW_MS = 3 * 24 * 3_600_000;

/**
 * A conversa está respondendo a uma mensagem que a BBNET disparou? Só sem atendimento aberto e sem humano depois do
 * disparo. Boas-vindas valem por 3 dias (o cliente novo pergunta da instalação); os outros, só como última fala.
 */
async function dispatchContext(channel: D1ChannelRepository, tickets: DbTicketRepository, phone: string, messageId: string) {
  if (await tickets.findOpen(CHANNEL_NAME, phone).catch(() => true)) return undefined;
  const rows = (await channel.getHistory(CHANNEL_NAME, phone).catch(() => []))
    .filter((row) => row.role !== "suggestion" && row.externalMessageId !== messageId);
  const index = rows.findLastIndex((row) => row.role === "agent" && !!dispatchedTemplateOf(row.content));
  if (index < 0) return undefined;
  const kind = dispatchedTemplateOf(rows[index].content)!;
  const after = rows.slice(index + 1);
  if (after.some((row) => row.role === "agent" && row.sentBy !== "ia" && row.sentBy !== "ia-agente")) return undefined;
  if (kind === "welcome") {
    const sentAt = Date.parse(rows[index].createdAt ?? "");
    if (!Number.isFinite(sentAt) || Date.now() - sentAt > WELCOME_WINDOW_MS) return undefined;
    return { kind, answered: after.some((row) => row.role === "agent" && row.content.includes(WELCOME_OS_FOOTER)) };
  }
  return after.length ? undefined : { kind, answered: false };
}

/**
 * Número da lista da cobrança indevida de 01/12 (`ai_redirects`, ainda no prazo): a fala fica guardada; na primeira,
 * sai o aviso com desculpas e o cartão da atendente da cidade. A IA não responde. `undefined` = número fora da lista.
 */
async function billingRedirectTurn(db: unknown, channel: D1ChannelRepository, sendConfig: ReturnType<typeof metaSendConfigFromEnv>, message: MetaInbound, storedText: string | undefined, correlationId: string) {
  const repository = new DbBillingApologyRepository(db);
  const row = await repository.active(message.phone, new Date().toISOString());
  if (!row) return undefined;
  const done = await channel.findIdempotent(message.messageId);
  if (done) return done;
  const content = storedText ?? (message.kind === "text" && message.text ? message.text : `[${message.kind} recebido]`);
  await channel.saveMessages(CHANNEL_NAME, message.phone, [{ role: "customer", content, correlationId, externalMessageId: message.messageId }]);
  let status = "redirect_held";
  if (!row.notifiedAt && sendConfig) {
    const result = await notifyRedirect({
      repository, provider: getIxcRuntime().provider, correlationId,
      sendText: (to, text) => sendTextMessage(sendConfig, { to, text }),
      sendCard: (to, attendant) => sendContactCard(sendConfig, { to, name: attendant.attendantName, phone: attendant.phone, company: `BB NET ${attendant.cityName}` }),
      record: (to, messages) => channel.saveMessages(CHANNEL_NAME, to, messages.map((sent) => ({ role: "agent" as const, content: sent.content, sentBy: "ia", correlationId: "desculpas:cobranca", externalMessageId: sent.messageId }))),
    }, row, message.phone);
    status = result.sent ? "redirect_notified" : "redirect_failed";
    await logUnauthenticatedAction({
      action: "whatsapp.billing_apology", entity: `conversation:${message.phone}`, result: result.sent ? "ok" : "failed", correlationId, actorNotApplicable: true,
      reason: result.sent ? `Aviso de desculpas da cobrança de 01/12 enviado${result.card ? ", com o cartão da atendente da cidade" : ", sem cartão (cidade sem atendente cadastrada)"}.` : `Aviso de desculpas não saiu: ${result.reason ?? "motivo não informado"}.`,
    }).catch(() => undefined);
  }
  const response = { response: null, autoReply: false, status, handoff: false, correlationId };
  await channel.saveIdempotency(message.messageId, CHANNEL_NAME, message.phone, response);
  return response;
}

/** A localização que o cliente mandou: grava no atendimento aberto, registra na conversa com o link do mapa e responde. */
async function customerLocationTurn(db: unknown, channel: D1ChannelRepository, tickets: DbTicketRepository, sendConfig: ReturnType<typeof metaSendConfigFromEnv>, message: MetaInbound, correlationId: string, agent: boolean) {
  const done = await channel.findIdempotent(message.messageId);
  if (done) return done;
  const location = { latitude: message.visitPin!.latitude, longitude: message.visitPin!.longitude, at: new Date().toISOString() };
  const ticket = await tickets.findOpen(CHANNEL_NAME, message.phone).catch(() => undefined);
  if (ticket) await tickets.update(ticket.id, { location }).catch(() => undefined);
  const recorded = await recordUnsupportedMessage(channel, { externalConversationId: message.phone, idempotencyKey: message.messageId, correlationId, kind: "location", caption: "anotada para a visita (as coordenadas vão só para a OS)" });
  if (!agent || !sendConfig || !(await botMayReplyNow(new DbConversationStateRepository(db), CHANNEL_NAME, message.phone).catch(() => false))) return recorded;
  const lastAgent = (await channel.getHistory(CHANNEL_NAME, message.phone).catch(() => [])).filter((row) => row.role === "agent").at(-1);
  const reply = lastAgent?.content.includes(LOCATION_ASK_MARK) ? withLocalVisitPeriod(LOCATION_RECEIVED_PERIOD_TEXT, new Date())
    : ticket ? "Recebi sua localização, obrigado! 📍 Fica anotada no seu atendimento." : "Recebi sua localização! 😊 Me conta, como posso te ajudar?";
  const sent = await sendTextMessage(sendConfig, { to: message.phone, text: reply });
  if (sent.ok) await channel.saveMessages(CHANNEL_NAME, message.phone, [{ role: "agent", content: reply, correlationId, externalMessageId: sent.messageId, sentBy: "ia-agente" }]);
  return recorded;
}
