import { LOCATION_ASK_MARK, NO_LOCATION_PERIOD_TEXT } from "./location-shared.ts";
import { trustOutcomeStage, type TrustActionStage } from "./trust-unlock-stage.ts";
import { ambiguousTechnicalReference, explicitUnverifiedOrderFollowup, previousTechnicalAssertion, processProtectedTechnicalTurn, protectedTechnicalIntent, publicGreeting, publicTechnicalQuestion, safeTechnicalModelQuestion, technicalContinuity, type TechnicalEmergencyOptions, type TechnicalQuestionStage } from "./meta-technical-emergency.ts";
import { choosePilotStep, extractCurrentTechnicalPilot, isPossiblePilotAnswer, type ApprovedTechnicalStep } from "./technical-conversation-pilot.ts";
import { explicitSupportDaypart, currentTechnicalComplaint } from "./current-support-tone.ts";
import { supportRequest as supportRequestForOpening } from "../agent/troubleshooting-context.ts";
import { servicePreferences } from "../agent/service-preferences.ts";
import { hasPriorOutput, serviceOpening } from "./service-opening.ts";
import { resolveSupportReply } from "./support-reply.ts";
import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { auditEvents, channelIdempotencyKeys, channelMessages } from "../../db/schema.ts";
import { analyzeIntent, runAgentPipeline } from "../agent/pipeline.ts";
import { classifyIntent, llmConfigFromEnv, type Classification } from "../agent/llm-classifier.ts";
import { sanitizeHandoffText } from "../agent/handoff.ts";
import type { ChatMessage, Intent } from "../agent/types.ts";
import { appVersion } from "../runtime/app-version.ts";
import { traceAgentResult } from "../observability/trace-agent-result.ts";
import { DISPATCH_QUESTION_REPLY, type ReplyOverrides } from "./reply-templates-shared.ts";
import { AI_AGENT_SENDER, AI_SENDER, isAiSender } from "./conversation-state-shared.ts";
import { AI_LIMIT_TEXT, aiReplyLimit } from "./ai-usage-limit-shared.ts";
import { maskDocuments } from "./invoice-self-service-shared.ts";
import { CLARIFY_BELOW, TRIAGE_MENU, isBusinessHours, nextOpeningText, asksVisitPeriod, visitPeriodChoice, visitPeriodQuestion, withLocalVisitPeriod, listAsText, type InteractiveList } from "./triage-shared.ts";
import { agentTask } from "./agent-playbook-shared.ts";
import type { DoubtBotInput, DoubtBotResult } from "./doubt-bot-service.ts";
import {
  CSAT_QUESTION,
  CSAT_THANKS,
  isAwaitingCsat,
  parseCsatScore,
  shouldAskCsat,
  type SupportMetricsRepository,
} from "./support-metrics.ts";

export const CHANNEL_NAME = "n8n-whatsapp";
export const MAX_MESSAGE_LENGTH = 5000;
export const MAX_HISTORY = 40;
/**
 * Memória que o classificador por modelo enxerga: as últimas falas, e só as
 * recentes. "Sim" ou "continua igual" só fazem sentido com o que veio antes — mas
 * conversa de ontem não deve explicar a de hoje, então há um prazo, como a
 * memória de sessão de qualquer agente de IA.
 */
export const LLM_CONTEXT_TURNS = 6;
export const LLM_CONTEXT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Resposta que a IA produziu mas que ninguém enviou ao cliente. Fica gravada
 * com papel próprio para que a tela não a mostre como mensagem entregue e para
 * que o histórico do pipeline não a trate como turno da conversa.
 */
export const SUGGESTION_ROLE = "suggestion";
/** Desfecho de quem só sugeriu: nunca conta como atendimento resolvido. */
export const SUGGESTED_STATUS = "suggested";
/**
 * Desfecho da primeira resposta automática que de fato saiu e não resolveu nada.
 * O pipeline diria `simulated` ("preparei a segunda via fictícia") ou
 * `resolved`, e os dois entram na conta de resolvidos sem humano — mas o texto
 * que saiu é a resposta aprovada, que promete um atendente. Contar isso como
 * resolução seria creditar à IA um atendimento que ninguém fez.
 */
export const AUTO_REPLIED_STATUS = "replied";
const CLAIMS_RESOLUTION = new Set(["resolved", "simulated"]);
/** Desfecho do turno em que a IA perguntou o assunto, em vez de responder. */
export const CLARIFYING_STATUS = "clarifying";

export type ChannelRole = "customer" | "agent" | "suggestion";
/**
 * `correlationId` liga a mensagem ao rastro de auditoria e ao desfecho. Sem ele
 * o registro de auditoria não alcançava a frase exata — só por conversa e
 * horário, que é aproximação.
 */
export interface ChannelMessageRow {
  role: ChannelRole;
  content: string;
  correlationId?: string;
  /** Preenchido na leitura; quem grava deixa o banco carimbar. Ausente = sem prazo conhecido. */
  createdAt?: string;
  /** E-mail de quem escreveu a resposta enviada, ou `ia` quando a resposta automática saiu pelo canal. Ausente = não registrado, nunca "a IA". */
  sentBy?: string;
  /** `wamid` da Meta, quando existe. */
  externalMessageId?: string;
  /** Meta comprovou falha de entrega, quando houve recibo gravado. */
  deliveryStatus?: string;
}
/**
 * `response` vem `null` quando a resposta automática está desligada — o fluxo do
 * n8n precisa checar `autoReply` antes de enviar qualquer coisa ao cliente.
 *
 * `externalMessageId` é o `wamid` da resposta quando o próprio canal a enviou
 * (rota da Meta): presente = já saiu, e quem chama não reenvia.
 */
export interface ChannelResponse { response: string | null; autoReply: boolean; suggestion?: string; status: string; handoff: boolean; correlationId: string; externalMessageId?: string; technicalQuestionStage?: TechnicalQuestionStage; technicalPilotStep?: ApprovedTechnicalStep }

/**
 * O resultado de tentar levar a resposta ao cliente. `unknown` = pode ter saído
 * (timeout): não é sucesso, e também não convida a reenviar.
 */
export type AutoReplyDelivery =
  | { sent: true; messageId: string; /** O que de fato saiu, quando é reentrega de um envio já feito. */ text?: string }
  | { sent: false; outcome: "blocked" | "failed" | "unknown"; reason: string };
/** `inboundMessageId` é a chave de idempotência da fala do cliente — o `wamid`, na Meta. */
export type AutoReplySender = (input: { conversationId: string; text: string; inboundMessageId: string; interactive?: InteractiveList }) => Promise<AutoReplyDelivery>;

export interface ChannelOptions {
  directHumanEnabled?: boolean;
  /** When the ticket is with the team, preserve the inbound without repeating an old action. */
  holdActionInbound?: (input: ChannelMessageInput) => Promise<boolean>;
  trustActionUnavailable?: TrustActionStage;
  onTrustActionStage?: (stage:TrustActionStage) => void;
  technicalEmergency?: TechnicalEmergencyOptions;
  /** Atendimento em fila, sem permissão para abrir, fechar ou alterar chamado. */
  queuedStatusOnly?: { protocol: string | null; open: boolean; withTeam?: boolean; queue?: string | null };
  autoReply: boolean;
  /**
   * A última fala da conversa é uma mensagem que a BBNET disparou (modelo: boas-vindas, aniversário, pesquisa) e não há
   * atendimento aberto. Resposta de cortesia a ela ganha cortesia, sem atendimento e sem protocolo.
   */
  afterDispatch?: string;
  /** A fala é resposta automática de outra empresa ("Fulana agradece seu contato"): guarda, sem responder. */
  automatedSender?: boolean;
  /** Depois das boas-vindas a IA já respondeu uma pergunta (com o aviso da OS): as próximas falas ficam para a equipe, sem resposta. */
  afterDispatchAnswered?: boolean;
  /** Injected clock for deterministic local courtesy; no session reset. */
  now?: number;
  /** Respostas aprovadas editadas por quem administra; o que falta cai no padrão do código. */
  templates?: ReplyOverrides;
  /**
   * Quem leva a resposta automática ao cliente. Ausente, quem chama envia — o
   * fluxo do n8n lê `response`. Presente (rota da Meta), só vira mensagem
   * entregue o que o envio confirmar; o resto fica como sugestão.
   *
   * Com `send`, a resposta é **primeira resposta**: sai sem a pergunta de
   * avaliação, gravada com autor `ia`, e não conta como resolução — a conversa
   * continua na fila até um humano responder (ver `awaitingSinceFrom`).
   */
  send?: AutoReplySender;
  /** Triagem do atendimento (rota da Meta): menu de assunto, protocolo e setor. Ver `triage-service.ts`. */
  triage?: TriageHooks;
  /**
   * Robô de dúvidas (n8n). Dois modos:
   * - sem `agent`, no horário comercial: só vale com `autoReply` falso — a exceção em que a
   *   IA fala sozinha **uma** vez, e só de dúvida que a base sustenta;
   * - com `agent` (`FEATURE_AI_AGENT`, modo autônomo): a IA conduz a conversa e o robô
   *   responde qualquer assunto que não exija gente (`AGENT_HUMAN_INTENTS`), a cada fala.
   * Qualquer falha cai no caminho de sempre (resposta aprovada). Ver `doubt-bot-service.ts`.
   */
  doubtBot?: {
    answer(input: DoubtBotInput): Promise<DoubtBotResult>; send: AutoReplySender; agent?: boolean;
    /**
     * Modo autônomo, depois de a IA ter passado ao atendente neste atendimento: ela continua
     * ajudando (base, autoatendimentos, cortesia), mas tudo que diz mantém a conversa na fila
     * e a resposta aprovada ("um atendente vai…") não se repete — vira sugestão.
     */
    handedOff?: boolean;
  };
}

/** O que o robô de dúvidas pode responder. O resto (fatura, bloqueio, sem internet, cancelamento) tem fluxo próprio. */
export const DOUBT_INTENTS: ReadonlySet<string> = new Set(["general_information", "sales_inquiry"]);

/**
 * O que o robô da base não responde no modo autônomo: o cliente pediu atendente, quer
 * cancelar, reclama formalmente, pede desconto ou algo que a IA não pode fazer. Sai a
 * resposta aprovada. Os quatro primeiros passam a conversa ao atendente; o pedido não
 * autorizado não (`AGENT_KEEPS_TALKING`): a IA recusa e segue a conversa.
 */
export const AGENT_HUMAN_INTENTS: ReadonlySet<string> = new Set(["human_handoff", "cancellation_risk", "complaint", "financial_discount_request", "unauthorized_request"]);

/**
 * Fatura e PIX têm fluxo próprio (CPF do titular → fatura → PIX). Quando o fluxo não
 * pode rodar (número sem cadastro único), a base não substitui a conferência: segue a
 * resposta aprovada, que passa ao financeiro.
 */
/**
 * Motivos do pipeline que **não** passam a conversa no modo autônomo. "Não entendi" calaria a
 * IA num "obrigado"; recusa de pedido não autorizado ("qual meu CPF?") calou a IA em 17/11 e o
 * "quero ajuda na internet" seguinte ficou sem resposta.
 */
export const AGENT_KEEPS_TALKING: ReadonlySet<string> = new Set(["low_intent_confidence", "unauthorized_request"]);

/** Quantas falas a IA lê no modo autônomo: o bastante para lembrar o que já perguntou na triagem. */
export const AGENT_HISTORY_TURNS = 12;

export const AGENT_FLOW_INTENTS: ReadonlySet<string> = new Set(["financial_invoice", "financial_pix"]);

/** A frase promete um atendente: no modo autônomo isso é passar a conversa — a IA não fala por cima da promessa. */
export const promisesHuman = (text: string) => /\b(um|uma) atendente\b|\ba equipe precisa\b/i.test(text);

/** Agradecimento ou "ok" no fim da conversa: no modo autônomo a IA responde com cortesia em vez do menu de assuntos. */
const THANKS = /^(muito\s+)?(obrigad[oa]|obg|brigad[oa]|valeu|vlw|agrade[cç]o)\b[^?]{0,40}$/i;
// "ta blz", "ok obrigada", "certo, beleza": até três palavras de concordância juntas (01/12: "ta blz" ganhou "não entendi").
const ACK = /^(?:(?:ok|okay|blz|beleza|certo|entendi|show|perfeito|t[aá] bom|t[aá] certo|tudo bem|tudo certo|combinado|sim|isso|pode ser|ta|tá|joia|jóia|obrigad[oa]|obg|valeu|vlw)[!.,\s]*){1,3}$/i;
/** Depois de a IA fechar o assunto, "ok" e "obrigado" são despedida, não resposta a uma pergunta. */
export const isFarewell = (text: string) => THANKS.test(text.trim()) || ACK.test(text.trim());
/**
 * Resposta curta a uma mensagem que a BBNET mandou primeiro (boas-vindas, aniversário, pesquisa): "obrigado",
 * "amém 🙏", "igualmente", "sim". Não é pedido — não abre atendimento nem protocolo (Vinícius, 01/12/2026).
 * Qualquer menção a problema ou a assunto do provedor fica de fora e segue o atendimento normal.
 */
const DISPATCH_EXTRA = /^(am[eé]m|igualmente|que bom|muito bom|legal|top|eba|oba|maravilha|amei|gratid[aã]o|bom dia|boa tarde|boa noite)\b[^?]{0,40}$/i;
const EMOJI_ONLY = /^[\p{Extended_Pictographic}\p{Emoji_Component}\u200d\ufe0f\s!.]+$/u;
const REQUEST_WORDS = /\b(internet|net|wi-?fi|sinal|lent|caiu|cai|queda|sem\b|n[aã]o\b|fatura|boleto|pix|pagar|pagamento|ajuda|problema|t[eé]cnico|plano|cancel|senha|roteador|atendente|preciso|quero|como|quando|qual)/i;
/**
 * Resposta automática de outra empresa (WhatsApp Business de comércio, consultório): o número do cliente é de um
 * negócio, e o aviso da BBNET disparou a saudação dele. Só frases típicas dessas saudações, e com tamanho de
 * saudação — "obrigado" de gente não cai aqui.
 */
const AUTOMATED_REPLY = /(agradece (o |a |pelo |seu |sua )?(seu )?contato|agradecemos (o |seu |pelo )?contato|obrigad[oa] por entrar em contato|^hor[aá]rio de (atendimento|funcionamento)|deixe sua mensagem|responderemos (assim que|o mais r[aá]pido|em breve)|em breve (retornaremos|responderemos|entraremos em contato)|mensagem autom[aá]tica|resposta autom[aá]tica|no momento n[aã]o (estamos|podemos|conseguimos) (dispon[ií]ve(l|is)|atender|responder)|fora do (nosso )?hor[aá]rio de (atendimento|funcionamento)|como podemos (te )?ajudar\?\s*$)/i;
/** "O que é isso?", "Quem é?", "Não entendi" logo depois de um aviso nosso: a pessoa quer saber de onde veio a mensagem. */
export function isDispatchQuestion(text: string): boolean {
  const value = text.trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  return value.length <= 40 && /^(o ?que (e|eh|seria) (isso|isto|essa mensagem|essa)|que (mensagem|fatura|cobranca|isso) (e|eh) (essa|esta|essa ai)|quem (e|eh|fala|esta falando)|quem e voce|nao entendi( nada)?|como assim|oi\?+|\?+)[\s?!.]*$/.test(value);
}

export function isAutomatedReply(text: string): boolean {
  const value = text.trim();
  return value.length >= 20 && value.length <= 600 && AUTOMATED_REPLY.test(value);
}

export function isCourtesyAfterDispatch(text: string): boolean {
  const value = text.trim();
  // "Obrigado, BB NET!" é agradecimento: o nome da empresa não é a "net" de "sem net".
  if (!value || value.length > 60 || value.includes("?") || REQUEST_WORDS.test(value.replace(/\bbb\s*net\b/gi, ""))) return false;
  return THANKS.test(value) || ACK.test(value) || DISPATCH_EXTRA.test(value) || EMOJI_ONLY.test(value);
}
const DISPATCH_COURTESY: Record<string, string> = {
  welcome: "Nós que agradecemos! Seja bem-vindo(a) à BB NET. Se precisar de alguma coisa, é só chamar por aqui.",
  birthday: "Nós que agradecemos! Aproveite muito o seu dia. Se precisar de alguma coisa, é só chamar por aqui.",
  afterService: "Que bom! Obrigado pela resposta. Se precisar de alguma coisa, é só chamar por aqui.",
};
/**
 * Cliente novo que responde às boas-vindas com uma pergunta (Vinícius, 01/12/2026): a IA responde o que ele perguntou e
 * termina dizendo que a OS da instalação está anotada — uma vez. Depois disso ela para de responder, e nada abre protocolo:
 * a conversa fica na fila para a equipe. O texto não promete data: quem marca a visita é a equipe.
 */
export const WELCOME_OS_FOOTER = "Sua ordem de serviço já está anotada, e logo mais um técnico chega para realizá-la.";
const WELCOME_TASK = "Quem escreve é um cliente NOVO da BBNET: o cadastro acabou de ser feito e ele recebeu a mensagem de boas-vindas; a instalação já está com a equipe. Responda só o que ele perguntou, em no máximo duas frases curtas, pela base de conhecimento e pelo que ele já disse na conversa. Não peça CPF nem outros dados, não abra pedido, não prometa atendente, não diga data nem horário da visita. Se a base não responder, diga apenas que a equipe confirma. Não fale da ordem de serviço: o sistema acrescenta isso no fim.";

export const dispatchCourtesy = (kind: string) => DISPATCH_COURTESY[kind] ?? "Combinado! Se precisar de alguma coisa, é só chamar por aqui.";

export function courtesyReply(text: string): string | undefined {
  const value = text.trim();
  if (THANKS.test(value)) return "Por nada, foi um prazer! 💚 Se precisar de mais alguma coisa, é só chamar por aqui.";
  if (ACK.test(value)) return "Combinado! 😊 Se precisar de mais alguma coisa, é só me chamar.";
  return undefined;
}

/**
 * O que a triagem acrescenta ao turno. O canal não conhece atendimento nem
 * protocolo — recebe estas funções prontas, e os testes do canal rodam sem elas.
 */
export interface TriageHooks {
  /** O assunto escolhido no menu, quando a fala é a resposta a ele. */
  menuChoice(text: string): Intent | undefined;
  /** A pergunta do assunto, quando a IA não tem certeza e ainda não perguntou neste atendimento. Com `interactive`, vai como lista clicável. */
  clarification(classified: Classification): { text: string; interactive?: InteractiveList } | undefined;
  /**
   * A fala é a resposta a algo que a IA pediu (o CPF da segunda via): é tratada
   * antes do classificador — que nem chega a ver o documento.
   */
  requestHuman?(): Promise<{ protocol: string | null; queue: string }>;
  intercept?(text: string, context: { autoReply: boolean }): Promise<TriageTurn | undefined>;
  /** Depois de saber o assunto: um passo de autoatendimento no lugar da resposta aprovada (pedir o CPF, conferir o titular). */
  afterClassify?(classified: Classification, context: { text: string; autoReply: boolean; confirmedLosReport?: boolean }): Promise<TriageTurn | undefined>;
  /**
   * O que vai no fim da resposta: o protocolo (na primeira) e, fora do horário, quando o
   * atendimento com pessoas volta. Com `request` (o assunto do pedido), a linha de pedido registrado.
   */
  footer(context?: { clarifying?: boolean; handoff?: boolean; request?: string; serviceOrder?: { id: string; existing?: boolean } | { needsCpf: true } | { chooseFrom: Array<{ contractId: string; label: string }> } }): string | undefined;
  /** Modo autônomo: o assunto do atendimento, se o cliente é identificado e o que o sistema sabe (diagnóstico, pedido já feito). */
  /** `offHours`: fora do horário a IA atende sozinha (ver `OFF_HOURS` em `agent-playbook-shared.ts`). */
  context?(): { topic: string | null; identified: boolean; facts: string[]; registered?: boolean; selfServiceDone?: boolean; signal?: "missing" | "reaching"; openedAt?: string; offHours?: boolean; protocol?: string | null; resumesAt?: string };
  /** Modo autônomo: a IA resolveu o assunto — fecha o atendimento, para a próxima fala abrir outro em vez de continuar um já encerrado. */
  closeTicket?(): Promise<void>;
  /** Modo autônomo: grava o pedido que a IA deixou pronto para a equipe. */
  registerRequest?(summary: string, intent: string): Promise<void>;
  /**
   * Modo autônomo: abre a OS no IXC para o pedido técnico pronto. Devolve o número só quando o
   * IXC criou (ou já havia uma aberta); qualquer outro desfecho deixa a ficha para a equipe.
   */
  openServiceOrder?(intent: string): Promise<{ id: string; existing?: boolean } | { needsCpf: true } | { chooseFrom: Array<{ contractId: string; label: string }> } | undefined>;
  /** Modo autônomo: o modelo pediu o desbloqueio de confiança; a triagem confere tudo e devolve o texto do desfecho. */
  trustUnlock?(promisedDate?: string, currentText?: string): Promise<{ status: string; text: string } | undefined>;
  record(entry: { intent: string; source: string; confidence: number; clarifying: boolean; delivered: boolean; protocolIncluded: boolean; handoff?: boolean }): Promise<void>;
}

/**
 * Um turno que a triagem conduz sem o pipeline: a pergunta do assunto, o pedido
 * do CPF, a conferência do titular. `after` recebe se o texto chegou ao cliente
 * — "a IA pediu o CPF" só é verdade se o pedido saiu.
 */
export interface TriageTurn {
  text: string;
  /** Desfecho quando o texto sai; sem envio, é sugestão. */
  status: string;
  intent: Intent;
  /** Como o turno aparece na auditoria ("Pedido do CPF ENVIADO…"). */
  label: string;
  clarifying?: boolean;
  /** Vai como lista clicável; o histórico guarda o texto e as opções numeradas. */
  interactive?: InteractiveList;
  /** A frase passa para o atendente. Sem valor, vale `promisesHuman(text)`. */
  handoff?: boolean;
  /** Encaminhamento que a triagem já registrou e que deve contar nas métricas. */
  handoffReason?: string;
  /** O atendimento já tem pedido registrado: a despedida não tira a conversa da fila da equipe. */
  keepInQueue?: boolean;
  storedCustomerText?: string;
  after?(delivered: boolean, messageId?: string): Promise<void>;
}

type Delivery = { sent: true; messageId?: string; text?: string } | { sent: false; failure?: Extract<AutoReplyDelivery, { sent: false }> };

/**
 * Antes, com a resposta automática ligada, a resposta era gravada como enviada
 * sem que nada saísse quando ninguém do outro lado a enviava — e a tela afirmava
 * que o cliente tinha recebido. Aqui a gravação passa a seguir o envio.
 */
async function deliver(options: ChannelOptions, input: ChannelMessageInput, text: string, interactive?: InteractiveList): Promise<Delivery> {
  if (!options.autoReply) return { sent: false };
  if (!options.send) return { sent: true };
  try {
    const delivery = await options.send({ conversationId: input.externalConversationId, text, inboundMessageId: input.idempotencyKey, ...(interactive ? { interactive } : {}) });
    return delivery.sent ? delivery : { sent: false, failure: delivery };
  } catch {
    // Quem envia não deveria lançar; se lançou, não dá para afirmar nem que saiu nem que não.
    return { sent: false, failure: { sent: false, outcome: "unknown", reason: "Erro inesperado no envio automático." } };
  }
}

/**
 * O que o canal enviou leva o `wamid` (casa o recibo de entrega) e o autor da IA; o que o
 * n8n diz ter enviado fica sem autor — não registrado. `ia-agente` = a IA atendeu (sai da
 * fila); `ia` = primeira resposta ou passagem para o atendente (fica na fila).
 */
const sentFields = (delivery: Delivery, sender: string = AI_SENDER): Pick<ChannelMessageRow, "externalMessageId" | "sentBy"> =>
  delivery.sent && delivery.messageId ? { externalMessageId: delivery.messageId, sentBy: sender } : {};

/** O modo autônomo está valendo nesta fala: a IA fala (`autoReply`) e conduz a conversa. */
const agentMode = (options: ChannelOptions) => !!options.doubtBot?.agent && options.autoReply;
/** Quem assina a resposta da IA: `ia-agente` tira da fila; depois de passar ao atendente, nada tira. */
const agentSender = (options: ChannelOptions, handoff: boolean) =>
  agentMode(options) && !handoff && !options.doubtBot?.handedOff ? AI_AGENT_SENDER : AI_SENDER;

/** A falha do envio automático tem linha própria na auditoria: "a IA tentou responder e não conseguiu" precisa ser achável. */
async function auditFailure(repository: ChannelRepository, input: ChannelMessageInput, delivery: Delivery, text: string): Promise<void> {
  if (delivery.sent || !delivery.failure) return;
  const { outcome, reason } = delivery.failure;
  await repository.audit({
    correlationId: input.correlationId,
    entity: `conversation:${input.externalConversationId}`,
    action: outcome === "blocked" ? "whatsapp.autoreply.blocked" : "whatsapp.autoreply.failed",
    result: outcome,
    reason: `Resposta automática NÃO enviada: ${sanitizeHandoffText(reason)} Ficou como sugestão: "${sanitizeHandoffText(text).slice(0, 180)}"`,
  });
}

/**
 * As falas que o classificador recebe como contexto. Sugestão fica de fora: o
 * cliente nunca a viu, então ela não faz parte do que foi dito.
 */
export function contextForClassifier(rows: ChannelMessageRow[], now = Date.now()): ChatMessage[] {
  return rows
    .filter((row) => row.role !== SUGGESTION_ROLE)
    // Sem carimbo de data não há como afirmar que é antiga; fica.
    .filter((row) => !row.createdAt || !Number.isFinite(Date.parse(row.createdAt)) || now - Date.parse(row.createdAt) <= LLM_CONTEXT_MAX_AGE_MS)
    .slice(-LLM_CONTEXT_TURNS)
    .map(({ role, content }) => ({ role: role === "agent" ? "agent" : "customer", content }));
}

/** Support memory is bounded separately from the paid classifier context.
 * Only recorded conversation turns count; unsent suggestions never consume it.
 * Unknown timestamps retain the existing compatibility policy, not delivery proof.
 */
export function contextForSupport(rows: ChannelMessageRow[], now = Date.now()): ChatMessage[] {
  return rows.filter((row) => row.role !== SUGGESTION_ROLE)
    .filter((row) => !row.createdAt || !Number.isFinite(Date.parse(row.createdAt)) || now - Date.parse(row.createdAt) <= LLM_CONTEXT_MAX_AGE_MS)
    .slice(-MAX_HISTORY)
    .map(({ role, content }) => ({ role: role === "agent" ? "agent" : "customer", content }));
}

export interface ChannelRepository {
  findIdempotent(idempotencyKey: string): Promise<ChannelResponse | undefined>;
  getHistory(channel: string, externalConversationId: string): Promise<ChannelMessageRow[]>;
  saveMessages(channel: string, externalConversationId: string, messages: ChannelMessageRow[]): Promise<void>;
  saveIdempotency(idempotencyKey: string, channel: string, externalConversationId: string, response: ChannelResponse): Promise<void>;
  /** Sem `action`, é o registro do atendimento (`channel.message.processed`). */
  audit(entry: ChannelAuditEntry): Promise<void>;
}

export interface ChannelAuditEntry { correlationId: string; entity: string; result: string; reason: string; action?: string }

export interface ChannelMessageInput {
  externalConversationId: string; text: string; idempotencyKey: string; correlationId: string;
  /** O que fica gravado como fala do cliente, quando difere do texto que a IA lê (áudio transcrito: "[Áudio transcrito] …"). */
  storedText?: string;
}

/**
 * Captação de lead (issue #17): chamada quando chega mensagem de quem **não é
 * cliente**. Injetada porque o canal não deve conhecer o CRM nem o IXC — e
 * porque os testes do canal precisam rodar sem nenhum dos dois.
 *
 * Nunca derruba o atendimento: registrar oportunidade comercial é secundário
 * diante de responder a quem escreveu.
 */
export type LeadCapture = (input: { contactKey: string; text: string }) => Promise<unknown>;

const CASE_PREFIX = "Sobre seu chamado:";
const foldedTicketText = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
const CASE_WORD = /\b(?:chamado|ordem de servico|o\.s\.|visita|tecnico|protocolo)\b/;
const TIME_QUESTION = /\b(?:que horas|qual (?:o )?horario|a que horas|quando (?:vem|chega|vai vir|vai vim)|vai ser (?:quando|hoje|amanha))\b/;
const STATUS_WORD = /\b(?:previsao|status|retorno|novidade|sobre|em aberto|aberto|andamento|vai (?:vir|vim)|quando|que horas|ninguem (?:me )?responde)\b/;

export function queuedTicketFollowupKind(text: string): "status" | "explicit" | "related" | "greeting" | undefined {
  const value = foldedTicketText(text);
  if (!value || value.length > 180 || /\b(?:pix|boleto|cpf|cnpj|pagamento|paguei|fatura|cobranca|desbloqueio|desbloquear|cancelar|reagendar|abra|abrir|criar|fecha|fechar)\b/.test(value) || /\d{7,}/.test(value)) return;
  if (CASE_WORD.test(value) && STATUS_WORD.test(value)) return "explicit";
  if (TIME_QUESTION.test(value)) return "related";
  if (/\b(?:qual (?:e )?a previsao|tem (?:alguma )?(?:previsao|novidade)|algum retorno|alguma novidade|como (?:ta|esta|ficou) (?:o|meu) (?:chamado|atendimento)|status (?:do|da|de) (?:chamado|atendimento|visita)|quando (?:(?:o tecnico|a equipe) )?(?:vem|chega|vai vir)|vai (?:vir|vim) (?:hoje|amanha)|continu[ao] (?:sem (?:internet|conexao)|igual)|ainda (?:to|estou|ta) sem (?:internet|conexao)|ninguem (?:me )?responde|podem me responder)\b/.test(value)) return "status";
  if (publicGreeting(text)) return "greeting";
}

export const isQueuedTicketFollowup = (text: string) => !!queuedTicketFollowupKind(text);

export function queuedTicketAnchor(rows: ChannelMessageRow[], now: number, quotedId?: string | null): boolean {
  const row = [...rows].reverse().find(r => r.role !== "suggestion");
  const at = Date.parse(row?.createdAt ?? "");
  return !!row && row.role === "agent" && row.sentBy === AI_SENDER && row.content.startsWith(CASE_PREFIX) &&
    !!row.externalMessageId && (!quotedId || quotedId === row.externalMessageId) &&
    now >= at && now - at < 10 * 60_000;
}

export function queuedTicketReply(current: NonNullable<ChannelOptions["queuedStatusOnly"]>, at: Date) {
  if (!current.open) return `${CASE_PREFIX} entendo que você queira uma atualização. Não encontrei um chamado aberto por aqui e não abri outro.`;
  const isTechnical = current.queue === "tecnico";
  const isFinance = current.queue === "financeiro";
  const afterHours = !isBusinessHours(at);
  const team = isFinance ? "Financeiro" : isTechnical ? "suporte técnico"
    : current.queue === "comercial" ? "Comercial" : "atendimento";
  const protocol = current.protocol && /^\d{14}$/.test(current.protocol) ? `\n\nProtocolo do atendimento: ${current.protocol}` : "";
  if (isFinance) {
    const status = current.withTeam
      ? "Seu chamado está na fila do Financeiro pra uma atendente conferir o que aconteceu."
      : "Seu chamado com o Financeiro continua aberto.";
    const hours = afterHours
      ? ` O atendimento do Financeiro volta ${nextOpeningText(at)}. Ainda não tenho um horário de retorno confirmado.`
      : "";
    return `${CASE_PREFIX} entendo que você queira uma posição. ${status}${hours}${protocol}`;
  }
  const status = current.withTeam ? `Seu atendimento segue na fila do ${team}.`
    : isTechnical ? "Seu atendimento técnico segue aberto."
    : current.queue === "comercial" ? "Seu atendimento com o Comercial segue aberto." : "Seu atendimento segue aberto.";
  const hours = afterHours ? isTechnical
    ? ` O suporte volta ${nextOpeningText(at)}. Esse é o horário do suporte, não da visita.`
    : ` A equipe do ${team} volta ${nextOpeningText(at)}.`
    : "";
  const pending = isTechnical ? " Ainda não tenho um horário de visita pra te passar." : " Ainda não tenho um prazo de retorno pra te passar.";
  return `${CASE_PREFIX} sei que é chato ficar sem uma previsão. ${status}${hours}${pending}${protocol}`;
}

/** Pedido explícito e inteiro; menção, negação e pedidos mistos não acionam este atalho. */
export function isDirectHumanRequest(text: string) {
  const v = foldedTicketText(text).replace(/[.!?,]+/g, " ").replace(/\s+/g, " ").trim();
  return v.length <= 150 && /^(?:(?:oi|ola|bom dia|boa tarde|boa noite) )?(?:por favor )?(?:(?:quero|preciso|gostaria de|posso|prefiro) (?:de )?falar (?:com )?|(?:me )?(?:passa|passe|transfere|transfira) (?:pra |para )?|(?:chama|chame) )(?:(?:um|uma|o|a) )?(?:atendente|humano|humana|pessoa|supervisor|supervisora)(?: por favor)?$/.test(v);
}

export async function processChannelMessage(
  repository: ChannelRepository,
  input: ChannelMessageInput,
  metrics?: SupportMetricsRepository,
  options: ChannelOptions = { autoReply: false },
  captureLead?: LeadCapture,
): Promise<ChannelResponse> {
  // CPF/CNPJ do cliente nunca é gravado (a conferência usa o número na hora): o histórico guarda "[documento omitido]".
  const stored = maskDocuments(input.storedText ?? input.text);
  if (stored !== (input.storedText ?? input.text)) input = { ...input, storedText: stored };
  const existing = await repository.findIdempotent(input.idempotencyKey);
  if (existing) return existing;
  if (options.directHumanEnabled && options.triage?.requestHuman && isDirectHumanRequest(input.text)) {
    const sameQueue = await options.triage.requestHuman().catch(() => undefined);
    const handoff = !!sameQueue;
    const protocol = sameQueue?.protocol && /^\d{14}$/.test(sameQueue.protocol) ? `\n\nProtocolo do atendimento: ${sameQueue.protocol}` : "";
    const team = sameQueue?.queue === "tecnico" ? " do Suporte" : sameQueue?.queue === "financeiro" ? " do Financeiro"
      : sameQueue?.queue === "comercial" ? " do Comercial" : " de Atendimento";
    const reply = handoff
      ? `Claro. Seu atendimento já está na fila${team} para uma pessoa continuar por aqui.${protocol}`
      : "Entendi que você quer falar com uma pessoa. Não consegui confirmar o encaminhamento agora.";
    if (!options.autoReply || !options.send || !!aiReplyLimit(await repository.getHistory(CHANNEL_NAME, input.externalConversationId).catch(() => []), options.now ?? Date.now())) {
      if (handoff) return holdActionTurn(repository, input, options, "pedido direto registrado na fila humana");
      const response = { response: null, autoReply: false, status: "human_queue_unconfirmed", handoff: false, correlationId: input.correlationId };
      await repository.saveMessages(CHANNEL_NAME, input.externalConversationId, [{ role: "customer", content: input.storedText ?? input.text, correlationId: input.correlationId, externalMessageId: input.idempotencyKey }]);
      await repository.saveIdempotency(input.idempotencyKey, CHANNEL_NAME, input.externalConversationId, response);
      return response;
    }
    return triageTurn(repository, input, metrics, { ...options, triage: undefined }, {
      text: reply, intent: "human_handoff", status: handoff ? "human_queue_confirmed" : "human_queue_unconfirmed",
      label: "Pedido direto de atendente", handoff, handoffReason: handoff ? "customer_requested_human" : undefined, keepInQueue: true,
    }, { intent: "human_handoff", confidence: 1, source: "flow" });
  }
  // Teto de respostas da IA por número (`ai-usage-limit-shared.ts`): antes de qualquer caminho que chame o modelo.
  if (options.autoReply) {
    const limit = aiReplyLimit(await repository.getHistory(CHANNEL_NAME, input.externalConversationId).catch(() => []), options.now ?? Date.now());
    if (limit) {
      if (limit.noticeSent) return holdActionTurn(repository, input, options, "teto de respostas da IA por número já avisado");
      await repository.audit({
        correlationId: input.correlationId, entity: `conversation:${input.externalConversationId}`, action: "whatsapp.ai.rate_limited", result: "blocked",
        reason: `Teto de respostas da IA atingido (${limit.count} ${limit.window === "hour" ? "na última hora" : "nas últimas 24 horas"}): a IA avisou e pausou; a conversa fica com a equipe.`,
      }).catch(() => undefined);
      return currentTurnClarification(repository, input, metrics, options, AI_LIMIT_TEXT, true);
    }
  }
  if (options.queuedStatusOnly) {
    if (!options.autoReply || !options.send) return holdActionTurn(repository, input, options, "atendimento em fila; resposta automática indisponível");
    const now = options.now ?? Date.now();
    const history = await repository.getHistory(CHANNEL_NAME, input.externalConversationId).catch(() => undefined);
    if (!history) return holdActionTurn(repository, input, options, "histórico indisponível para confirmar resposta de fila");
    const last = [...history].reverse().filter(row => row.role !== "suggestion").slice(0, 2);
    const at = Date.parse(last[0]?.createdAt ?? "");
    if (last[0]?.role === "agent" && last[0].content.startsWith(CASE_PREFIX) && last[1]?.role === "customer" &&
        foldedTicketText(last[1].content) === foldedTicketText(input.text) && now >= at && now - at < 2 * 60_000)
      return holdActionTurn(repository, input, options, "posição na fila já informada para a mesma pergunta");
    return currentTurnClarification(repository, input, metrics, options, queuedTicketReply(options.queuedStatusOnly, new Date(now)), true);
  }
  const greeting = publicGreeting(input.text);
  const handedOff = options.doubtBot?.handedOff || options.trustActionUnavailable === "ticket_handoff";
  const heldTrust = handedOff && !greeting && currentTrustRequest(input.text, [], options.now ?? Date.now());
  if (handedOff && (greeting || heldTrust)) {
    // No horário, o atendente vê a fila e responde (silêncio de propósito, para não repetir ação antiga). Fora do
    // horário não há ninguém: a IA atende sozinha (decisão de 25/11) e diz onde está o pedido e quando a equipe volta.
    const context = agentMode(options) ? options.triage?.context?.() : undefined;
    if (context?.offHours && context.resumesAt) {
      const daypart = greeting ? explicitSupportDaypart(greeting) : undefined;
      const hello = daypart ? `${daypart.charAt(0).toUpperCase()}${daypart.slice(1)}! ` : greeting ? "Olá! " : "";
      const where = `Seu atendimento está registrado${context.protocol ? ` no protocolo ${context.protocol}` : ""}, e a equipe da BBNET continua ${context.resumesAt}, por aqui.`;
      const next = heldTrust ? " Se quiser pagar agora, escreva \"segunda via\" que eu mando o PIX." : " Enquanto isso, posso ajudar em mais alguma coisa?";
      return currentTurnClarification(repository, input, metrics, options, `${hello}${where}${next}`, true);
    }
    return holdActionTurn(repository, input, options, "atendimento com a equipe, cumprimento ou pedido de liberação no horário comercial");
  }
  const emergency = options.technicalEmergency;
  if (emergency && greeting)
    return processProtectedTechnicalTurn(repository, input, { ...emergency, replyKind: "greeting" });
  if (greeting && agentMode(options)) {
    const daypart = explicitSupportDaypart(greeting);
    const opened = daypart ? daypart.charAt(0).toUpperCase() + daypart.slice(1) : "Olá";
    return currentTurnClarification(repository, input, metrics, options, `${opened}! Aqui é o suporte da BBNET 😊 Como posso te ajudar?`);
  }
  if (emergency && explicitUnverifiedOrderFollowup(input.text))
    return processProtectedTechnicalTurn(repository, input, { ...emergency, reviewReason: "guard_unverified_os_followup" });
  const complaint = emergency && currentTechnicalComplaint(input.text);
  if (emergency?.pilot) {
    const observation = extractCurrentTechnicalPilot(input.text);
    if (observation) {
      const pilotPlan = choosePilotStep(observation);
      return processProtectedTechnicalTurn(repository, input, pilotPlan ? {
        ...emergency, pilotPlan,
        complaint: complaint ? { kind: "frustrated", report: pilotPlan.report } : undefined,
      } : { ...emergency, reviewReason: emergency.reviewReason ?? "guard_pilot_review" });
    }
  }
  if (emergency && complaint) {
    return processProtectedTechnicalTurn(repository, input, complaint.kind === "review"
      ? { ...emergency, reviewReason: emergency.reviewReason ?? "guard_current_complaint_needs_review" }
      : { ...emergency, complaint });
  }
  if (emergency && publicTechnicalQuestion(input.text)) return processProtectedTechnicalTurn(repository, input, emergency);

  // Only otherwise unhandled words may answer a proven recent technical question.
  const isProtectedInput = emergency && protectedTechnicalIntent(analyzeIntent(input.text).intent);
  if (emergency && isProtectedInput && !emergency.continuation) return processProtectedTechnicalTurn(repository, input, emergency);
  const storedHistory = await repository.getHistory(CHANNEL_NAME, input.externalConversationId);
  if (emergency?.continuation) {
    const anchored = await technicalContinuity(repository, storedHistory, input, emergency.continuation.sentAt, undefined, emergency.continuation.replyToMessageId, emergency.pilot, emergency.pilotRedLightLabel, emergency.pilotLosGuidance);
    if (anchored) return processProtectedTechnicalTurn(repository, input, emergency, anchored);
  }
  if (emergency?.pilot && isPossiblePilotAnswer(input.text, emergency.pilotRedLightLabel))
    return processProtectedTechnicalTurn(repository, input, { ...emergency, reviewReason: emergency.reviewReason ?? "guard_pilot_review" });
  if (emergency && isProtectedInput) return processProtectedTechnicalTurn(repository, input, emergency);
  const lastReply = [...storedHistory].reverse().find(row => row.role === "agent");
  const now = Date.now();
  const lastReplyAt = Date.parse(lastReply?.createdAt ?? "");
  if (emergency && lastReply && isAiSender(lastReply.sentBy)
    && lastReplyAt <= now && now - lastReplyAt <= LLM_CONTEXT_MAX_AGE_MS) {
    if (ambiguousTechnicalReference(input.text) && previousTechnicalAssertion(lastReply.content))
      return processProtectedTechnicalTurn(repository, input, { ...emergency, reviewReason: "guard_referred_technical_claim" });
    if (safeTechnicalModelQuestion(lastReply.content)) return processProtectedTechnicalTurn(repository, input, emergency);
  }
  if (emergency && protectedTechnicalIntent(emergency.priorIntent))
    return processProtectedTechnicalTurn(repository, input, emergency);

  // Context isolation only; keep the immutable original transcript/audit intact.
  const historyRows = emergency
    ? storedHistory.filter(row => row.role !== "agent" || !isAiSender(row.sentBy) || !previousTechnicalAssertion(row.content))
    : storedHistory;

  // A captação de lead permanece no fluxo existente, fora do recorte técnico.
  if (captureLead) {
    await captureLead({ contactKey: input.externalConversationId, text: input.text }).catch(() => undefined);
  }
  // Sugestão não é turno de conversa: o cliente nunca a viu, então ela não entra
  // no histórico que a IA usa para decidir o próximo passo.
  const history: ChatMessage[] = historyRows.filter((row) => row.role !== SUGGESTION_ROLE).slice(-MAX_HISTORY) as ChatMessage[];

  const lastAgentMessage = [...historyRows].reverse().find((row) => row.role === "agent")?.content;
  const csatScore = isAwaitingCsat(lastAgentMessage) ? parseCsatScore(input.text) : null;

  // Resposta à pergunta de avaliação: registra a nota e encerra, sem acionar o pipeline.
  if (csatScore !== null) {
    await metrics?.saveRating({
      channel: CHANNEL_NAME,
      externalConversationId: input.externalConversationId,
      score: csatScore,
    });
    // Mesmo o agradecimento é mensagem enviada ao cliente: com resposta
    // automática desligada, a nota é registrada e nada sai daqui.
    const thanks = await deliver(options, input, CSAT_THANKS);
    await repository.saveMessages(CHANNEL_NAME, input.externalConversationId, [
      { role: "customer", content: input.storedText ?? input.text, correlationId: input.correlationId, externalMessageId: input.idempotencyKey },
      { role: thanks.sent ? "agent" : SUGGESTION_ROLE, content: thanks.sent ? thanks.text ?? CSAT_THANKS : CSAT_THANKS, correlationId: input.correlationId, ...sentFields(thanks) },
    ]);
    const rated: ChannelResponse = {
      response: thanks.sent ? CSAT_THANKS : null,
      autoReply: thanks.sent,
      suggestion: thanks.sent ? undefined : CSAT_THANKS,
      status: "rated",
      handoff: false,
      correlationId: input.correlationId,
      ...(thanks.sent && thanks.messageId ? { externalMessageId: thanks.messageId } : {}),
    };
    await repository.saveIdempotency(input.idempotencyKey, CHANNEL_NAME, input.externalConversationId, rated);
    await repository.audit({
      correlationId: input.correlationId,
      entity: `conversation:${input.externalConversationId}`,
      result: `csat:${csatScore}`,
      reason: "Avaliação de atendimento recebida via canal n8n/WhatsApp",
    });
    await auditFailure(repository, input, thanks, CSAT_THANKS);
    return rated;
  }

  // A resposta a um pedido da IA (o CPF) é conduzida pela triagem, sem classificador.
  const intercepted = await options.triage?.intercept?.(input.text, { autoReply: options.autoReply });
  if (intercepted) return triageTurn(repository, intercepted.storedCustomerText ? { ...input, storedText: intercepted.storedCustomerText } : input, metrics, options, intercepted, { intent: intercepted.intent, confidence: 1, source: "flow" });

  // Robô de outra empresa respondendo ao nosso aviso (01/12: "Horário de atendimento: …", "Licia agradece seu
  // contato"): ganhava protocolo e resposta, e os dois robôs conversariam entre si. Guarda no histórico, sem responder.
  if (options.automatedSender) return holdActionTurn(repository, input, { ...options, holdActionInbound: undefined }, "resposta automática de outra empresa");
  // "Obrigado!" às boas-vindas não é atendimento: cortesia, sem protocolo (a rota nem abriu atendimento). Vale sempre
  // que a IA fala — também fora do horário sem o modo autônomo, que antes mandava o menu inteiro a um "Óia que legal!!".
  if (options.afterDispatch && options.autoReply && isDispatchQuestion(input.text)) {
    return triageTurn(repository, input, metrics, options, { text: DISPATCH_QUESTION_REPLY, status: AUTO_REPLIED_STATUS, intent: "general_information", label: "Explicação do aviso enviado pela BBNET", handoff: false }, { intent: "general_information", confidence: 1, source: "flow" });
  }
  if (options.afterDispatch && options.autoReply && isCourtesyAfterDispatch(input.text)) {
    return triageTurn(repository, input, metrics, options, { text: dispatchCourtesy(options.afterDispatch), status: AUTO_REPLIED_STATUS, intent: "general_information", label: "Resposta de cortesia a mensagem enviada pela BBNET", handoff: false }, { intent: "general_information", confidence: 1, source: "flow" });
  }
  // Pergunta depois das boas-vindas: uma resposta com o aviso da OS; depois, silêncio (a equipe vê na fila). Sem protocolo.
  if (options.afterDispatch === "welcome" && agentMode(options)) {
    if (options.afterDispatchAnswered) return holdActionTurn(repository, input, { ...options, holdActionInbound: undefined }, "boas-vindas já respondida uma vez");
    return welcomeQuestionTurn(repository, input, metrics, options, historyRows);
  }

  // O assunto escolhido no menu da triagem dispensa o classificador: o cliente disse.
  const menuIntent = options.triage?.menuChoice(input.text);

  // Modo autônomo: "obrigado" e "ok" ganham cortesia, não o menu de assuntos.
  // Só agradecimento: "ok"/"sim" no meio da triagem é resposta a uma pergunta da IA, e quem tem o contexto é o modelo.
  // Com o pedido já registrado, "ok" também é despedida: sem isso o modelo recebia o "ok" e repetia a ficha inteira.
  // Segunda via já entregue (titular confirmado, fatura e PIX enviados): "ta blz" é despedida, como depois do pedido registrado.
  const registered = !!options.triage?.context?.().registered || !!options.triage?.context?.().selfServiceDone;
  const courtesy = !menuIntent && agentMode(options) && (THANKS.test(input.text.trim()) || (registered && isFarewell(input.text))) ? courtesyReply(input.text) ?? "Combinado! Se precisar de mais alguma coisa, é só me chamar." : undefined;
  if (courtesy) {
    return triageTurn(repository, input, metrics, options, { text: courtesy, status: AUTO_REPLIED_STATUS, intent: "general_information", label: "Resposta de cortesia", handoff: false, keepInQueue: registered }, { intent: "general_information", confidence: 1, source: "flow" });
  }
  // Classifica antes de rodar o pipeline: sem chave configurada isto cai na
  // regex e o comportamento é idêntico ao de antes. O contexto é o que o
  // modelo precisa para entender "sim" e "continua igual".
  const classified: Classification = menuIntent
    ? { intent: menuIntent, confidence: 1, source: "menu" }
    : await classifyIntent(input.text, llmConfigFromEnv(), undefined, contextForClassifier(historyRows));

  // A classificação tardia não deve escapar para diagnóstico/autoatendimento.
  if (emergency && protectedTechnicalIntent(classified.intent)) return processProtectedTechnicalTurn(repository, input, emergency);

  // Sem certeza do assunto, a IA pergunta — mas só quando é ela quem fala. No
  // modo observação o atendente lê a conversa e não precisa de menu.
  const clarification = !menuIntent && options.autoReply ? options.triage?.clarification(classified) : undefined;
  if (clarification) {
    return triageTurn(repository, input, metrics, options, { text: clarification.text, interactive: clarification.interactive, status: CLARIFYING_STATUS, intent: classified.intent, label: "Pergunta do assunto", clarifying: true }, classified);
  }

  // Assunto com autoatendimento (segunda via): pedir o CPF ou conferir o titular
  // no lugar da resposta aprovada, que só promete um atendente.
  const step = await options.triage?.afterClassify?.(classified, { text: input.text, autoReply: options.autoReply });
  if (step) return triageTurn(repository, input, metrics, options, step, classified);

  // O robô do n8n responde. No modo autônomo ele **conduz o atendimento**: todo assunto passa por
  // ele com o roteiro do assunto (`agentTask`) e o que o sistema sabe — resolve, ou pergunta o que
  // falta até o pedido ficar pronto para a equipe. Fatura de cliente identificado fica com o fluxo
  // do CPF. Fora do modo autônomo: só dúvida, uma vez, quando a IA não fala por outro caminho.
  const agent = agentMode(options);
  const context = agent ? options.triage?.context?.() : undefined;
  // O assunto do atendimento guia a conversa: "de manhã" ou "sim" no meio da triagem não troca o assunto.
  const confident = classified.source === "menu" || (classified.confidence >= CLARIFY_BELOW && classified.intent !== "general_information");
  const topic = (agent && !confident && context?.topic ? context.topic : classified.intent) as Intent;
  // A cor sem a sigla da luz não identifica a falha, nem é autorização para abrir ordem.
  // A confirmação tem que pertencer à pergunta que o cliente acabou de receber, neste protocolo.
  if (agent && options.autoReply && !handedOff && !context?.registered &&
      context?.topic?.startsWith("technical_") && context.openedAt) {
    const last = currentTicketRows(historyRows, context.openedAt).filter(row => row.role === "customer" || row.role === "agent").at(-1);
    if (last?.role === "agent" && last.content.includes(RED_LIGHT_CLARIFICATION) &&
        /^(?:a luz )?(?:e (?:a |o )?)?los(?: (?:esta |ta )?(?:vermelha|piscando))?[.!]*$/.test(normalizedActionText(input.text))) {
      const outage: Classification = { intent: "technical_no_connection", confidence: 1, source: "flow" };
      const checked = await options.triage?.afterClassify?.(outage, { text: input.text, autoReply: true, confirmedLosReport: true });
      return triageTurn(repository, input, metrics, options, checked ?? {
        text: "Entendi que é a luz LOS. Deixei o caso com o suporte para conferir o endereço e o sinal no IXC antes de abrir uma O.S.",
        status: "replied", intent: outage.intent, label: "Relato de LOS para conferência no IXC", handoff: true,
      }, outage);
    }
    const next = last?.role === "agent" ? redLightFollowup(input.text, last.content) : undefined;
    if (next) return triageTurn(repository, input, metrics, options, {
      text: next, status: "waiting_customer", intent: context.topic as Intent, label: "Confirmar qual luz está vermelha",
      clarifying: true, handoff: false,
    }, { intent: context.topic as Intent, confidence: 1, source: "flow" });
  }
  const botAnswers = !!options.doubtBot && (agent
    ? !(AGENT_FLOW_INTENTS.has(topic) && context?.identified)
    : !options.autoReply && !menuIntent && DOUBT_INTENTS.has(classified.intent));
  if (botAnswers && options.doubtBot) {
    // Quem escolheu "2" no menu perguntou pelo assunto da opção, não pelo número.
    const question = menuIntent ? TRIAGE_MENU.find((option) => option.intent === menuIntent)?.label ?? input.text : input.text;
    const answered = agent
      ? await doubtBotTurn(repository, input, metrics, options, options.doubtBot, { ...classified, intent: topic }, contextForSupport(historyRows).slice(-AGENT_HISTORY_TURNS), question,
        { task: agentTask(topic, { identified: context?.identified, offHours: context?.offHours }), facts: context?.facts ?? [], rows: historyRows })
      : await doubtBotTurn(repository, input, metrics, options, options.doubtBot, classified, contextForClassifier(historyRows), question);
    if (answered) return answered;
  }

  // Cumprimento ou pedido vago ("oi") no horário comercial: o robô também pergunta o assunto,
  // como faria alguém atendendo. É o mesmo menu da triagem; a resposta do cliente a ele vira
  // assunto e segue para o atendente (os autoatendimentos continuam atrás de `autoReply`).
  if (!options.autoReply && options.doubtBot && !menuIntent) {
    const asking = options.triage?.clarification(classified);
    if (asking) {
      return triageTurn(repository, input, metrics, { ...options, autoReply: true, send: options.doubtBot.send }, {
        text: asking.text, interactive: asking.interactive, status: CLARIFYING_STATUS, intent: classified.intent, label: "Pergunta do assunto", clarifying: true,
      }, classified);
    }
  }

  const result = runAgentPipeline(input.text, history, {
    channel: "whatsapp",
    intentOverride: { intent: classified.intent, confidence: classified.confidence },
  });
  await traceAgentResult(result, { channel: CHANNEL_NAME, correlationId: input.correlationId });

  // O pipeline decide intenção, transbordo e desfecho; o **texto** que sai pelo
  // canal é a resposta aprovada da intenção. O do pipeline é de homologação
  // ("preparei a segunda via fictícia") e não pode chegar a um cliente real.
  const resolvedReply = resolveSupportReply({ intent: result.intent, message: input.text, history: contextForSupport(historyRows), handoffReason: result.handoff.reason, templates: options.templates });

  const opened = serviceOpening(resolvedReply, {
    now: options.now ?? Date.now(), priorOutput: hasPriorOutput(historyRows),
    concise: servicePreferences(input.text, contextForSupport(historyRows)).conciseOpening || !!supportRequestForOpening(input.text),
  });
  // Modo autônomo: só passa a conversa o que exige gente ou o que promete um atendente.
  // "Não entendi" (baixa confiança) não cala a IA — ela segue conversando.
  const handoff = agent && ((!!result.handoff.reason && !AGENT_KEEPS_TALKING.has(result.handoff.reason)) || promisesHuman(opened));
  // Já passada ao atendente: a resposta aprovada repetiria "um atendente vai…" a cada fala. Vira sugestão.
  const pipelineOptions = agent && options.doubtBot?.handedOff ? { ...options, autoReply: false } : options;
  // A primeira resposta do atendimento leva o protocolo no fim.
  const footer = options.triage?.footer(agent ? { handoff } : undefined);
  const approved = footer ? `${opened}

${footer}` : opened;

  // Só pede nota quando a resposta é de fato entregue — não dá para avaliar
  // um atendimento que o cliente não recebeu. E não na primeira resposta pela
  // Meta: "um atendente retorna... Antes de encerrar, avalie" se contradiz.
  const askCsat = options.autoReply && !options.send && shouldAskCsat(result.finalStatus, result.handoff.required);
  const reply = askCsat ? `${approved}\n\n${CSAT_QUESTION}` : approved;
  const delivery = await deliver(pipelineOptions, input, reply);
  // Não saiu: fica a resposta aprovada, sem a pergunta de avaliação — igual ao
  // modo observação. Saiu: fica o que o cliente recebeu.
  const content = delivery.sent ? delivery.text ?? reply : approved;
  const response = await recordTurn(repository, input, metrics, {
    content, delivery,
    status: !delivery.sent ? SUGGESTED_STATUS
      : delivery.messageId && CLAIMS_RESOLUTION.has(result.finalStatus) ? AUTO_REPLIED_STATUS
      : result.finalStatus,
    // No modo autônomo o "pede humano" da tela é a decisão da IA, não o "não entendi" do pipeline.
    intent: result.intent, handoff: agent ? handoff : result.handoff.required, handoffReason: agent && !handoff ? null : result.handoff.reason,
    classified, label: handoff ? "Resposta (passada ao atendente)" : "Resposta",
    sender: agentSender(options, handoff),
  });
  await options.triage?.record({ intent: result.intent, source: classified.source, confidence: classified.confidence, clarifying: false, delivered: delivery.sent, protocolIncluded: !!footer, handoff });
  return response;
}

const normalizedActionText = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\s+/g, " ");

const RED_LIGHT_CLARIFICATION = "Qual é a sigla escrita ao lado da luz vermelha?";

export function redLightFollowup(answer: string, previousQuestion: string): string | undefined {
  const prior = normalizedActionText(previousQuestion);
  const said = normalizedActionText(answer).replace(/[.!]+$/, "");
  if (!prior.includes("?") || !/\b(?:luz\w*|led\w*)\b/.test(prior) || !/\bvermelh\w*\b/.test(prior) ||
      /\b(?:qual|sigla|nome|escrito|los|pon|power|internet) (?:da luz|esta|ta|ao lado|diz|aparece|e que)/.test(prior) ||
      /\b(?:qual (?:e )?a? ?(?:sigla|luz)|sigla ao lado|nome da luz|o que esta escrito)\b/.test(prior)) return undefined;
  if (!/^(?:(?:a|uma|alguma) )?(?:luz(?:inha)? |led )?(?:(?:ta|esta|ficou|tem) )?vermelh[ao](?: agora)?$/.test(said)) return undefined;
  return `Entendi. Só pela cor não dá pra saber o que aconteceu na conexão. ${RED_LIGHT_CLARIFICATION}`;
}

/** As falas desde a abertura do atendimento. Sem data de abertura (ou fala sem carimbo), só as 6 últimas. */
function currentTicketRows(rows: ChannelMessageRow[], openedAt?: string): ChannelMessageRow[] {
  const since = openedAt ? Date.parse(openedAt) - 5_000 : NaN;
  if (!Number.isFinite(since)) return rows.slice(-6);
  return rows.filter((row) => !row.createdAt || Date.parse(row.createdAt) >= since);
}

/** Fala que é de problema técnico ou pedido de visita, mesmo quando o classificador pôs outro assunto (o do David ficou "fora de escopo"). */
const TECHNICAL_TALK = /\b(?:sem (?:internet|net|sinal|conexao)|(?:tudo )?sem funcionar|nao (?:funciona|esta funcionando|ta funcionando|pega)|caiu|tecnico|visita|venha aqui|vir aqui|vem aqui|manda(?:r)? alguem|fio|roteador|caixinha|luz(?:inha)? vermelha|lenta|wi-?fi)\b/;
const lastCustomerTexts = (rows: ChannelMessageRow[], count: number) => rows.filter((row) => row.role === "customer").slice(-count).map((row) => row.content);

/**
 * O cliente perdeu a paciência: CAIXA ALTA, "já falei", "o técnico não sou eu", "quantas vezes", pedido insistente de
 * alguém vir. A partir daí a IA não pergunta mais nada no pedido técnico.
 */
export function customerIrritated(text: string, rows: ChannelMessageRow[] = []): boolean {
  const letters = text.replace(/[^\p{L}]/gu, "");
  const upper = letters.replace(/[^\p{Lu}]/gu, "").length;
  const shouting = (value: string) => { const l = value.replace(/[^\p{L}]/gu, ""); return l.length >= 12 && l.replace(/[^\p{Lu}]/gu, "").length / l.length >= 0.7; };
  if (letters.length >= 12 && upper / letters.length >= 0.7 && lastCustomerTexts(rows, 3).some(shouting)) return true;
  const own = normalizedActionText(text);
  return /\b(?:ja (?:falei|disse|respondi|expliquei)|(?:o )?tecnico (?:nao )?sou eu|nao sou (?:eu )?(?:o )?tecnico|quantas vezes|de novo essa pergunta|para de perguntar|chega de pergunta|absurdo|palhacada|ridiculo|pelo amor de deus|que saco|cansei|manda (?:logo )?(?:alguem|o tecnico|um tecnico)|preciso que (?:alguem|um tecnico) venha|so (?:quero|preciso) (?:que venha|do tecnico|de um tecnico))\b/.test(own)
    || /!{3,}/.test(text);
}

/** A resposta repete uma pergunta que a IA já fez nesta conversa (mesmas palavras, quase todas). */
export function repeatsEarlierQuestion(reply: string, rows: ChannelMessageRow[]): boolean {
  if (!reply.includes("?")) return false;
  const words = (value: string) => new Set(normalizedActionText(value).replace(/[^a-z0-9 ]/g, " ").split(" ").filter((word) => word.length > 3));
  const mine = words(reply.slice(Math.max(0, reply.lastIndexOf(".", reply.indexOf("?")) + 1)));
  if (mine.size < 3) return false;
  return rows.filter((row) => row.role === "agent").slice(-6).some((row) => {
    const theirs = words(row.content);
    const shared = [...mine].filter((word) => theirs.has(word)).length;
    return shared / mine.size >= 0.6;
  });
}

/** A ficha da visita quando o IXC mostrou que o sinal não chega na casa: o período que o cliente escolheu. */
function noSignalSummary(period: NonNullable<ReturnType<typeof visitPeriodChoice>>, rows: ChannelMessageRow[]): string {
  const relato = lastCustomerTexts(rows, 3).map((value) => sanitizeHandoffText(value).replace(/\s+/g, " ").trim()).filter(Boolean).join(" / ").slice(0, 300);
  return `Sem internet: o IXC mostra que o sinal não chega na casa do cliente (visita técnica sem perguntas de reinício).\nRelato do cliente: ${relato}\nPrecisa subir em poste ou telhado: não sei\nMelhor período: ${period}`;
}

/** A ficha do pedido fechado por irritação: o relato do cliente, sem dado pessoal, e o que falta como "não sei". */
function irritatedSummary(text: string, rows: ChannelMessageRow[]): string {
  const relato = [...lastCustomerTexts(rows, 3), text].map((value) => sanitizeHandoffText(value).replace(/\s+/g, " ").trim()).filter(Boolean).join(" / ").slice(0, 400);
  return `Cliente pediu visita técnica e se irritou com as perguntas: a IA fechou o pedido com o que tinha, sem perguntar mais.\nRelato do cliente: ${relato}\nPrecisa subir em poste ou telhado: não sei\nMelhor período: qualquer`;
}
const trustRequestVerb = /\b(?:pode(?:riam?|m)?\s+(?:desbloquear|liberar)|consegue\s+(?:desbloquear|liberar)|quero\s+(?:desbloquear|liberar|o desbloqueio|a liberacao)|preciso\s+(?:desbloquear|liberar|do desbloqueio|da liberacao)|(?:libera|libere|desbloqueia|desbloqueie))\b/;
const trustTarget = /\b(?:internet|conexao|sinal|(?:por|de|em) confianca|(?:liberacao|desbloqueio) temporari[oa])\b/;
const unrelatedAction = /\b(?:nao|nem)\s+(?:(?:quero|pode|precisa|tente)\s+)?(?:me\s+)?(?:desbloquear|liberar|desbloqueie|libere|libera|desbloqueia)\b|\b(?:se eu pedir|como faco para|como funciona|o que significa|esquece|desisti|na verdade (?:quero|preciso)|era (?:so|um teste)|nao (?:e|era) para|(?:quero|manda|envie|me passa)\s+(?:(?:o|a|um|uma|meu|minha)\s+)?(?:pix|boleto|segunda via))\b|\b(?:pagando|se (?:eu )?pagar|depois (?:que|de) (?:eu )?pagar|quando (?:eu )?pagar|ja paguei|paguei|fiz o pagamento|realizei o pagamento|ja libera|liberou|desbloqueou)\b/;
/**
 * Como o cliente pede de verdade. No backup de Itabaiana (1.018 falas com "liberar"/"desbloquear") a forma acima
 * reconhecia 11%: "Pode desbloquear, por favor", "Poderia liberar hoje?", "Tem como liberar aí", "libera pra mim",
 * "Liberar por confiança" ouviam "o que você precisa agora?". Aqui o verbo basta, sem "internet" junto; a negação,
 * o "já paguei e não liberou" e a pergunta sobre como funciona continuam de fora (`unrelatedAction`).
 */
const trustRequestPhrase = /\b(?:(?:pode|poderia|podem|poderiam|puder|puderem|consegue|conseguem|conseguiria|da pra|da para|tem como|teria como|tinha como|quero|queria|gostaria de|preciso|precisava|precisaria)\s+(?:me\s+)?(?:desbloquear|liberar|o desbloqueio|a liberacao|do desbloqueio|da liberacao|de liberacao|de desbloqueio|uma liberacao|um desbloqueio)|(?:libera|libere|desbloqueia|desbloqueie)\s+(?:pra mim|para mim|ai|aqui|a internet|minha internet|a minha|por favor|hoje|agora|em confianca|por confianca)|(?:liberar|liberacao|desbloquear|desbloqueio)\s+(?:por|de|em)\s+confianca)\b|^(?:me\s+)?(?:libera|libere|desbloqueia|desbloqueie)\b|\bme\s+(?:libera|libere|desbloqueia|desbloqueie)\b/;
/** A pergunta que a IA faz quando a frase fala de liberação mas não é um pedido claro. O "sim" a ela vale como pedido. */
export const TRUST_CONFIRM_QUESTION = "Só pra eu confirmar: você quer que eu peça a liberação da sua internet em confiança? É só responder sim ou não 😊";
const confirmsTrust = /^(?:sim|isso|isso mesmo|quero|quero sim|pode|pode sim|pode ser|por favor|sim por favor|sim pode)[.! ]*$/;

export function currentTrustRequest(text: string, rows: ChannelMessageRow[], now: number): boolean {
  const current = normalizedActionText(text);
  const explicit = (value: string) => !unrelatedAction.test(value) && (trustRequestPhrase.test(value) || (trustRequestVerb.test(value) && trustTarget.test(value)));
  if (explicit(current)) return true;
  // "Sim" só vale como resposta à pergunta de confirmação, feita há pouco e vista pelo cliente.
  if (confirmsTrust.test(current)) {
    const last = rows.filter(row => row.role !== SUGGESTION_ROLE).at(-1);
    const stamp = Date.parse(last?.createdAt ?? "");
    return last?.role === "agent" && isAiSender(last.sentBy) && last.content.startsWith(TRUST_CONFIRM_QUESTION)
      && Number.isFinite(stamp) && stamp <= now && now - stamp <= 10 * 60_000;
  }
  // A bare date only continues the last explicit request and a recent visible question;
  // it never substitutes the separate verified holder's authorization.
  if (!/^(?:(?:pago|vou pagar|so consigo pagar) )?(?:amanha|depois de amanha|hoje mais tarde|outro dia|mais tarde|segunda|terca|quarta|quinta|sexta|sabado|domingo|(?:dia )?\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)[.! ]*$/.test(current)) return false;
  const [request, prompt] = rows.filter(row => row.role !== SUGGESTION_ROLE).slice(-2);
  const recent = (row: ChannelMessageRow) => {
    const stamp = Date.parse(row.createdAt ?? "");
    return Number.isFinite(stamp) && stamp <= now && now - stamp <= 5 * 60_000;
  };
  return request?.role === "customer" && prompt?.role === "agent" && isAiSender(prompt.sentBy)
    && recent(request) && recent(prompt) && explicit(normalizedActionText(request.content))
    && /\b(?:quando|qual dia|que dia)\b.*\b(?:pagar|pagamento)\b[^?]*\?/i.test(normalizedActionText(prompt.content));
}

async function holdActionTurn(repository: ChannelRepository, input: ChannelMessageInput, options: ChannelOptions, reason = "sem motivo informado"): Promise<ChannelResponse> {
  const response = { response: null, autoReply: false, status: "human_queue_held", handoff: true, correlationId: input.correlationId };
  // Guardar sem responder deixava zero rastro (02/12: "estou sem internet" do Vinícius sumiu três vezes sem resposta nem
  // registro). Agora o motivo fica na auditoria, para dar para explicar por que a IA ficou calada.
  await repository.audit({ correlationId: input.correlationId, entity: `conversation:${input.externalConversationId}`, action: "whatsapp.inbound.held", result: "held", reason: `Mensagem guardada sem resposta da IA: ${reason}.` }).catch(() => undefined);
  if (options.holdActionInbound) {
    if (!await options.holdActionInbound(input)) return await repository.findIdempotent(input.idempotencyKey) ?? response;
  } else await repository.saveMessages(CHANNEL_NAME, input.externalConversationId, [{
    role: "customer", content: input.storedText ?? input.text, correlationId: input.correlationId, externalMessageId: input.idempotencyKey,
  }]);
  await repository.saveIdempotency(input.idempotencyKey, CHANNEL_NAME, input.externalConversationId, response);
  return response;
}

async function welcomeQuestionTurn(repository: ChannelRepository, input: ChannelMessageInput, metrics: SupportMetricsRepository | undefined, options: ChannelOptions, rows: ChannelMessageRow[]): Promise<ChannelResponse> {
  let answer = "";
  try {
    const result = await options.doubtBot?.answer({ question: input.text, intent: "general_information", history: contextForSupport(rows).slice(-AGENT_HISTORY_TURNS), task: WELCOME_TASK, facts: [] });
    if (result?.kind === "answer") answer = result.text.trim();
  } catch { /* sem resposta do modelo: sai só o aviso da OS */ }
  const text = answer ? `${answer}

${WELCOME_OS_FOOTER}` : `Recebemos sua mensagem! ${WELCOME_OS_FOOTER}`;
  const delivery = await deliver(options, input, text);
  // Fica na fila (assinatura `ia`): a pergunta de um cliente novo é para a equipe ver.
  return recordTurn(repository, input, metrics, {
    content: delivery.sent ? delivery.text ?? text : text, delivery, status: delivery.sent ? AUTO_REPLIED_STATUS : SUGGESTED_STATUS,
    intent: "general_information", handoff: true, handoffReason: null,
    classified: { intent: "general_information", confidence: 1, source: "flow" },
    label: "Resposta a cliente novo depois das boas-vindas", sender: AI_SENDER,
  });
}

async function currentTurnClarification(repository: ChannelRepository, input: ChannelMessageInput, metrics: SupportMetricsRepository | undefined, options: ChannelOptions, text: string, keepInQueue = false): Promise<ChannelResponse> {
  const delivery = await deliver(options, input, text);
  return recordTurn(repository, input, metrics, {
    content: delivery.sent ? delivery.text ?? text : text, delivery, status: delivery.sent ? AUTO_REPLIED_STATUS : SUGGESTED_STATUS,
    intent: "general_information", handoff: false, handoffReason: null,
    classified: { intent: "general_information", confidence: 1, source: "flow" },
    label: "Resposta à mensagem atual", sender: agentSender(options, keepInQueue),
  });
}

/**
 * O turno do robô de dúvidas. `undefined` = não houve resposta do robô (sem trecho
 * na base, n8n fora, texto reprovado): o canal segue o caminho normal. Falha tem
 * linha própria na auditoria; "a base não sabe" não é falha.
 */
async function doubtBotTurn(
  repository: ChannelRepository,
  input: ChannelMessageInput,
  metrics: SupportMetricsRepository | undefined,
  options: ChannelOptions,
  bot: NonNullable<ChannelOptions["doubtBot"]>,
  classified: Classification,
  history: ChatMessage[],
  question: string = input.text,
  agentInput?: { task: string; facts: string[]; rows: ChannelMessageRow[] },
): Promise<ChannelResponse | undefined> {
  // A resposta à pergunta da visita (localização ou período, depois do "sinal não chega") não depende do modelo: com ele
  // fora do ar ou dizendo "não sei", o cliente ouvia "não entendi" e a OS não saía. O fechamento logo abaixo decide.
  const early = bot.agent ? options.triage?.context?.() : undefined;
  const earlyAgent = [...currentTicketRows(agentInput?.rows ?? [], early?.openedAt)].reverse().find((row) => row.role === "agent");
  const answeringVisit = !!bot.agent && !!early && early.signal === "missing" && !early.registered && (early.topic ?? classified.intent).startsWith("technical_")
    && !!earlyAgent && (asksVisitPeriod(earlyAgent.content) || earlyAgent.content.includes(LOCATION_ASK_MARK));
  let result: DoubtBotResult;
  if (answeringVisit) result = { kind: "answer", text: "", sources: [], state: "ongoing" };
  else try { result = await bot.answer({ question, intent: classified.intent, history, ...(agentInput ? { task: agentInput.task, facts: agentInput.facts } : {}) }); } catch { result = { kind: "failed", reason: "Erro inesperado no robô de dúvidas." }; }
  if (result.kind === "failed") {
    await repository.audit({
      correlationId: input.correlationId, entity: `conversation:${input.externalConversationId}`,
      action: "whatsapp.doubtbot.failed", result: "failed",
      reason: `Robô de dúvidas (n8n) sem resposta: ${sanitizeHandoffText(result.reason)} A conversa segue para o atendente.`,
    }).catch(() => undefined);
    return undefined;
  }
  if (result.kind === "none") return undefined;

  // Pedido pronto (modo autônomo): a ficha vai para o atendimento antes de a confirmação sair — o
  // "ficou registrado" do rodapé só é dito depois de gravado. Daí a conversa fica na fila da equipe.
  // Pedido já registrado neste atendimento: não registra de novo nem repete a ficha, só confirma que está anotado.
  const trustAction = !!bot.agent && result.action === "trust_unlock";
  if (trustAction && (bot.handedOff || options.trustActionUnavailable === "ticket_handoff"))
    return holdActionTurn(repository, input, options, "pedido de liberação com o atendimento já com a equipe");
  if (trustAction && !currentTrustRequest(input.text, agentInput?.rows ?? [], options.now ?? Date.now())) {
    // Fala de liberação sem pedido claro ("mas pagando hoje já libera?"): pergunta direto. Sem falar disso ("sim" a outra
    // pergunta, mudança de assunto, recusa): o modelo inventou a ação, e a pergunta é aberta.
    const current = normalizedActionText(input.text);
    // "Liga a internet aí que amanhã eu pago" (01/12) também é pedido de liberação.
    const aboutUnlock = /liber|desbloq|confianca|\b(?:liga|ligar|religa|religar|volta|voltar) (?:a |minha |a minha )?(?:internet|net|conexao)\b/.test(current) && !/\b(?:nao|nem)\b|como funciona|o que significa|esquece|desisti/.test(current);
    return currentTurnClarification(repository, input, metrics, options, aboutUnlock ? TRUST_CONFIRM_QUESTION : "Me conta só pra eu entender direitinho: o que você precisa agora? 😊");
  }
  const already = !trustAction && !!bot.agent && result.state === "request_complete" && !!options.triage?.context?.().registered;
  // Uma ficha registrada não prova O.S., visita ou ligação. A equipe pode combinar esses detalhes por aqui.
  const technical = (options.triage?.context?.().topic ?? classified.intent).startsWith("technical_");
  if (already) result = { ...result, text: technical
    ? "Seu pedido está registrado, tá bom? A equipe de suporte pode confirmar por aqui se será necessária uma visita e combinar os detalhes com você. 💚"
    : "Já está anotado, tá bom? A equipe da BBNET continua por aqui. Se precisar de mais alguma coisa, é só me chamar.", state: "ongoing" };
  // Cliente irritado num problema técnico, ou a IA prestes a repetir uma pergunta (David, 30/11: "ESTÁ TUDO SEM
  // FUNCIONAR, E PRECISO QUE ALGUEM VENHA AQUI", "O TECNICO NÃO SOU EU NÃO", e a IA perguntou do fio de novo). Regra
  // do Vinícius (01/12): nunca repetir, e já gerar a OS. O pedido fecha com o que se sabe; o que falta vira "não sei".
  let requestIntent = classified.intent;
  let apologizeOnTechnicalClose = false;
  if (!trustAction && !!bot.agent && result.state === "ongoing" && !already && !options.triage?.context?.().registered) {
    const context = options.triage?.context?.();
    // Só as falas DESTE atendimento (teste de 01/12: um "manhã ou tarde?" de 27/11 no mesmo número fechou o pedido na
    // hora, e a ficha da OS levou áudios de 30/11 como relato).
    const rows = currentTicketRows(agentInput?.rows ?? [], context?.openedAt);
    const technicalTalk = technical || TECHNICAL_TALK.test(normalizedActionText([input.text, ...lastCustomerTexts(rows, 4)].join(" ")));
    const topic = (technical ? (context?.topic ?? classified.intent) : "technical_visit") as Intent;
    const irritated = technicalTalk && customerIrritated(input.text, rows);
    // Sem sinal na casa e a IA já perguntou o período: a resposta fecha o pedido, sem mais perguntas (a OS sai).
    const lastAgent = [...rows].reverse().find((row) => row.role === "agent");
    const periodAsked = !!lastAgent && asksVisitPeriod(lastAgent.content);
    const locationAsked = !!lastAgent && lastAgent.content.includes(LOCATION_ASK_MARK);
    const saidPeriod = visitPeriodChoice(input.text);
    // Pedimos a localização e o cliente escreveu (a localização em si chega pela rota da Meta): se já disse o período,
    // a OS sai com o endereço do cadastro; senão, a pergunta do período — sem insistir na localização.
    if (technical && context?.signal === "missing" && locationAsked && !saidPeriod) {
      result = { ...result, state: "ongoing", text: NO_LOCATION_PERIOD_TEXT };
    } else if (technical && context?.signal === "missing" && periodAsked && !saidPeriod && !irritated) {
      result = { ...result, state: "ongoing", text: visitPeriodQuestion(new Date(options.now ?? Date.now())) };
    } else if (technical && context?.signal === "missing" && (periodAsked || locationAsked) && saidPeriod) {
      requestIntent = topic;
      result = { ...result, state: "request_complete", text: "Combinado!", summary: noSignalSummary(saidPeriod, rows) };
    } else if (irritated) {
      requestIntent = topic;
      apologizeOnTechnicalClose = true;
      result = { ...result, state: "request_complete", text: "Entendi, me desculpa pelas perguntas! Já vou deixar a visita técnica registrada pra você.", summary: irritatedSummary(input.text, rows) };
    } else if (technicalTalk && repeatsEarlierQuestion(result.text, rows)) {
      // Sinal chegando e as perguntas não deram resposta satisfatória (Vinícius, 01/12): passa à atendente, sem OS.
      // Fora do horário não há atendente (a IA não repassa): o pedido fica registrado e a OS sai.
      if (context?.signal === "reaching" && !context.offHours) {
        result = { ...result, text: "Pra não te fazer perder tempo, vou pedir pra uma atendente continuar com você por aqui, tá bom? 😊" };
      } else {
        requestIntent = topic;
        result = { ...result, state: "request_complete", text: "Pra não te fazer perder tempo, já vou deixar a visita técnica registrada pra você.", summary: irritatedSummary(input.text, rows) };
      }
    }
  }
  if (!trustAction && !!bot.agent && technical && result.state === "ongoing") {
    result = { ...result, text: withLocalVisitPeriod(result.text, new Date(options.now ?? Date.now())) };
  }
  const request = !trustAction && !!bot.agent && result.state === "request_complete";
  if (request) await options.triage?.registerRequest?.(result.summary ?? result.text, requestIntent).catch(() => undefined);
  // Pedido técnico pronto: a OS sai no IXC antes da confirmação — o "abri a OS nº X" só é dito com o número na mão.
  const serviceOrder = request ? await options.triage?.openServiceOrder?.(requestIntent).catch(() => undefined) : undefined;
  // A resposta pode prometer um atendente mesmo sem pedido completo: isso também deixa a conversa na fila.
  const handoff = !trustAction && !!bot.agent && (request || already || promisesHuman(result.text));
  // Pedido de desbloqueio: o desfecho real (liberou, negou pela regra, falta o CPF) vem do sistema, não do modelo.
  if (trustAction) {
    let text: string | undefined;
    let stage: TrustActionStage = options.trustActionUnavailable ?? "hook_missing";
    if (options.triage?.trustUnlock) {
      try {
        const promisedDate = result.promisedDate && normalizedActionText(input.text).includes(normalizedActionText(result.promisedDate))
          ? result.promisedDate : undefined;
        const unlock = await options.triage.trustUnlock(promisedDate, input.text);
        text = unlock?.text;
        stage = unlock ? trustOutcomeStage(unlock.status) : options.trustActionUnavailable ?? "no_outcome";
      } catch { stage = "hook_error"; }
    }
    try { options.onTrustActionStage?.(stage); } catch { /* diagnostics do not change the response */ }
    result = { ...result, text: text ?? "Não consegui verificar a solicitação de liberação. Não tenho uma confirmação do sistema.", sources: [] };
  }
  const footer = options.triage?.footer(request ? { request: requestIntent, serviceOrder } : bot.agent ? { handoff } : undefined);
  // O desfecho tecnico vem do sistema, nao do texto livre do modelo.
  const text = footer && request && requestIntent.startsWith("technical_") ? (apologizeOnTechnicalClose ? "Entendi, me desculpa pelas perguntas!\n\n" + footer : footer)
    : footer ? `${result.text}

${footer}` : result.text;
  const delivery = await deliver({ ...options, autoReply: true, send: bot.send }, input, text);
  const sourcesText = result.sources.length ? ` (fontes: ${result.sources.map((title) => sanitizeHandoffText(title)).join("; ")})` : "";
  const label = request ? `Pedido registrado pela IA${sourcesText}` : bot.agent ? `Resposta da IA${sourcesText}` : `Resposta do robô de dúvidas${sourcesText}`;
  const response = await recordTurn(repository, input, metrics, {
    content: delivery.sent ? delivery.text ?? text : text, delivery,
    // Primeira resposta, não atendimento: não conta como resolvido e a conversa continua na fila.
    status: delivery.sent ? AUTO_REPLIED_STATUS : SUGGESTED_STATUS,
    intent: classified.intent, handoff: false, handoffReason: null, classified, label,
    // No modo autônomo a resposta do robô atendeu (a conversa sai da fila), salvo se ela passou ao atendente.
    sender: agentSender(options, handoff),
  });
  await options.triage?.record({ intent: classified.intent, source: classified.source, confidence: classified.confidence, clarifying: false, delivered: delivery.sent, protocolIncluded: !!footer, handoff });
  // Assunto resolvido e mensagem entregue: o atendimento termina aqui. Se o cliente falar de novo, abre outro, com protocolo novo.
  if (bot.agent && result.state === "resolved" && delivery.sent) await options.triage?.closeTicket?.().catch(() => undefined);
  return response;
}

/** Envia (ou sugere) e grava um turno conduzido pela triagem, com o protocolo se for a primeira fala da IA no atendimento. */
async function triageTurn(
  repository: ChannelRepository,
  input: ChannelMessageInput,
  metrics: SupportMetricsRepository | undefined,
  options: ChannelOptions,
  turn: TriageTurn,
  classified: Classification,
): Promise<ChannelResponse> {
  const agent = agentMode(options);
  const handoff = !turn.clarifying && (turn.handoff ?? promisesHuman(turn.text));
  // O aviso de horário só deixa de sair, no modo autônomo, quando a IA resolveu: lá ele se repetiria a cada fala.
  const footer = options.triage?.footer({ clarifying: !!turn.clarifying, handoff: agent ? handoff : undefined });
  const pix = turn.text.match(/\n(000201\S{20,})\s*$/);
  const text = footer ? pix ? `${turn.text.slice(0, pix.index)}\n\n${footer}\n${pix[1]}` : `${turn.text}\n\n${footer}` : turn.text;
  const delivery = await deliver(options, input, text, turn.interactive);
  // Lista clicável: o histórico mostra também as opções, que não estão no corpo.
  const shown = turn.interactive ? `${text}\n\n${listAsText(turn.interactive)}` : text;
  const response = await recordTurn(repository, input, metrics, {
    content: delivery.sent ? delivery.text ?? shown : shown, delivery, status: delivery.sent ? turn.status : SUGGESTED_STATUS,
    intent: turn.intent, handoff: !!turn.handoffReason, handoffReason: turn.handoffReason ?? null, classified, label: turn.label,
    sender: agentSender(options, handoff || !!turn.keepInQueue),
  });
  await options.triage?.record({ intent: turn.intent, source: classified.source, confidence: classified.confidence, clarifying: !!turn.clarifying, delivered: delivery.sent, protocolIncluded: !!footer, handoff: agent && handoff });
  await turn.after?.(delivery.sent, delivery.sent ? delivery.messageId : undefined).catch(() => undefined);
  return response;
}

/**
 * Grava o turno: a fala do cliente e o que a IA disse (ou só sugeriu), a
 * idempotência, a auditoria e o desfecho. A resposta e a pergunta do assunto
 * passam pelo mesmo registro — o que sai para o cliente tem um rastro só.
 */
async function recordTurn(
  repository: ChannelRepository,
  input: ChannelMessageInput,
  metrics: SupportMetricsRepository | undefined,
  turn: { content: string; delivery: Delivery; status: string; intent: string; handoff: boolean; handoffReason: string | null; classified: Classification; label: string; sender?: string },
): Promise<ChannelResponse> {
  const { content, delivery } = turn;
  await repository.saveMessages(CHANNEL_NAME, input.externalConversationId, [
    { role: "customer", content: input.storedText ?? input.text, correlationId: input.correlationId, externalMessageId: input.idempotencyKey },
    // O `wamid` da resposta é o que casa o recibo de entrega com esta linha.
    { role: delivery.sent ? "agent" : SUGGESTION_ROLE, content, correlationId: input.correlationId, ...sentFields(delivery, turn.sender) },
  ]);

  const response: ChannelResponse = {
    response: delivery.sent ? content : null,
    autoReply: delivery.sent,
    suggestion: delivery.sent ? undefined : content,
    status: turn.status,
    handoff: turn.handoff,
    correlationId: input.correlationId,
    ...(delivery.sent && delivery.messageId ? { externalMessageId: delivery.messageId } : {}),
  };

  await repository.saveIdempotency(input.idempotencyKey, CHANNEL_NAME, input.externalConversationId, response);
  const quoted = `"${sanitizeHandoffText(content).slice(0, 180)}"`;
  await repository.audit({
    correlationId: input.correlationId,
    entity: `conversation:${input.externalConversationId}`,
    result: response.status,
    // O fato mais consequente da operação é uma resposta ter saído para um
    // cliente. "Mensagem recebida" descrevia a metade inofensiva e calava a outra.
    // Sanitizado mesmo sendo texto nosso: as respostas de hoje são fixas, mas a
    // auditoria é lida por quem não participou do atendimento, e a regra do
    // projeto não abre exceção para "este caso não tem dado pessoal".
    reason: delivery.sent
      ? `${turn.label} ENVIADA ao cliente: ${quoted}`
      : delivery.failure
        ? `${turn.label} automática NÃO enviada (ver registro do envio); fica como sugestão: ${quoted}`
        : `${turn.label} apenas sugerida, não enviada: ${quoted}`,
  });
  await auditFailure(repository, input, delivery, content);
  await metrics?.saveOutcome({
    channel: CHANNEL_NAME,
    externalConversationId: input.externalConversationId,
    intent: turn.intent,
    // Sem envio, o desfecho é "sugerido": não pode entrar na conta de resolvidos.
    finalStatus: response.status,
    handoff: turn.handoff,
    handoffReason: turn.handoffReason,
    correlationId: input.correlationId,
    // Quem classificou, com quanta certeza, e qual código produziu tudo isso.
    intentSource: turn.classified.source,
    intentConfidence: Math.round(turn.classified.confidence * 100),
    intentModel: turn.classified.model ?? null,
    appVersion: appVersion(),
  });
  return response;
}

export type UnsupportedKind = "audio" | "image" | "video" | "document" | "sticker" | "location" | "contacts" | "other";

const UNSUPPORTED_LABELS: Record<UnsupportedKind, string> = {
  audio: "Áudio recebido", image: "Imagem recebida", video: "Vídeo recebido", document: "Documento recebido",
  sticker: "Figurinha recebida", location: "Localização recebida", contacts: "Contato compartilhado recebido",
  other: "Mensagem de tipo não suportado recebida",
};

/** O que o atendente lê no lugar do que a tela não sabe exibir. */
export function unsupportedMessageText(kind: UnsupportedKind, caption?: string): string {
  const base = `[${UNSUPPORTED_LABELS[kind]} — esta tela ainda não exibe esse tipo de mensagem]`;
  return caption ? `${base} Legenda: ${caption.slice(0, 500)}` : base;
}

/**
 * Áudio, foto, documento: o cliente falou, só que não em texto. Antes isso era
 * descartado em silêncio e ninguém sabia que havia alguém esperando.
 *
 * Fica registrado para o atendente, **sem** acionar a IA: não há texto para
 * classificar, e responder à legenda de uma foto como se fosse o pedido seria
 * responder a outra coisa. Também não grava desfecho — não houve atendimento.
 */
export async function recordUnsupportedMessage(
  repository: ChannelRepository,
  input: { externalConversationId: string; idempotencyKey: string; correlationId: string; kind: UnsupportedKind; caption?: string },
): Promise<ChannelResponse> {
  const existing = await repository.findIdempotent(input.idempotencyKey);
  if (existing) return existing;
  await repository.saveMessages(CHANNEL_NAME, input.externalConversationId, [
    { role: "customer", content: unsupportedMessageText(input.kind, input.caption), correlationId: input.correlationId, externalMessageId: input.idempotencyKey },
  ]);
  const response: ChannelResponse = { response: null, autoReply: false, status: "unsupported", handoff: false, correlationId: input.correlationId };
  await repository.saveIdempotency(input.idempotencyKey, CHANNEL_NAME, input.externalConversationId, response);
  await repository.audit({
    correlationId: input.correlationId,
    entity: `conversation:${input.externalConversationId}`,
    result: "unsupported",
    reason: `${UNSUPPORTED_LABELS[input.kind]} pelo canal; registrada para o atendente, sem resposta da IA`,
  });
  return response;
}

export class D1ChannelRepository implements ChannelRepository {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly db: any;
  constructor(db: unknown) { this.db = db; }
  async findIdempotent(idempotencyKey: string): Promise<ChannelResponse | undefined> {
    const rows = await this.db.select().from(channelIdempotencyKeys).where(eq(channelIdempotencyKeys.idempotencyKey, idempotencyKey)).limit(1);
    return rows[0]?.responseJson as ChannelResponse | undefined;
  }
  async getHistory(channel: string, externalConversationId: string): Promise<ChannelMessageRow[]> {
    const rows = await this.db.select().from(channelMessages)
      .where(and(eq(channelMessages.channel, channel), eq(channelMessages.externalConversationId, externalConversationId)))
      // Empate de carimbo (gravações antigas do mesmo lote): a fala do cliente vem antes da resposta.
      .orderBy(asc(channelMessages.createdAt), asc(sql`case ${channelMessages.role} when 'customer' then 0 else 1 end`));
    return rows.map((row: { role: string; content: string; correlationId: string | null; createdAt: string; sentBy: string | null; externalMessageId: string | null; deliveryStatus: string | null }) => ({
      role: row.role === "agent" ? "agent" : row.role === SUGGESTION_ROLE ? SUGGESTION_ROLE : "customer",
      content: row.content,
      // Devolvido junto porque está gravado: esconder na leitura o que o banco
      // guarda faz o duplo de teste divergir do real sem ninguém perceber.
      correlationId: row.correlationId ?? undefined,
      createdAt: row.createdAt,
      sentBy: row.sentBy ?? undefined,
      externalMessageId: row.externalMessageId ?? undefined,
      deliveryStatus: row.deliveryStatus ?? undefined,
    }));
  }
  async saveMessages(channel: string, externalConversationId: string, messages: ChannelMessageRow[]): Promise<void> {
    // Um milissegundo a mais por mensagem do lote: com o mesmo carimbo, o banco
    // devolvia a sugestão antes da fala do cliente que ela responde.
    const base = Date.now();
    await this.db.insert(channelMessages).values(messages.map((message, index) => ({
      id: randomUUID(), channel, externalConversationId, role: message.role, content: message.content,
      correlationId: message.correlationId ?? null,
      sentBy: message.sentBy ?? null, externalMessageId: message.externalMessageId ?? null,
      createdAt: new Date(base + index).toISOString(),
    })));
  }
  async saveIdempotency(idempotencyKey: string, channel: string, externalConversationId: string, response: ChannelResponse): Promise<void> {
    await this.db.insert(channelIdempotencyKeys).values({
      idempotencyKey, channel, externalConversationId, responseJson: response, createdAt: new Date().toISOString(),
    });
  }
  async audit(entry: ChannelAuditEntry): Promise<void> {
    await this.db.insert(auditEvents).values({
      id: randomUUID(), actorId: "n8n-channel", role: "system", action: entry.action ?? "channel.message.processed",
      entity: entry.entity, beforeMasked: null, afterMasked: null, reason: entry.reason,
      correlationId: entry.correlationId, result: entry.result, origin: "ia", createdAt: new Date().toISOString(),
    });
  }
}

export class MemoryChannelRepository implements ChannelRepository {
  private readonly idempotencyStore = new Map<string, ChannelResponse>();
  private readonly messageStore: Array<ChannelMessageRow & { channel: string; externalConversationId: string }> = [];
  readonly audits: ChannelAuditEntry[] = [];
  async findIdempotent(idempotencyKey: string) { return this.idempotencyStore.get(idempotencyKey); }
  async getHistory(channel: string, externalConversationId: string) {
    return this.messageStore
      .filter((m) => m.channel === channel && m.externalConversationId === externalConversationId)
      .map(({ role, content, correlationId, createdAt, sentBy, externalMessageId }) => ({ role, content, correlationId, createdAt, sentBy, externalMessageId }));
  }
  async saveMessages(channel: string, externalConversationId: string, messages: ChannelMessageRow[]) {
    // Carimbo como o banco real faz: o prazo da memória do classificador depende dele.
    const now = new Date().toISOString();
    for (const message of messages) this.messageStore.push({ ...message, createdAt: now, channel, externalConversationId });
  }
  async saveIdempotency(idempotencyKey: string, _channel: string, _externalConversationId: string, response: ChannelResponse) {
    this.idempotencyStore.set(idempotencyKey, response);
  }
  async audit(entry: ChannelAuditEntry) { this.audits.push(entry); }
}
