import { addressPartsFrom } from "./os-dispatch-shared.ts";
import { multiContractOutageQuestion } from "./connection-diagnosis-shared.ts";
import { MAX_VISIT_PILOT_CONTRACTS } from "./visit-address-pilot.ts";
import { confirmVisitAddress, visitAddressCandidate, type VisitAddressProof, type VisitPin } from "./visit-address-shared.ts";
import { NO_SIGNAL_LOCATION_TEXT } from "./location-shared.ts";
import { servicePreferences } from "../agent/service-preferences.ts";
import { analyzeIntent } from "../agent/pipeline.ts";
import { promisesPayment } from "./support-reply.ts";
import { BILLING_DISPUTE_REPLY } from "./reply-templates-shared.ts";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, lt, ne } from "drizzle-orm";
import { supportTickets } from "../../db/schema.ts";
import { currentOpticalEvidence, diagnoseConnection, opticalFindingText, signalAtHome, scopeVisitDiagnosis, type ConnectionDiagnosis, type DiagnosisInput } from "./connection-diagnosis-shared.ts";
import type { IncidentsRepository } from "./incidents-service.ts";
import type { TriageHooks, TriageTurn } from "./n8n-channel-service.ts";
import type { Intent } from "../agent/types.ts";
import { sanitizeHandoffText } from "../agent/handoff.ts";
import type { TicketIntake } from "./agent-playbook-shared.ts";
import type { AiServiceOrderInput, AiServiceOrderResult } from "./ai-service-order.ts";
import type { AiTrustUnlockInput, TrustUnlockOutcome } from "./ai-trust-unlock.ts";
import { TRUST_UNLOCK_TEXT } from "./trust-unlock-shared.ts";

/** Libera a internet em confiança no IXC pela regra da BBNET. Injetado: a triagem não conhece o IXC. */
export type TrustUnlocker = (input: AiTrustUnlockInput) => Promise<TrustUnlockOutcome>;

/** Abre a OS no IXC pelo pedido que a IA montou. Injetado: a triagem não conhece o IXC. */
export type ServiceOrderOpener = (input: AiServiceOrderInput) => Promise<AiServiceOrderResult | undefined>;
import {
  ASK_CPF_TEXT, CPF_REMINDER_TEXT, INVALID_CPF_TEXT, INVOICE_INTENTS, MAX_CPF_ATTEMPTS, MISMATCH_TEXT, UNAVAILABLE_TEXT, VERIFIED_HANDOFF_TEXT,
  billingChoiceText, selectedInvoiceText, extractDocument, type InvoicePreviewItem, type InvoiceSelfService,
} from "./invoice-self-service-shared.ts";
import {
  CLARIFY_BELOW, CLARIFY_TEXT, DIAGNOSABLE_INTENTS, IDENTIFICATION_LABELS, QUEUE_LABELS, TRIAGE_LIST, isBusinessHours, nextOpeningText, visitPeriodQuestion, visitPeriodChoice, offHoursMenuText, offHoursNote, formatProtocol, menuChoice, protocolFooter, queueForIntent,
  type TriageQueue,
  type TicketIdentification, type TicketStage, type TicketSummary,
} from "./triage-shared.ts";

/**
 * O atendimento (`support_tickets`): protocolo, identificação do cliente no IXC
 * e o que a triagem decidiu — assunto, setor e se a IA já perguntou o assunto.
 *
 * A conversa com um número dura para sempre; o atendimento começa na primeira
 * fala depois do último fechamento e termina quando alguém resolve a conversa
 * ou quando o cliente passa 24 horas calado. É a unidade que o cliente reconhece
 * ("meu protocolo é…") e a que o setor recebe.
 */

export interface TicketRow extends TicketSummary { id: string; channel: string; conversationId: string; lastCustomerAt: string }
type TicketPatch = Partial<Omit<TicketRow, "id" | "channel" | "conversationId">>;

export interface TicketRepository {
  findOpen(channel: string, conversationId: string): Promise<TicketRow | undefined>;
  /** O aberto, ou o último fechado — a tela mostra o protocolo mesmo depois de resolvida. */
  latest(channel: string, conversationId: string): Promise<TicketRow | undefined>;
  /** Atendimentos abertos das conversas da página, por `canal:conversa`. */
  openMany(conversationIds: string[]): Promise<Map<string, TicketRow>>;
  /** `undefined` = já havia um aberto (duas mensagens chegaram juntas). */
  create(row: Omit<TicketRow, "protocol">): Promise<{ seq: number } | undefined>;
  update(id: string, patch: TicketPatch): Promise<void>;
  /** Fecha por inatividade os atendimentos parados desde antes de `beforeIso` (menos os que estão com a equipe). */
  closeIdle?(beforeIso: string, nowIso: string): Promise<number>;
}

/**
 * Cliente que some por 1 hora encerra o atendimento (Vinícius, 01/12: "se o cliente demorar 1 hora a responder, fechar
 * o protocolo"). A fala seguinte abre outro, com protocolo novo. Fica de fora o atendimento com a equipe (`handoff`:
 * pedido registrado, OS aberta, prometido a uma atendente) — esse espera a equipe mesmo depois da janela da Meta.
 */
export const IDLE_CLOSE_MS = 60 * 60_000;

const iso = (at: number) => new Date(at).toISOString();

/**
 * A janela da Meta autoriza o envio de texto, não encerra um atendimento.
 * Se o caso está com a equipe, o próximo contato reabre a janela no mesmo
 * protocolo, com a ficha e qualquer O.S. já registrada.
 */
export async function openOrContinueTicket(
  repository: TicketRepository,
  input: { channel: string; conversationId: string; now?: number },
): Promise<{ ticket: TicketRow; created: boolean }> {
  const at = input.now ?? Date.now();
  // Varredura barata a cada fala que chega: fecha os outros atendimentos parados há 1 hora, para a tela não mostrar
  // como abertos os de quem sumiu. Falha aqui não atrapalha o atendimento de agora.
  await repository.closeIdle?.(iso(at - IDLE_CLOSE_MS), iso(at)).catch(() => 0);
  let open = await repository.findOpen(input.channel, input.conversationId);
  const silent = open ? at - Date.parse(open.lastCustomerAt) : 0;
  if (open && open.stage !== "handoff" && silent > IDLE_CLOSE_MS) {
    await repository.update(open.id, { status: "closed", closedAt: iso(at), closedReason: "inactivity" });
    open = undefined;
  }
  if (open) {
    await repository.update(open.id, { lastCustomerAt: iso(at) });
    return { ticket: { ...open, lastCustomerAt: iso(at) }, created: false };
  }

  const row: Omit<TicketRow, "protocol"> = {
    id: randomUUID(), channel: input.channel, conversationId: input.conversationId, status: "open",
    openedAt: iso(at), lastCustomerAt: iso(at), closedAt: null, closedReason: null,
    identification: "pending", ixcCustomerId: null, intent: null, intentSource: null, intentConfidence: null,
    queue: null, stage: "new", protocolSentAt: null, diagnosis: null, selfService: null, intake: null,
  };
  const created = await repository.create(row);
  if (!created) {
    const raced = await repository.findOpen(input.channel, input.conversationId);
    if (raced) return { ticket: raced, created: false };
    throw new Error("Atendimento não pôde ser aberto");
  }
  // O protocolo nasce num segundo passo. Se falhar, o atendimento segue sem ele
  // — e a tela diz "não gerado" em vez de mostrar um número que não existe.
  const protocol = formatProtocol(created.seq, new Date(at));
  const saved = await repository.update(row.id, { protocol }).then(() => true, () => false);
  return { ticket: { ...row, protocol: saved ? protocol : null }, created: true };
}

/** Atendimento aberto fecha quando alguém resolve a conversa. A próxima fala abre outro, com outro protocolo. */
/**
 * "Devolver à IA" depois de a IA ter passado para o atendente: o atendimento volta
 * a ser dela. Sem isso, a conversa devolvida continuaria calada até fechar.
 */
export async function resumeTicketForAi(repository: TicketRepository, channel: string, conversationId: string): Promise<void> {
  const open = await repository.findOpen(channel, conversationId);
  if (open?.stage === "handoff") await repository.update(open.id, { stage: "routed" });
}

export async function closeOpenTicket(repository: TicketRepository, channel: string, conversationId: string, now = Date.now()): Promise<void> {
  const open = await repository.findOpen(channel, conversationId);
  if (open) await repository.update(open.id, { status: "closed", closedAt: iso(now), closedReason: "resolved" });
}

/**
 * O atendente mandou uma mensagem com o protocolo (em geral, a sugestão da IA
 * usada como rascunho): o cliente foi informado. Sem isto, no modo observação o
 * protocolo só contava como "informado" quando a IA enviava — o que nunca
 * acontece — e reaparecia no fim de toda sugestão seguinte.
 */
export async function markProtocolQuoted(repository: TicketRepository, channel: string, conversationId: string, text: string, now = Date.now()): Promise<boolean> {
  const open = await repository.findOpen(channel, conversationId);
  if (!open?.protocol || open.protocolSentAt || !text.includes(open.protocol)) return false;
  await repository.update(open.id, { protocolSentAt: iso(now) });
  return true;
}

/** Busca no IXC pelo telefone. Lança quando o IXC não responde; `undefined` = nenhum ou mais de um cadastro. */
export type CustomerLookup = (phone: string) => Promise<{ id: string } | undefined>;
/** A identificação pelo telefone dizendo se o número está em mais de um cadastro (`ambiguous`). */
export type PhoneIdentify = (phone: string) => Promise<{ id: string } | { ambiguous: true } | undefined>;
/** O cadastro de um CPF/CNPJ e se o telefone da conversa está nele. `undefined` = documento sem cadastro. */
export type DocumentLookup = (document: string, phone: string) => Promise<{ id: string; phoneMatches: boolean } | undefined>;

/**
 * Quem é o cliente, uma vez por atendimento. O IXC tem limite de consultas por
 * minuto, e a busca por telefone gasta várias (cada formato do número em cada
 * campo): repetir a cada mensagem gastaria o limite que o atendente precisa.
 * Só tenta de novo quando o IXC não respondeu da última vez.
 */
export async function identifyTicketCustomer(repository: TicketRepository, ticket: TicketRow, lookup: CustomerLookup | PhoneIdentify): Promise<TicketRow> {
  if (ticket.identification !== "pending" && ticket.identification !== "unavailable") return ticket;
  let patch: TicketPatch;
  try {
    const customer = await lookup(ticket.conversationId);
    patch = customer && "id" in customer ? { identification: "identified", ixcCustomerId: customer.id }
      : customer ? { identification: "ambiguous", ixcCustomerId: null } : { identification: "not_found", ixcCustomerId: null };
  } catch {
    patch = { identification: "unavailable" };
  }
  await repository.update(ticket.id, patch).catch(() => undefined);
  return { ...ticket, ...patch };
}

/**
 * O que a busca do atendimento já sabe, no formato da captação de lead: assim o
 * funil não consulta o IXC de novo. IXC fora do ar continua lançando — e, na
 * dúvida, o funil não cria lead (regra da issue #17).
 */
export function knownCustomer(ticket: TicketRow): CustomerLookup {
  return async () => {
    if ((ticket.identification === "identified" || ticket.identification === "cpf_only") && ticket.ixcCustomerId) return { id: ticket.ixcCustomerId };
    if (ticket.identification === "not_found") return undefined;
    // Número em mais de um cadastro é de cliente: não vira lead (cai no "na dúvida, não cria").
    throw new Error("IXC indisponível");
  };
}

/**
 * Grava a decisão da triagem. O assunto só é trocado por uma classificação
 * confiante (ou escolha no menu): o "ok, obrigado" do fim da conversa não pode
 * mudar o setor de quem pediu segunda via.
 */
export async function recordTriage(
  repository: TicketRepository,
  ticket: TicketRow,
  entry: { intent: string; source: string; confidence: number; clarifying: boolean; delivered: boolean; protocolIncluded: boolean; handoff?: boolean; now?: number },
): Promise<void> {
  const patch: TicketPatch = {};
  const confident = entry.source === "menu" || (entry.confidence >= CLARIFY_BELOW && entry.intent !== "general_information");
  if (confident || !ticket.intent) {
    patch.intent = entry.intent; patch.intentSource = entry.source; patch.intentConfidence = Math.round(entry.confidence * 100);
    patch.queue = queueForIntent(entry.intent);
  }
  // A pergunta só vale como "perguntou" se chegou ao cliente; senão ele não tem o
  // que responder. Depois da resposta a ela, o atendimento segue para o setor
  // mesmo se continuar vago — a triagem não pergunta duas vezes. Fala vaga sem
  // pergunta (modo observação) deixa a etapa como está: se a resposta automática
  // for ligada no meio, a pergunta ainda pode ser feita.
  let stage: TicketStage | undefined;
  // A IA disse ao cliente que um atendente continua: daqui em diante ela se cala
  // (modo autônomo). Só vale se a frase chegou — sugestão não passou nada a ninguém.
  if (entry.handoff && entry.delivered) stage = "handoff";
  else if (ticket.stage === "handoff") stage = undefined;
  else if (entry.clarifying) stage = entry.delivered ? "clarifying" : undefined;
  else if (confident || ticket.stage === "clarifying") stage = "routed";
  if (stage) patch.stage = stage;
  if (entry.delivered && entry.protocolIncluded && !ticket.protocolSentAt) patch.protocolSentAt = iso(entry.now ?? Date.now());
  if (Object.keys(patch).length > 0) await repository.update(ticket.id, patch);
}

/** Lê o IXC e devolve o diagnóstico. Injetado: a triagem não conhece o IXC, e os testes rodam sem ele. */
export type Diagnose = (ixcCustomerId: string, confirmed?: VisitAddressProof) => Promise<ConnectionDiagnosis>;
/** O webhook da Meta espera a resposta: o diagnóstico não pode prender a rota além disto. */
export const DIAGNOSIS_BUDGET_MS = 6000;

/**
 * O diagnóstico de verdade: o IXC (login, contrato, OS abertas) e as massivas
 * registradas na tela — que é a fonte de massiva que existe hoje (não há
 * integração de monitoramento de rede). Massiva que não carregar não impede o
 * diagnóstico: só deixa de aparecer.
 */
export function ixcDiagnose(
  provider: { getServiceDiagnosis(customerId: string, correlationId: string, confirmedLoginId?: string): Promise<DiagnosisInput> },
  incidents: Pick<IncidentsRepository, "list">,
  correlationId: string,
): Diagnose {
  return async (customerId, confirmed) => {
    const [data, recent] = await Promise.all([provider.getServiceDiagnosis(customerId, correlationId, confirmed?.loginId), incidents.list(50).catch(() => null)]);
    const scoped = confirmed ? scopeVisitDiagnosis(data, confirmed) : data;
    const result = diagnoseConnection(scoped, (recent ?? []).filter((incident) => incident.status !== "resolved"));
    if (!recent) { delete result.visitEvidence; delete result.visitOpticalEvidence; }
    return result;
  };
}

export type VisitAddressLookup = (customerId: string, text: string, pin?: VisitPin) => Promise<VisitAddressProof | undefined>;
type VisitAddressProvider = Pick<import("./ai-service-order.ts").AiServiceOrderDeps["provider"],
  "listActiveContracts" | "listContractLogins" | "getServiceOrderAddressSources">;

export function ixcVisitAddress(provider: VisitAddressProvider, correlationId: string): VisitAddressLookup {
  return async (customerId, text, pin) => {
    const active = await provider.listActiveContracts(customerId, correlationId);
    if (!active.complete || active.ids.length < 2 || active.ids.length > MAX_VISIT_PILOT_CONTRACTS) return undefined;
    const roster = await Promise.all(active.ids.map(async contractId =>
      ({ contractId, ...await provider.listContractLogins(customerId, contractId, correlationId) })));
    if (roster.some(({complete, logins}) => !complete || logins.length > 3)
        || roster.reduce((total, {logins}) => total + Math.max(1, logins.length), 0) > MAX_VISIT_PILOT_CONTRACTS) return undefined;
    const candidates = await Promise.all(roster.map(async ({ contractId, logins }) => {
      if (!logins.length) {
        // Um contrato sem login não recebe visita óptica automática. Seu
        // endereço conhecido ainda bloqueia uma escolha ambígua.
        const { contract } = await provider.getServiceOrderAddressSources(customerId, contractId, undefined, correlationId);
        const { street, number } = addressPartsFrom(contract, undefined, undefined);
        return street && number ? [{ contractId, loginId: "", addressKey: "", street, number }] : undefined;
      }
      const addresses = await Promise.all(logins.map(async ({ id: loginId }) => visitAddressCandidate(contractId, loginId,
        await provider.getServiceOrderAddressSources(customerId, contractId, loginId, correlationId))));
      return addresses.every(candidate => !!candidate)
        ? addresses.map(candidate => ({ ...candidate!, ...(logins.length > 1 ? { addressKey: "" } : {}) })) : undefined;
    }));
    if (candidates.some(candidate => !candidate)) return undefined;
    const proof = confirmVisitAddress(candidates.flatMap(candidate => candidate ?? []), text, pin);
    return proof?.loginId && proof.addressKey ? proof : undefined;
  };
}

/**
 * Diagnóstico de conexão, uma vez por atendimento técnico e só com o cliente
 * identificado — sem saber quem é, não há contrato para olhar. Roda depois da
 * resposta ao cliente, então não atrasa o que ele recebe. Estourar o tempo ou
 * o IXC falhar só deixa o atendimento sem diagnóstico: o atendente verifica.
 */
export async function diagnoseTicket(repository: TicketRepository, ticket: TicketRow, intent: string, diagnose: Diagnose | undefined, budgetMs = DIAGNOSIS_BUDGET_MS, refresh = false, confirmed?: VisitAddressProof, persist = true): Promise<ConnectionDiagnosis | undefined> {
  if (!diagnose || (!refresh && ticket.diagnosis) || !DIAGNOSABLE_INTENTS.has(intent) || ticket.identification !== "identified" || !ticket.ixcCustomerId) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const diagnosis = await Promise.race([
      diagnose(ticket.ixcCustomerId, confirmed),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), budgetMs); }),
    ]);
    if (diagnosis && persist) await repository.update(ticket.id, { diagnosis });
    return diagnosis;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** O que a segunda via precisa do IXC. Injetado, como o diagnóstico: a triagem não conhece o IXC. */
type OpenInvoice = { id: string; dueAt?: string; value?: number; paymentCode?: string; customerId?: string; status?: string; valueSource?: string };
type InvoiceMethod = "pix" | "boleto";

export interface InvoiceLookup {
  /** CPF/CNPJ gravado no cadastro (com ou sem máscara). Lança se o IXC não responder. */
  documentOf(ixcCustomerId: string): Promise<string | undefined>;
  openInvoices(ixcCustomerId: string): Promise<OpenInvoice[]>;
  /** PIX copia-e-cola de uma fatura (`get_pix`). Ausente = sem PIX no rascunho. */
  pixCode?(invoiceId: string): Promise<{ copyPaste: string; expiresAt: string | null }>;
}

export interface InvoiceOptions {
  lookup: InvoiceLookup;
  /**
   * `FEATURE_AI_INVOICE`: a IA manda vencimento, valor e linha digitável ao
   * cliente. Desligada, ela só confirma o titular e o atendente envia — com o
   * rascunho pronto na ficha.
   */
  sendData: boolean;
  excludedIds?: ReadonlySet<string>;
  maySend?: () => Promise<boolean>;
  budgetMs?: number;
  now?: () => number;
}

function withinBudget<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error("IXC lento")), ms); })]).finally(() => clearTimeout(timer));
}

/**
 * Confere o titular: o CPF informado tem de ser o do cadastro que o telefone da
 * conversa identificou. Confere → lê as faturas em aberto. O IXC lento ou fora
 * do ar vira "não consegui consultar", nunca "não confere" — acusar o cliente de
 * errar o próprio CPF por falha nossa seria mentir para ele.
 */
function invoiceDay(at: number) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Maceio", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const p = (type: string) => parts.find(part => part.type === type)?.value;
  return `${p("year")}-${p("month")}-${p("day")}`;
}

function invoiceMethod(text: string): InvoiceMethod {
  const normalized = text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  return /\b(?:boleto|linha digitavel|codigo de barras)\b/.test(normalized) &&
    !/\b(?:quero|manda|mande|enviar|tem)\s+(?:(?:o|um)\s+)?pix\b/.test(normalized) ? "boleto" : "pix";
}

async function eligibleInvoices(customerId: string, invoice: InvoiceOptions, now: number): Promise<InvoicePreviewItem[]> {
  const rows = await withinBudget(invoice.lookup.openInvoices(customerId), invoice.budgetMs ?? DIAGNOSIS_BUDGET_MS);
  const today = invoiceDay(now);
  const seen = new Set<string>();
  return rows.flatMap(item => {
    const dueAt = item.dueAt?.slice(0, 10) ?? "";
    if (!/^[1-9]\d*$/.test(item.id) || seen.has(item.id) || invoice.excludedIds?.has(item.id) ||
      (item.customerId !== undefined && item.customerId !== customerId) || (item.status !== undefined && item.status !== "A") ||
      (item.valueSource !== undefined && item.valueSource !== "open-balance") || !Number.isFinite(item.value) || (item.value ?? 0) <= 0 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(dueAt) || new Date(Date.parse(dueAt) || 0).toISOString().slice(0, 10) !== dueAt ||
      dueAt >= today) return [];
    seen.add(item.id);
    return [{ id: item.id, dueAt, value: item.value!, overdue: true, paymentCode: item.paymentCode ?? null }];
  });
}

async function invoiceOutput(item: InvoicePreviewItem, invoice: InvoiceOptions, method: InvoiceMethod, allowPix: boolean) {
  let pix: InvoiceSelfService["pix"] = null;
  if (method === "pix" && allowPix && invoice.lookup.pixCode) {
    try {
      if (invoice.maySend && !await invoice.maySend()) return { pix, draft: selectedInvoiceText(item, method, pix) };
      const result = await withinBudget(invoice.lookup.pixCode(item.id), invoice.budgetMs ?? DIAGNOSIS_BUDGET_MS);
      if (/^000201\S{20,}$/.test(result.copyPaste)) pix = { invoiceId: item.id, ...result };
    } catch { /* sem código não há confirmação */ }
  }
  return { pix, draft: selectedInvoiceText(item, method, pix) };
}

export async function verifyHolder(ticket: TicketRow, digits: string, invoice: InvoiceOptions, attempts: number, method: InvoiceMethod = "pix", allowPix = false): Promise<InvoiceSelfService> {
  const now = (invoice.now ?? Date.now)();
  const at = iso(now);
  const customerId = ticket.ixcCustomerId ?? "";
  try {
    const document = await withinBudget(invoice.lookup.documentOf(customerId), invoice.budgetMs ?? DIAGNOSIS_BUDGET_MS);
    if (!document || document.replace(/\D/g, "") !== digits) return { step: "mismatch", at, attempts };
    const invoices = await eligibleInvoices(customerId, invoice, now);
    const verified = { at, attempts, paymentMethod: method, verifiedHolderId: customerId };
    if (invoices.length > 1 && invoices.length <= 5)
      return { ...verified, step: "awaiting_billing_choice", invoices: invoices.map(x=>({...x,paymentCode:null})), pix: null, draft: billingChoiceText(invoices) };
    if (invoices.length !== 1) return { ...verified, step: "verified", invoices: [], pix: null, draft: invoices.length > 5
      ? "Encontrei várias faturas vencidas. Vou deixar com o financeiro para conferir a fatura que você quer."
      : "Não encontrei uma fatura vencida em aberto que eu possa enviar por aqui. Se você quer uma fatura que vence hoje ou em outra data, me diga o vencimento para a equipe conferir." };
    const item = invoices[0];
    const output = await invoiceOutput(item, invoice, method, allowPix);
    if (!allowPix && method === "pix")
      output.draft = "Titular confirmado. Fatura vencida identificada; o financeiro precisa conferir e enviar o Pix.";
    return { ...verified, step: "verified", invoices, ...output };
  } catch {
    return { step: "unavailable", at, attempts };
  }
}

/** A leitura de verdade para a segunda via: o documento do cadastro e as faturas em aberto, uma consulta cada. */
export function ixcInvoiceLookup(
  provider: { getCustomerRecord(customerId: string, correlationId: string): Promise<Record<string, unknown> | undefined>; listOpenInvoicesOf(customerId: string, correlationId: string, limit?: number, requireComplete?: boolean): Promise<OpenInvoice[]> },
  correlationId: string,
  pixCode?: (invoiceId: string, correlationId: string) => Promise<{ copyPaste: string; expiresAt: string | null }>,
): InvoiceLookup {
  return {
    ...(pixCode ? { pixCode: (invoiceId: string) => pixCode(invoiceId, correlationId) } : {}),
    documentOf: async (customerId) => {
      const document = String((await provider.getCustomerRecord(customerId, correlationId))?.cnpj_cpf ?? "").trim();
      return document || undefined;
    },
    openInvoices: (customerId) => provider.listOpenInvoicesOf(customerId, correlationId, 25, true),
  };
}

/** A IA pediu o CPF e ainda espera — a resposta a isso não pode cair na regra "uma por espera". */
export function awaitingCpf(ticket: TicketRow): boolean {
  const step = ticket.selfService?.step;
  return step === "awaiting_cpf" || step === "awaiting_billing_choice" || step === "awaiting_choice" || (step === "invalid_cpf" && (ticket.selfService?.attempts ?? 0) < MAX_CPF_ATTEMPTS);
}

/**
 * Os passos da segunda via. Só existem com o cliente identificado pelo telefone:
 * sem cadastro do número, não há com o que conferir o CPF, e o atendimento segue
 * para o financeiro como antes.
 */
const CPF_PENDING_ACK = /^(ok+|okay|t[aá]|certo|beleza|blz|sim|vou (ver|pegar|olhar)|j[aá] (mando|envio|te mando)|um (momento|minuto)|aguard[ae]|pera[ií]?|s[oó] um (momento|minuto))[\s.!,]*$/i;

function invoiceSteps(repository: TicketRepository, ticket: TicketRow, invoice: InvoiceOptions | undefined, byDocument?: DocumentLookup): Pick<TriageHooks, "intercept" | "afterClassify"> {
  const open = () => ticket.selfService?.step !== "verified" && ticket.selfService?.step !== "mismatch";
  // Telefone em mais de um cadastro (01/12: 10 "Quero o PIX" ficaram sem saída por isso): o CPF escolhe entre os
  // cadastros que têm ESTE telefone. CPF de cadastro sem o telefone não vale para fatura — a regra continua sendo
  // telefone e CPF do mesmo cadastro, só que o telefone deixou de precisar ser único.
  const ambiguous = () => ticket.identification === "ambiguous" && !!byDocument;
  const canVerify = (explicitRestart = false) => !!invoice && (open() || explicitRestart) && ticket.stage !== "handoff" &&
    ((ticket.identification === "identified" && !!ticket.ixcCustomerId) || ambiguous());
  const save = (state: InvoiceSelfService) => repository.update(ticket.id, { selfService: state });

  async function holderTurn(found: { digits?: string; invalid?: boolean }, intent: Intent, autoReply: boolean, method: InvoiceMethod): Promise<TriageTurn> {
    const attempts = (ticket.selfService?.attempts ?? 0) + 1;
    const at = iso((invoice?.now ?? Date.now)());
    if (!found.digits) {
      const last = attempts >= MAX_CPF_ATTEMPTS;
      return {
        text: last ? "Não consegui confirmar o titular por aqui, mas fica tranquilo: um atendente vai te ajudar nesta conversa." : INVALID_CPF_TEXT,
        status: last ? "replied" : "waiting_customer", intent, label: last ? "Conferência do titular" : "Pedido do CPF",
        after: async () => { await save({ step: "invalid_cpf", at, attempts, paymentMethod: method }); },
      };
    }
    if (ambiguous()) {
      let match: { id: string; phoneMatches: boolean } | undefined;
      try { match = await withinBudget(byDocument!(found.digits, ticket.conversationId), DIAGNOSIS_BUDGET_MS); }
      catch {
        await save({ step: "unavailable", at, attempts }).catch(() => undefined);
        return { text: UNAVAILABLE_TEXT, status: "replied", intent, label: "Conferência do titular" };
      }
      if (!match?.phoneMatches) {
        await save({ step: "mismatch", at, attempts }).catch(() => undefined);
        return { text: MISMATCH_TEXT, status: "replied", intent, label: "Conferência do titular" };
      }
      ticket.identification = "identified"; ticket.ixcCustomerId = match.id;
      await repository.update(ticket.id, { identification: "identified", ixcCustomerId: match.id }).catch(() => undefined);
    }
    // A conferência aconteceu, a resposta chegando ou não ao cliente: grava já.
    const state = await verifyHolder(ticket, found.digits, invoice as InvoiceOptions, attempts, method, autoReply && !!invoice?.sendData);
    await save(state).catch(() => undefined);
    const text = state.step === "verified" || state.step === "awaiting_billing_choice"
      // Modo observação: o rascunho com a fatura vai para o atendente, que confere e envia.
      ? (!autoReply || invoice?.sendData ? state.draft ?? VERIFIED_HANDOFF_TEXT : VERIFIED_HANDOFF_TEXT)
      : state.step === "mismatch" ? MISMATCH_TEXT : UNAVAILABLE_TEXT;
    return { text, status: state.step === "awaiting_billing_choice" && autoReply && invoice?.sendData ? "waiting_customer" : "replied", intent, label: "Conferência do titular" };
  }

  return {
    // A resposta ao pedido do CPF — ou o CPF mandado num atendimento que já é de fatura.
    intercept: async (text, { autoReply }) => {
      if (servicePreferences(text, []).dispute || promisesPayment(text)) return undefined;
      const pending = ticket.selfService;
      if (pending?.step === "awaiting_billing_choice" && invoice && autoReply && invoice.sendData && !pending.purpose) {
        const intent = (ticket.intent ?? "financial_invoice") as Intent;
        const turn = (text: string, waiting = false): TriageTurn => ({
          text, status: waiting ? "waiting_customer" : "replied", intent, label: "Seleção de fatura vencida",
        });
        const now = (invoice.now ?? Date.now)();
        const age = now - Date.parse(pending.at);
        const offered = pending.invoices ?? [];
        const selected = /^\s*(?:op[cç][aã]o\s+)?([1-5])[.!]?\s*$/i.exec(text)?.[1];
        if (!Number.isFinite(age) || age < 0 || age > 10 * 60_000 ||
            ticket.stage === "handoff" || pending.verifiedHolderId !== ticket.ixcCustomerId || !ticket.ixcCustomerId) {
          await save({ step: "unavailable", at: iso(now), attempts: pending.attempts });
          return turn("Essa seleção não está mais válida. O financeiro pode conferir a fatura com você.");
        }
        const picked = selected ? offered[Number(selected) - 1] : undefined;
        if (!picked) return turn(billingChoiceText(offered), true);
        try {
          const current = (await eligibleInvoices(ticket.ixcCustomerId, invoice, now)).find(item =>
            item.id === picked.id && item.dueAt === picked.dueAt && item.value === picked.value);
          if (!current) {
            await save({ step: "unavailable", at: iso(now), attempts: pending.attempts });
            return turn("Essa fatura mudou ou já não está em aberto. Não enviei nenhum código. O financeiro pode conferir.");
          }
          const output = await invoiceOutput(current, invoice, pending.paymentMethod ?? "pix", true);
          await save({ ...pending, step: "verified", invoices: [current], ...output });
          return turn(output.draft);
        } catch { return turn("Não consegui confirmar os dados dessa fatura agora. Nenhum código foi enviado."); }
      }
      if (!canVerify() || !(awaitingCpf(ticket) || INVOICE_INTENTS.has(ticket.intent ?? ""))) return undefined;
      const found = extractDocument(text);
      // "Ok", "vou pegar", "um momento" logo depois do pedido do CPF: lembrete curto, sem ir ao classificador.
      if (!found.digits && !found.invalid && ticket.selfService?.step === "awaiting_cpf" && CPF_PENDING_ACK.test(text.trim()))
        return { text: CPF_REMINDER_TEXT, status: "waiting_customer", intent: (ticket.intent ?? "financial_invoice") as Intent, label: "Pedido do CPF" };
      // Número que não fecha como CPF só é "CPF errado" se a IA pediu o CPF; fora
      // disso é outro número qualquer (um telefone com DDD também tem 11 dígitos).
      if (!found.digits && !(found.invalid && awaitingCpf(ticket))) return undefined;
      const intent = (INVOICE_INTENTS.has(ticket.intent ?? "") ? ticket.intent : "financial_invoice") as Intent;
      return holderTurn(found, intent, autoReply, ticket.selfService?.paymentMethod ?? invoiceMethod(text));
    },
    afterClassify: async (classified, { text, autoReply }) => {
      const explicitRestart = ticket.selfService?.step === "verified" && /segunda via|2[ªa]? via|\bpix\b|\bboleto\b/i.test(text);
      if (!INVOICE_INTENTS.has(classified.intent) || !canVerify(explicitRestart)) return undefined;
      // Contestação ("não uso mais, por que estão me cobrando?") e promessa ("só tenho dia 12") não são pedido de
      // segunda via: pedir CPF e mandar PIX ali é cobrar quem reclama. A resposta acolhe e vai para o financeiro.
      if (servicePreferences(text, []).dispute || promisesPayment(text)) return undefined;
      const found = extractDocument(text);
      if (found.digits) return holderTurn(found, classified.intent, autoReply, invoiceMethod(text));
      // Sem documento na fala, a IA pede — só quando é ela quem fala. No modo
      // observação a ficha mostra ao atendente que o CPF ainda falta.
      if (!autoReply) return undefined;
      const at = iso((invoice?.now ?? Date.now)());
      // Já pedido e ainda esperando (o cliente disse "ok"): um lembrete curto, não o pedido inteiro de novo.
      const asked = ticket.selfService?.step === "awaiting_cpf";
      return {
        text: asked ? CPF_REMINDER_TEXT : ASK_CPF_TEXT, status: "waiting_customer", intent: classified.intent, label: "Pedido do CPF",
        after: async (delivered) => { if (delivered) await save({ step: "awaiting_cpf", at, attempts: 0, paymentMethod: invoiceMethod(text) }); },
      };
    },
  };
}

/**
 * Como a triagem entra no canal: menu, pergunta do assunto, protocolo na primeira
 * resposta, os passos da segunda via e o registro da decisão. Falha ao gravar
 * nunca derruba o atendimento.
 */
/**
 * Resposta ao "sem internet" a partir do diagnóstico, quando a IA fala sozinha.
 * Só os casos em que o diagnóstico muda o que dizer: bloqueio, massiva, OS já
 * aberta e conexão chegando ao equipamento. Offline sem causa conhecida segue a
 * resposta aprovada (reinício guiado). Nada aqui afirma ação que não aconteceu:
 * a IA conta o que leu no IXC e o que vem a seguir.
 */
export function diagnosisReply(diagnosis: ConnectionDiagnosis, canAskCpf: boolean): { text: string; askCpf: boolean } | undefined {
  // Contrato ainda não ativo (teste do Vinícius, 01/12: pré-contrato aguardando assinatura virou "o IXC não informou").
  if (diagnosis.verdict === "not_active") return {
    text: diagnosis.facts.some((fact) => /pré-contrato|aguardando assinatura/.test(fact))
      ? "Dei uma olhada no seu cadastro: o seu contrato ainda está aguardando assinatura, por isso a internet ainda não foi liberada. Uma atendente vai finalizar isso com você por aqui, tá bom? 😊"
      : "Dei uma olhada no seu cadastro: o seu contrato não está ativo no momento, por isso a internet não está liberada. Uma atendente vai conferir isso com você por aqui, tá bom?",
    askCpf: false,
  };
  if (diagnosis.verdict === "blocked") {
    if (diagnosis.trustUnlockEligible || !diagnosis.facts.some((fact) => fact.includes("manualmente"))) {
      return canAskCpf
        ? { text: "Dei uma olhada no seu cadastro: a conexão está bloqueada por uma fatura em aberto. Mas a gente resolve rapidinho! Te mando a fatura com o PIX, e pagando a internet volta na hora. Me passa o CPF do titular do contrato? Pode ser com ou sem pontos.", askCpf: true }
        : { text: "Dei uma olhada no seu cadastro: a conexão está bloqueada por uma fatura em aberto. Fica tranquilo, um atendente te ajuda a resolver por aqui.", askCpf: false };
    }
    return { text: "Dei uma olhada no seu cadastro: o acesso do seu contrato está suspenso. Um atendente vai conferir isso com você por aqui, tá bom?", askCpf: false };
  }
  if (diagnosis.incident) return { text: `Poxa, desculpa o transtorno! Estamos com uma instabilidade na rede da sua região (${diagnosis.incident.neighborhood}), e a equipe técnica já está cuidando disso. Assim que normalizar, sua internet volta sozinha, sem você precisar mexer em nada.`, askCpf: false };
  if (diagnosis.openServiceOrderId) return { text: `Vi aqui que você já tem um chamado técnico aberto (nº ${diagnosis.openServiceOrderId}) 😊 A equipe já está com ele, então não precisa abrir outro.`, askCpf: false };
  if (diagnosis.verdict === "online") return { text: "Boa notícia: a internet está chegando certinho até a sua casa, então deve ser o Wi-Fi ou o aparelho. Tira o roteador da tomada, espera 30 segundinhos e liga de novo. Se continuar, me conta: acontece em todos os aparelhos?", askCpf: false };
  return undefined;
}

export interface TriageMode {
  /** Fora do horário comercial: lista clicável e aviso de quando o atendimento com pessoas volta. */
  offHours?: boolean;
  /** Keep current and cached diagnostic facts inside the ticket. */
  internalDiagnosisOnly?: boolean;
  verifiedNoConnectionFlow?: boolean;
  strictOpticalTriage?: boolean;
  /**
   * Modo autônomo: o diagnóstico roda **antes** da resposta e vira dado para a IA conduzir
   * o suporte; a resposta fixa pelo diagnóstico fica só para o que encerra a conversa
   * técnica (bloqueio, massiva, OS já aberta).
   */
  agent?: boolean;
  /** Modo autônomo: abre a OS no IXC quando o pedido técnico fica pronto (`FEATURE_AI_SERVICE_ORDER`). */
  serviceOrder?: ServiceOrderOpener;
  /** Modo autônomo: desbloqueio de confiança pedido na conversa (`FEATURE_AI_TRUST_UNLOCK`). */
  trustUnlock?: TrustUnlocker;
  visitAddress?: VisitAddressLookup;
  visitPin?: VisitPin;
  trustIdentity?: CustomerLookup;
  /**
   * Modo autônomo, OS: o telefone não identificou um cadastro (nenhum ou mais de um) — a IA pede o CPF e este é o
   * cadastro dele. Pedido do Vinícius (27/11): "o que ela não conseguir resolver gera OS, custe o que custar".
   */
  customerByDocument?: DocumentLookup;
  trustInboundAt?: string;
  trustPromptDelivered?: (messageId: string) => Promise<boolean>;
  now?: () => number;
}

/** O que a abertura da OS diz à resposta: o número, a que já existia, ou que falta o CPF para saber em quem abrir. */
export type ServiceOrderReply = { id: string; existing?: boolean } | { needsCpf: true } | { chooseFrom: Array<{ contractId: string; label: string }> };
/** A pergunta do endereço, numerada como o menu: o cliente responde o número. */
export function contractChoiceText(options: Array<{ label: string }>): string {
  return `Vi que você tem mais de um endereço com a BBNET 😊 Em qual deles está o problema? Me responde com o número:\n${options.map((option, index) => `${index + 1}. ${option.label}`).join("\n")}`;
}
/** O IXC mostra que o sinal não chega na casa: a visita é certa, falta só o período. */
export { LOCATION_ASK_MARK, LOCATION_RECEIVED_PERIOD_TEXT, NO_LOCATION_PERIOD_TEXT, NO_SIGNAL_LOCATION_TEXT } from "./location-shared.ts";
export const NO_SIGNAL_VISIT_TEXT = "Dei uma olhada aqui no sistema e vi que o sinal da internet não está chegando na sua casa. Se for necessária uma visita, qual período é melhor pra você: manhã ou tarde?";
export const SERVICE_ORDER_CPF_TEXT = "Pra eu abrir a ordem de serviço no cadastro certinho, me passa o CPF (ou CNPJ) do titular do contrato? Pode ser com ou sem pontos.";

/**
 * Quando a equipe dá continuidade a um pedido registrado: no horário, ainda hoje; fora, a
 * próxima abertura. Com OS aberta pela IA, diz o número — só o que o IXC devolveu com número.
 */
export function requestFooter(protocol: string | null, queue: string | null, at: Date, order?: ServiceOrderReply): string {
  const team = queue && queue in QUEUE_LABELS ? `a equipe de ${QUEUE_LABELS[queue as TriageQueue].toLowerCase()}` : "a equipe";
  const when = isBusinessHours(at) ? "ainda hoje, por aqui" : `${nextOpeningText(at)}, por aqui`;
  const proto = protocol ? ` (protocolo ${protocol})` : "";
  // Sem cadastro certo pelo telefone, a OS não tem em quem nascer: a IA pede o CPF e abre na resposta seguinte.
  if (order && "needsCpf" in order) return `${protocol ? `Seu pedido ficou registrado no protocolo ${protocol}. ` : ""}${SERVICE_ORDER_CPF_TEXT}`;
  if (order && "chooseFrom" in order) return `${protocol ? `Seu pedido ficou registrado no protocolo ${protocol}. ` : ""}${contractChoiceText(order.chooseFrom)}`;
  if (queue === "tecnico" && order?.existing) return `Você já tem uma ordem de serviço aberta, a nº ${order.id}${proto}. A equipe de suporte continua com ela por aqui. 💚`;
  if (order?.existing) return `Você já tem uma ordem de serviço aberta, a nº ${order.id}${proto} 😊 ${team[0].toUpperCase()}${team.slice(1)} segue com ela e te retorna ${when}.`;
  if (order) return `Prontinho, abri a ordem de serviço nº ${order.id}${proto}! 🙌 A equipe pode combinar os detalhes da visita com você por aqui.`;
  if (queue === "tecnico") return `Registrei seu pedido${proto}, mas ainda não tenho uma ordem de serviço confirmada. A equipe de suporte técnico vai conferir o caso por aqui. 💚`;
  return `Prontinho! ${protocol ? `Seu pedido ficou registrado no protocolo ${protocol}` : "Seu pedido ficou registrado"}, e ${team} dá continuidade ${when} 💚`;
}

/**
 * Como a triagem entra no canal: menu, pergunta do assunto, protocolo na primeira
 * resposta, os passos da segunda via, a resposta pelo diagnóstico e o registro da
 * decisão. Falha ao gravar nunca derruba o atendimento.
 */
export function triageHooks(repository: TicketRepository, ticket: TicketRow, diagnose?: Diagnose, invoice?: InvoiceOptions, mode: TriageMode = {}): TriageHooks {
  const at = () => new Date((mode.now ?? Date.now)());
  const invoiceHooks = invoiceSteps(repository, ticket, invoice, mode.customerByDocument);
  const trustState = ticket.selfService?.purpose === "trust_unlock" ? ticket.selfService : undefined;
  const fresh = (state: InvoiceSelfService) => {
    const stamp = Date.parse(state.at);
    return Number.isFinite(stamp) && stamp <= at().valueOf() && at().valueOf() - stamp < 5 * 60_000;
  };
  const sameHolder = async () => {
    if (!mode.trustIdentity || ticket.identification !== "identified" || !ticket.ixcCustomerId) return false;
    const current = await repository.findOpen(ticket.channel, ticket.conversationId);
    return current?.id === ticket.id && current.stage !== "handoff" && current.ixcCustomerId === ticket.ixcCustomerId &&
      (await mode.trustIdentity(ticket.conversationId))?.id === ticket.ixcCustomerId;
  };
  // Diagnóstico feito para responder ao cliente não se repete no registro do turno.
  let diagnosedNow = false;
  let strictNoConnectionTurn = false;
  // O protocolo só conta como informado se esteve no texto — o rodapé pode ter só o aviso de horário.
  let protocolInFooter = false;
  // O diagnóstico desta fala (a linha do atendimento em memória não é atualizada pelo `update`).
  let diagnosisNow: ConnectionDiagnosis | null = ticket.diagnosis;
  let intakeNow: TicketIntake | null = ticket.intake ?? null;
  // Cadastro certo para a OS: pelo telefone, ou pelo CPF quando o telefone não bastou.
  const known = () => (ticket.identification === "identified" || ticket.identification === "cpf_only") && !!ticket.ixcCustomerId;
  /** O desfecho da OS fica na ficha, qualquer que seja: em 27/11 a OS "sumiu" sem deixar motivo. */
  const saveOutcome = async (status: string, detail: string, selfService?: InvoiceSelfService) => {
    if (intakeNow) intakeNow = { ...intakeNow, serviceOrderStatus: status, serviceOrderDetail: detail };
    if (selfService) ticket.selfService = selfService;
    await repository.update(ticket.id, { ...(intakeNow ? { intake: intakeNow } : {}), ...(selfService ? { selfService } : {}) }).catch(() => undefined);
  };
  const ADDRESS_UNCONFIRMED_DETAIL = "O.S. não aberta: o cadastro tem mais de um contrato ativo e o endereço da visita ainda não foi confirmado e ligado a um contrato e login. A equipe confirma o endereço com o cliente e abre a O.S.";
  const HANDED_TO_TEAM_DETAIL = "O.S. não aberta: o atendimento já foi passado à equipe (conferência do endereço ou do sinal). A equipe decide e abre a O.S.";
  const runServiceOrder = async (intent: string, contractId?: string, verifiedNoConnection?: boolean, visitAddressProof?: VisitAddressProof, preferredVisitPeriod?: "manhã" | "tarde" | "qualquer"): Promise<ServiceOrderReply | undefined> => {
    if (!mode.serviceOrder || !intakeNow || !ticket.ixcCustomerId) return undefined;
    // Não permitir que a ficha legada ou uma escolha do modelo contorne a confirmação do endereço.
    if (!visitAddressProof && (ticket.intent === "technical_no_connection" || intent === "technical_no_connection") &&
        (diagnosisNow?.visitActiveContracts ?? 0) > 1) {
      await saveOutcome("blocked", ADDRESS_UNCONFIRMED_DETAIL);
      return undefined;
    }
    let result: AiServiceOrderResult | undefined;
    try {
      // A localização que o cliente mandou neste atendimento (lida agora: pode ter chegado depois da abertura do turno).
      const location = (await repository.findOpen(ticket.channel, ticket.conversationId).catch(() => undefined))?.location ?? ticket.location ?? undefined;
      result = await mode.serviceOrder({ customerId: ticket.ixcCustomerId, ticketId: ticket.id, intent, summary: intakeNow.summary, protocol: ticket.protocol, location: visitAddressProof ? undefined : location ?? undefined,
        contractId, verifiedNoConnection, visitAddressProof, preferredVisitPeriod, allowChoice: ticket.identification === "identified" });
    } catch { result = { status: "failed", detail: "Erro inesperado ao abrir a OS." }; }
    if (!result) { await saveOutcome("skipped", "Assunto sem OS automática: a equipe trata."); return undefined; }
    if (result.status === "choose") {
      await saveOutcome("awaiting_choice", result.detail, { purpose: "service_order", step: "awaiting_choice", at: at().toISOString(), attempts: 0, options: result.options });
      return { chooseFrom: result.options };
    }
    intakeNow = { ...intakeNow, serviceOrderStatus: result.status, serviceOrderDetail: result.detail, ...("orderId" in result ? { serviceOrderId: result.orderId } : {}) };
    // A localização do cliente serve à visita: com a OS aberta, sai do atendimento.
    await repository.update(ticket.id, { intake: intakeNow, ...(result.status === "success" ? { location: null } : {}) }).catch(() => undefined);
    return result.status === "success" || result.status === "existing" ? { id: result.orderId, existing: result.status === "existing" } : undefined;
  };
  /**
   * A resposta ao "me diga o CPF" da OS. O CPF acha o cadastro; se o telefone da conversa está nele, é a mesma prova da
   * 2ª via (`identified`); se não, vale só para a OS (`cpf_only`) — fatura e desbloqueio continuam exigindo os dois.
   * O documento não é gravado: a fala fica como "[documento omitido]".
   */
  /** A resposta à pergunta do endereço: o número da lista (ou o nome da rua). Outra coisa segue a conversa. */
  const noConnection = async (unresolved: boolean, currentText: string, confirmed?: VisitAddressProof, period?: "manhã" | "tarde" | "qualquer"): Promise<TriageTurn> => {
    const intent = "technical_no_connection";
    const turn = (text: string, handoff = false, status = "replied"): TriageTurn =>
      ({ text, status, intent, label: "Suporte técnico com verificação IXC", handoff });
    diagnosedNow = true;
    const proof: VisitAddressProof | undefined = confirmed ?? (unresolved ? ticket.diagnosis?.visitAddressProof : undefined);
    const age = at().valueOf() - Date.parse(ticket.diagnosis?.visitAddressPromptAt ?? "");
    const valid = !proof || (!!mode.visitAddress && age >= 0 && age < 15 * 60_000 && await withinBudget(sameHolder(), DIAGNOSIS_BUDGET_MS).catch(() => false));
    const start = Date.now();
    let fresh = valid ? await diagnoseTicket(repository, ticket, intent, diagnose, DIAGNOSIS_BUDGET_MS, true, proof, !proof || !mode.strictOpticalTriage) : undefined;
    const exactOptical = (value: ConnectionDiagnosis | null | undefined) => {
      const row = value?.visitOpticalEvidence;
      return row && (!proof || (row.contractId === proof.contractId && row.loginId === proof.loginId)) ? row : undefined;
    };
    const remaining = DIAGNOSIS_BUDGET_MS - (Date.now() - start);
    if (mode.strictOpticalTriage && proof && fresh && !exactOptical(fresh) && !fresh.incident &&
        !fresh.visitExistingOrder && !fresh.visitOrderLinkUnknown && fresh.verdict !== "blocked" && remaining >= 2000)
      fresh = await diagnoseTicket(repository, ticket, intent, diagnose, remaining, true, proof, false) ?? fresh;
    diagnosisNow = fresh ?? null;
    const handoff = async (text: string): Promise<TriageTurn> => {
      // A equipe precisa saber qual unidade o cliente indicou, mesmo quando o IXC é inconclusivo.
      // A localização precisa não sai da rota de visita e não é copiada para cá.
      const lastEvidence = fresh ?? ticket.diagnosis;
      const verifiedAddress = proof && { contractId: proof.contractId, loginId: proof.loginId, addressKey: proof.addressKey };
      await repository.update(ticket.id, { stage: "handoff", intent, queue: queueForIntent(intent),
        ...(mode.strictOpticalTriage && verifiedAddress && lastEvidence ? { diagnosis: {
          ...lastEvidence, visitAddressProof: verifiedAddress, visitAwaitingPeriod: undefined, visitAddressPromptAt: undefined,
        } } : {}) });
      return turn(text, true);
    };
    if (!proof && mode.visitAddress && (fresh?.visitActiveContracts ?? 0) > 1 && fresh) {
      return { ...turn(multiContractOutageQuestion(fresh.visitMultiConnectionFinding), false, "waiting_customer"),
        clarifying: true,
        after: async (sent) => { if (sent) await repository.update(ticket.id, { intent, diagnosis: { ...fresh, visitAddressPromptAt: at().toISOString(), visitAddressAttempts: 0 } }); } };
    }
    if (fresh?.incident && fresh.visitContractId)
      return turn("O IXC indica uma falha de rede na sua região. A equipe está acompanhando; não precisa abrir uma ordem individual agora.");
    const evidence = mode.strictOpticalTriage ? exactOptical(fresh) : fresh?.visitEvidence;
    if (proof && fresh?.verdict === "blocked")
      return handoff("O IXC indica que a conexão desse endereço está bloqueada, não que a fibra esteja sem sinal. Vou deixar o suporte conferir a situação.");
    if (proof && ((fresh?.visitExistingOrder?.contractId === proof.contractId) || fresh?.visitOrderLinkUnknown ||
        (!mode.strictOpticalTriage && fresh?.openServiceOrderId && fresh.visitContractId === proof.contractId))) {
      // O responsável pela escrita faz a conferência final da ordem. Sem ela não expomos número de outra unidade.
      return handoff("Encontrei uma ordem técnica em aberto no cadastro. O suporte vai confirmar se é deste endereço antes de abrir outra.");
    }
    if (!fresh || fresh.incident || !evidence || fresh.verdict === "blocked" || (proof && proof.contractId !== evidence.contractId) || (unresolved && (mode.strictOpticalTriage ? exactOptical(ticket.diagnosis)?.contractId : ticket.diagnosis?.visitEvidence?.contractId) !== evidence.contractId))
      return handoff("Não consegui confirmar o sinal do endereço no IXC. A equipe de suporte vai conferir antes de marcar uma visita.");
    if (evidence.signal === "reaching" && !unresolved) {
      const address = proof ? { contractId: proof.contractId, loginId: proof.loginId, addressKey: proof.addressKey, ...(proof.reference ? { reference: proof.reference } : {}) } : undefined;
      const pending = { ...fresh, visitTroubleshooting: true, ...(address ? { visitAddressProof: address, visitPinWasProvided: !!proof?.pin, visitAddressPromptAt: ticket.diagnosis?.visitAddressPromptAt } : {}) };
      return { ...turn("Pela leitura da fibra, o sinal está chegando. Isso não confirma que a internet já voltou. A falta de internet acontece em todos os aparelhos ou só em um?", false, "waiting_customer"),
        after: async (delivered) => { if (delivered) await repository.update(ticket.id, { diagnosis: pending, intent }); } };
    }
    if (unresolved && !confirmed && proof && ticket.diagnosis?.visitPinWasProvided) {
      return { ...turn("Entendi, vou seguir com a visita. Pode compartilhar a localização de novo pra eu colocar na O.S.? Se preferir, pode mandar só a rua e o número.", false, "waiting_customer"),
        after: async (sent) => { if (sent) await repository.update(ticket.id, { diagnosis: {
          ...fresh, visitAddressProof: proof, visitAwaitingFinalPin: true, visitAddressPromptAt: at().toISOString(),
        }, intent }); } };
    }
    const finding = opticalFindingText({ ...(evidence as { basis?: "carrier_loss"; readAt?: string }), signal: evidence.signal });
    const team = await repository.findOpen(ticket.channel, ticket.conversationId);
    if (team?.id !== ticket.id || team.stage === "handoff") return turn("A equipe de suporte está com seu atendimento.", true);
    if (mode.strictOpticalTriage && proof && !period) {
      // O período é uma preferência, não um agendamento. Nenhuma escrita no IXC até o próximo turno.
      // Não guardar coordenadas no diagnóstico; a integração de pin continua separada.
      const { pin: _pin, ...verifiedAddress } = proof;
      void _pin;
      if (proof.pin) return handoff("Recebi sua localização. Vou deixar o suporte conferir o endereço e combinar a visita com você.");
      return { ...turn(`${finding} ${visitPeriodQuestion(at())}`, false, "waiting_customer"),
        clarifying: true,
        after: async (sent) => { if (sent) await repository.update(ticket.id, { intent, diagnosis: { ...fresh,
          visitAddressProof: verifiedAddress, visitAwaitingPeriod: true, visitTroubleshooting: unresolved,
          visitAddressPromptAt: at().toISOString() } }); } };
    }
    intakeNow = { intent, summary: sanitizeHandoffText(finding + " Relato: " + (confirmed ? "Cliente confirmou o endereço afetado." : currentText) +
      (period ? `
Melhor período: ${period}` : "")).slice(0, 500), at: at().toISOString() };
    await repository.update(ticket.id, { intake: intakeNow, queue: queueForIntent(intent), intent });
    const order = await runServiceOrder(intent, evidence.contractId, true, proof, period);
    const result = order && "id" in order ? order.existing
      ? `Já tem uma O.S. nº ${order.id} para a equipe técnica acompanhar. Não abri outra.`
      : `Abri a O.S. nº ${order.id} no IXC para esse endereço.${period ? " Registrei sua preferência de período; a equipe ainda precisa confirmar o horário." : ""}`
      : "Não consegui confirmar uma O.S. agora. Deixei o caso com o suporte para conferir.";
    return handoff(`${finding} ${result}`);
  };
  const contractChoice = async (text: string): Promise<TriageTurn | undefined> => {
    const options = ticket.selfService?.options ?? [];
    const plain = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
    const number = /^\s*(?:o\s+|op[cç][aã]o\s+|n[uú]mero\s+)?(\d)\s*[.)!]?\s*$/i.exec(plain)?.[1];
    const byNumber = number ? options[Number(number) - 1] : undefined;
    const byStreet = byNumber ? undefined : options.filter((option) => {
      const street = option.label.split(/[,-]/)[0].normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
      return street.length > 3 && plain.includes(street);
    });
    const picked = byNumber ?? (byStreet?.length === 1 ? byStreet[0] : undefined);
    if (!picked) return undefined;
    const intent = (intakeNow?.intent ?? ticket.intent ?? "technical_visit") as Intent;
    ticket.selfService = { ...ticket.selfService!, step: "verified", at: at().toISOString() };
    await repository.update(ticket.id, { selfService: ticket.selfService }).catch(() => undefined);
    const order = await runServiceOrder(intent, picked.contractId);
    return { text: `Certo, ${picked.label}. ${requestFooter(ticket.protocol, queueForIntent(intent), at(), order)}`, status: "replied", intent,
      label: "Endereço escolhido para a OS", handoff: true, keepInQueue: true };
  };
  const serviceOrderCpf = async (text: string): Promise<TriageTurn | undefined> => {
    if (ticket.selfService?.step === "awaiting_choice") return contractChoice(text);
    if (!awaitingCpf(ticket) || !mode.customerByDocument) return undefined;
    const found = extractDocument(text);
    if (!found.digits && !found.invalid) return undefined;
    const attempts = (ticket.selfService?.attempts ?? 0) + 1;
    const intent = (intakeNow?.intent ?? ticket.intent ?? "technical_visit") as Intent;
    const stamp = at().toISOString();
    const turn = (body: string, waiting = false): TriageTurn => ({
      text: body, status: waiting ? "waiting_customer" : "replied", intent, label: "CPF do titular para a OS",
      storedCustomerText: "[documento omitido]", handoff: !waiting, clarifying: waiting, keepInQueue: true,
    });
    const team = "A equipe abre a ordem de serviço e fala com você por aqui.";
    if (!found.digits) {
      const last = attempts >= MAX_CPF_ATTEMPTS;
      await saveOutcome(last ? "skipped" : "awaiting_cpf", last ? "CPF inválido duas vezes: a equipe abre a OS." : "CPF inválido: a IA pediu de novo.",
        { purpose: "service_order", step: "invalid_cpf", at: stamp, attempts });
      return turn(last ? `Não consegui confirmar o CPF. ${team}` : INVALID_CPF_TEXT, !last);
    }
    let match: { id: string; phoneMatches: boolean } | undefined;
    try { match = await withinBudget(mode.customerByDocument(found.digits, ticket.conversationId), DIAGNOSIS_BUDGET_MS); }
    catch {
      await saveOutcome("failed", "O IXC não respondeu à consulta do CPF: a equipe abre a OS.", { purpose: "service_order", step: "unavailable", at: stamp, attempts });
      return turn(`Não consegui consultar o cadastro agora. ${team}`);
    }
    if (!match) {
      await saveOutcome("skipped", "Nenhum cadastro no IXC com o CPF informado: a equipe confere e abre a OS.", { purpose: "service_order", step: "mismatch", at: stamp, attempts });
      return turn(`Não encontrei cadastro com esse documento. ${team}`);
    }
    const identification: TicketIdentification = match.phoneMatches ? "identified" : "cpf_only";
    ticket.identification = identification; ticket.ixcCustomerId = match.id;
    ticket.selfService = { purpose: "service_order", step: "verified", at: stamp, attempts };
    await repository.update(ticket.id, { identification, ixcCustomerId: match.id, selfService: ticket.selfService }).catch(() => undefined);
    const order = await runServiceOrder(intent);
    return turn(`Cadastro confirmado, obrigado! ${requestFooter(ticket.protocol, queueForIntent(intent), at(), order)}`);
  };
  return {
    requestHuman: async () => {
      const current = await repository.findOpen(ticket.channel, ticket.conversationId);
      if (current?.id !== ticket.id) throw Error("HUMAN_QUEUE_CHANGED");
      const queue = current.queue ?? (current.intent ? queueForIntent(current.intent) : "atendimento");
      await repository.update(current.id, { queue, stage: "handoff",
        ...(current.intent ? {} : { intent: "human_handoff", intentSource: "flow", intentConfidence: 100 }) });
      const saved = await repository.findOpen(ticket.channel, ticket.conversationId);
      if (saved?.id !== current.id || saved.stage !== "handoff" || saved.queue !== queue) throw Error("HUMAN_QUEUE_UNCONFIRMED");
      return { protocol: saved.protocol, queue };
    },
    intercept: async (text, context) => {
      const preference = servicePreferences(text);
      // O setor e o bloqueio do menu anterior precisam existir de fato antes
      // de a resposta prometer que o Financeiro assume a contestação.
      if (preference.dispute && !preference.directThreat && !preference.ambiguousThreat) {
        const intent = "financial_invoice";
        try {
          const alreadyQueued = ticket.stage === "handoff" && ticket.queue === "financeiro";
          const patch = { stage: "handoff" as const, intent, queue: queueForIntent(intent), selfService: null };
          await repository.update(ticket.id, patch);
          Object.assign(ticket, patch);
          const text = alreadyQueued
            ? "A contestação já está com o financeiro para conferência. Não enviei outro código."
            : BILLING_DISPUTE_REPLY;
          return { text, status: "replied", intent, label: "Contestação na fila do Financeiro", handoff: true,
            handoffReason: "billing_dispute" };
        } catch {
          return { text: "Entendi que você não reconhece a cobrança. Não enviei nenhum código e não consegui registrar o encaminhamento agora.",
            status: "replied", intent, label: "Contestação sem encaminhamento confirmado", handoff: false };
        }
      }
      // Mudança explícita de assunto não é resposta de endereço nem autorização de visita.
      // Retira a pendência técnica e deixa a intenção passar pelas mesmas travas de antes.
      if (mode.strictOpticalTriage && ticket.intent === "technical_no_connection" &&
          (ticket.diagnosis?.visitAddressPromptAt || ticket.diagnosis?.visitAwaitingPeriod)) {
        const incoming = analyzeIntent(text);
        const plain = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim()
          .replace(/[.!]+$/, "").replace(/\s*,\s*/g, " ").replace(/\s+/g, " ");
        const restored = /^(?:(?:pronto|sim) )?(?:(?:a )?(?:minha )?(?:internet|conexao) )?(?:ja )?voltou(?: (?:agora|ao normal|a funcionar|aqui|sim))?$|^(?:(?:a )?internet )?(?:(?:ja |ta |esta )?funcionando(?: normalmente)?(?: agora)?)$/.test(plain);
        const cancelled = /^(?:(?:eu )?desisti da visita|(?:pode )?cancelar (?:a )?visita|nao (?:precisa(?: mais)? (?:de |da )?|quero(?: mais)? (?:a )?)visita)$/.test(plain);
        if (context.autoReply && ticket.stage !== "handoff" && (restored || cancelled)) {
          const diagnosis = { ...ticket.diagnosis, visitAddressPromptAt: undefined, visitAddressProof: undefined,
            visitAwaitingPeriod: undefined, visitTroubleshooting: undefined, visitAwaitingFinalPin: undefined, visitPinWasProvided: undefined,
            visitStoppedBeforeWriteAt: at().toISOString() };
          // Limpa somente a solicitação ainda não enviada, nunca altera uma ordem existente no IXC.
          await repository.update(ticket.id, { diagnosis });
          ticket.diagnosis = diagnosis;
          diagnosisNow = diagnosis;
          return { text: restored ? "Que bom que voltou! Está funcionando normalmente nos aparelhos agora?"
            : "Tudo bem, não vou seguir com esse pedido de visita. Se já houver uma O.S. aberta, ela não foi cancelada por aqui.",
            status: restored ? "waiting_customer" : "replied", intent: "technical_no_connection",
            label: restored ? "Conexão restabelecida antes da visita" : "Pedido de visita não enviado", handoff: false };
        }
        if (incoming.confidence >= 0.9 && (incoming.intent.startsWith("financial_") || incoming.intent === "human_handoff")) {
          const diagnosis = { ...ticket.diagnosis, visitAddressPromptAt: undefined, visitAddressProof: undefined,
            visitAwaitingPeriod: undefined, visitTroubleshooting: undefined, visitAwaitingFinalPin: undefined };
          await repository.update(ticket.id, { diagnosis });
          ticket.diagnosis = diagnosis;
          diagnosisNow = diagnosis;
          return undefined;
        }
      }
      if (mode.strictOpticalTriage && context.autoReply && ticket.stage !== "handoff" && ticket.diagnosis?.visitStoppedBeforeWriteAt &&
          visitPeriodChoice(text)) {
        return { text: "Aquele pedido de visita não seguiu. A internet voltou a falhar?", status: "waiting_customer",
          intent: "technical_no_connection", label: "Período recebido depois de desistência", handoff: false };
      }
      if (mode.strictOpticalTriage && mode.verifiedNoConnectionFlow && mode.visitAddress && context.autoReply &&
          ticket.stage !== "handoff" && ticket.intent === "technical_no_connection" && ticket.diagnosis?.visitAwaitingPeriod &&
          ticket.diagnosis.visitAddressProof) {
        const previous = ticket.diagnosis;
        const askedAt = Date.parse(previous.visitAddressPromptAt ?? "");
        const receivedAt = Date.parse(mode.trustInboundAt ?? "");
        const period = visitPeriodChoice(text);
        if (period && Number.isFinite(receivedAt) && receivedAt >= Math.floor(askedAt / 1000) * 1000 && receivedAt <= at().valueOf() &&
            at().valueOf() >= askedAt && at().valueOf() - askedAt < 15 * 60_000)
          return noConnection(!!previous.visitTroubleshooting, text, previous.visitAddressProof, period);
        const intent = "technical_no_connection";
        await repository.update(ticket.id, { stage: "handoff", intent, queue: queueForIntent(intent), diagnosis: {
          ...previous, visitAwaitingPeriod: undefined, visitAddressPromptAt: undefined,
        } });
        return { text: "Vou deixar o suporte conferir esse endereço e combinar o melhor período com você. Ainda não abri uma O.S.",
          status: "replied", intent, label: "Período ou endereço a confirmar", handoff: true };
      }
      if (mode.verifiedNoConnectionFlow && mode.visitAddress && context.autoReply && ticket.stage !== "handoff" &&
          ticket.intent === "technical_no_connection" && ticket.diagnosis?.visitAddressPromptAt && !ticket.diagnosis.visitTroubleshooting && ticket.ixcCustomerId) {
        const previous = ticket.diagnosis;
        const askedAt = Date.parse(previous.visitAddressPromptAt!);
        const elapsed = at().valueOf() - askedAt;
        const receivedAt = Date.parse(mode.trustInboundAt ?? "");
        const sentAfterAsk = Number.isFinite(receivedAt) && receivedAt >= Math.floor(askedAt / 1000) * 1000 && receivedAt <= at().valueOf();
        const intent = "technical_no_connection";
        const proof = sentAfterAsk && elapsed >= 0 && elapsed < 15 * 60_000 && await withinBudget(sameHolder(), DIAGNOSIS_BUDGET_MS).catch(() => false)
          ? await withinBudget(mode.visitAddress(ticket.ixcCustomerId, text, mode.visitPin), DIAGNOSIS_BUDGET_MS).catch(() => undefined) : undefined;
        const matchesPrevious = !previous.visitAwaitingFinalPin || (proof?.contractId === previous.visitAddressProof?.contractId &&
          proof?.addressKey === previous.visitAddressProof?.addressKey);
        if (proof && matchesPrevious) {
          const reference = proof.reference ?? (previous.visitAwaitingFinalPin ? previous.visitAddressProof?.reference : undefined);
          return { ...await noConnection(!!previous.visitAwaitingFinalPin, text, { ...proof, ...(reference ? { reference } : {}) }),
            storedCustomerText: "[endereço de visita confirmado]" };
        }
        const attempts = (previous.visitAddressAttempts ?? 0) + 1;
        if (attempts >= 2 || !(elapsed >= 0 && elapsed < 15 * 60_000)) {
          await repository.update(ticket.id, { stage: "handoff", intent, queue: queueForIntent(intent), diagnosis: { ...previous, visitAddressPromptAt: undefined } });
          return { text: "Não consegui confirmar qual endereço está sem internet. Vou passar para o suporte conferir, sem abrir uma O.S. no lugar errado.",
            status: "replied", intent, label: "Endereço inconclusivo", handoff: true };
        }
        return { text: "Não consegui identificar o endereço com segurança. Pode me mandar o nome da rua e o número da casa?",
          status: "waiting_customer", intent, clarifying: true, label: "Confirmar rua e número",
          after: async (sent) => { if (sent) await repository.update(ticket.id, { diagnosis: { ...previous, visitAddressAttempts: attempts } }); } };
      }
      if (ticket.selfService?.purpose === "service_order") return serviceOrderCpf(text);
      if (mode.verifiedNoConnectionFlow && context.autoReply && ticket.stage !== "handoff" &&
          ticket.intent === "technical_no_connection" && ticket.diagnosis?.visitTroubleshooting && !awaitingCpf(ticket)) {
        const plain = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
        if (/nao (?:voltou|resolveu|funcionou|adiantou)|continua (?:sem|igual|ruim|caindo)|ainda (?:esta |to |ta )?sem/.test(plain)) return noConnection(true, text);
        if (/\b(?:voltou|resolveu|funcionou)\b/.test(plain) && !/\bnao\b/.test(plain))
          return { text: "Que bom que voltou! Se acontecer de novo, me chama por aqui.", status: "replied", intent: "technical_no_connection", label: "Conexão restaurada pelo cliente", handoff: false,
            after: async (delivered) => { if (delivered) await repository.update(ticket.id, { status: "closed", closedAt: at().toISOString(), closedReason: "resolved", ...(ticket.diagnosis?.visitAddressProof ? { diagnosis: { ...ticket.diagnosis, visitAddressProof: undefined, visitAddressPromptAt: undefined, visitPinWasProvided: undefined } } : {}) }); } };
        if (/^\s*(?:sim|nao|ja|todos|um|ok|beleza)[.!?]*\s*$|\b(?:aparelho|roteador|reinici|wifi|wi-fi)\b/.test(plain))
          return { text: "Só para eu confirmar: depois desses testes, a internet voltou ou continua sem funcionar?", status: "waiting_customer",
            intent: "technical_no_connection", label: "Confirmação dos testes de conexão", handoff: false };
      }
      if (!trustState) {
        // Um relato técnico explícito não é resposta a um menu financeiro anterior.
        const local = analyzeIntent(text);
        if (local.intent === "technical_no_connection" && local.confidence >= 0.9) return undefined;
        return invoiceHooks.intercept?.(text, context);
      }
      if (!awaitingCpf(ticket)) return undefined;
      const found = extractDocument(text);
      if (!/^\s*[\d.\/ -]{11,22}\s*$/.test(text) && !found.digits) return undefined;
      const stamp = at().toISOString();
      let verified = false;
      if (context.autoReply && ticket.stage !== "handoff" && fresh(trustState) && found.digits && invoice && ticket.ixcCustomerId) {
        try {
          verified = await withinBudget(sameHolder(), DIAGNOSIS_BUDGET_MS) &&
            (await withinBudget(invoice.lookup.documentOf(ticket.ixcCustomerId), DIAGNOSIS_BUDGET_MS))?.replace(/\D/g, "") === found.digits;
        } catch { /* no verified identity */ }
      }
      const eligible = verified && /^\s*[\d.\/ -]{11,22}\s*$/.test(text);
      return {
        text: eligible ? 'Prontinho, titular confirmado! Para eu conferir a liberação, me responde “Pode liberar minha internet”.'
          : "Desculpa, não consegui confirmar o titular para a liberação com segurança. Se quiser, um atendente confere com você.",
        status: eligible ? "waiting_customer" : "replied", intent: "financial_unlock",
        label: "Conferência do titular para desbloqueio", handoff: false, clarifying: eligible,
        storedCustomerText: "[documento omitido]",
        after: async (sent, messageId) => repository.update(ticket.id, { selfService: eligible && sent && messageId
          ? {purpose:"trust_unlock",step:"verified",at:at().toISOString(),attempts:1,verifiedHolderId:ticket.ixcCustomerId!,unlockPromptMessageId:messageId}
          : {purpose:"trust_unlock",step:"mismatch",at:stamp,attempts:1} }),
      };
    },
    afterClassify: async (classified, context) => {
      const step = trustState ? undefined : await invoiceHooks.afterClassify?.(classified, context);
      if (step || !context.autoReply) return step;
      // "Sem internet" tem um fluxo só (Vinícius, 02/12: "pode unificar os dois fluxos"): o diagnóstico responde primeiro
      // (bloqueio, contrato não ativo, massiva, OS aberta); sem sinal na casa, a IA avisa e segue para localização e
      // período, e a OS sai; com sinal ou sem dado, a IA conversa pelo roteiro. O fluxo verificado do Breno fica só no piloto
      // de endereço (2–8 contratos, número e cadastro de teste dele): fora dele, a regra de "evidência" mandava a maioria
      // para "não consegui confirmar o sinal" sem OS — o IXC lê a fibra a cada ~30 min e o limite era 30.
      const noInternet = classified.intent === "technical_no_connection" && ticket.stage !== "handoff";
      if (mode.verifiedNoConnectionFlow && mode.visitAddress && noInternet && !mode.strictOpticalTriage)
        return noConnection(false, context.text ?? "");
      if (!DIAGNOSABLE_INTENTS.has(classified.intent)) return undefined;
      // Um relato de falta de conexão pede evidência do turno, não o diagnóstico de uma fala anterior.
      const started = Date.now();
      let diagnosis = await diagnoseTicket(repository, ticket, classified.intent, diagnose, DIAGNOSIS_BUDGET_MS, !!mode.agent && noInternet);
      if (noInternet && mode.strictOpticalTriage && mode.verifiedNoConnectionFlow && mode.visitAddress &&
          ticket.identification === "identified" && (diagnosis?.visitActiveContracts ?? 0) > 1 && diagnosis) {
        diagnosedNow = true;
        diagnosisNow = diagnosis;
        return { text: multiContractOutageQuestion(diagnosis.visitMultiConnectionFinding),
          status: "waiting_customer", intent: "technical_no_connection", label: "Confirmar o endereço antes da visita", clarifying: true, handoff: false,
          after: async (sent) => { if (sent) await repository.update(ticket.id, { intent: "technical_no_connection",
            diagnosis: { ...diagnosis!, visitAddressPromptAt: at().toISOString(), visitAddressAttempts: 0 } }); } };
      }
      if (mode.strictOpticalTriage && noInternet && ticket.identification === "identified") {
        strictNoConnectionTurn = true;
        diagnosedNow = true;
        const unique = (diagnosis?.visitActiveContracts ?? 0) === 1 && !!diagnosis?.visitContractId;
        const remaining = DIAGNOSIS_BUDGET_MS - (Date.now() - started);
        if (unique && diagnosis && !diagnosis.visitOpticalEvidence && !diagnosis.incident &&
            !diagnosis.visitExistingOrder && !diagnosis.visitOrderLinkUnknown && !["blocked", "not_active"].includes(diagnosis.verdict) && remaining >= 2000)
          diagnosis = await diagnoseTicket(repository, ticket, classified.intent, diagnose, remaining, true) ?? diagnosis;
        diagnosisNow = diagnosis ?? null;
        const toSupport = async (message: string): Promise<TriageTurn> => {
          const intent = "technical_no_connection";
          await repository.update(ticket.id, { stage: "handoff", intent, queue: queueForIntent(intent) });
          return { text: message, status: "replied", intent, label: "Conferência de fibra pelo suporte", handoff: true };
        };
        if ((diagnosis?.visitActiveContracts ?? 0) > 1)
          return toSupport(multiContractOutageQuestion(diagnosis?.visitMultiConnectionFinding, true));
        if (diagnosis?.visitExistingOrder?.contractId && diagnosis.visitExistingOrder.contractId === diagnosis.visitContractId) {
          const intent = "technical_no_connection";
          return { text: `Você já tem a O.S. nº ${diagnosis.visitExistingOrder.id} aberta pra esse endereço. Não abri outra. 💚`,
            status: "replied", intent, label: "O.S. do endereço afetado", handoff: false };
        }
        if (diagnosis?.visitOrderLinkUnknown)
          return toSupport("Encontrei uma ordem de serviço no cadastro, mas não consegui confirmar se é desse endereço. Deixei o atendimento com o suporte pra conferir antes de abrir outra.");
        if (!diagnosis || !diagnosis.visitContractId ||
            (!diagnosis.visitOpticalEvidence && !diagnosis.incident && diagnosis.verdict !== "not_active"))
          return toSupport("Entendo como ficar sem internet atrapalha. Não consegui confirmar o sinal desse endereço no IXC e deixei seu caso com o suporte pra conferir por aqui. 💚");
        // Ignore uma O.S. antiga cujo contrato não é o afetado.
        diagnosis = { ...diagnosis, openServiceOrderId: null };
        diagnosisNow = diagnosis;
        const optical = diagnosis.visitOpticalEvidence;
        if (optical && !diagnosis.incident && diagnosis.verdict === "offline") {
          if (optical.signal === "missing" && optical.basis === "carrier_loss")
            return { text: `${opticalFindingText(optical)} ${visitPeriodQuestion(at())}`,
              status: "waiting_customer", intent: classified.intent, label: "Queda por perda de link: visita técnica" };
          if (optical.signal === "missing")
            return { text: diagnosis.needsLocation && !ticket.location ? NO_SIGNAL_LOCATION_TEXT : `Dei uma olhada aqui no sistema e vi que o sinal da internet não está chegando na sua casa. ${visitPeriodQuestion(at())}`,
              status: "waiting_customer", intent: classified.intent, label: "Sem sinal confirmado: visita técnica" };
          if (optical.signal === "critical")
            return { text: `O IXC mostrou que o sinal da fibra desse endereço está muito fraco. ${visitPeriodQuestion(at())}`,
              status: "waiting_customer", intent: classified.intent, label: "Sinal crítico confirmado: visita técnica" };
        }
      }
      if (!diagnosis) return undefined;
      diagnosedNow = true;
      diagnosisNow = diagnosis;
      if (mode.internalDiagnosisOnly) return undefined;
      if (mode.agent && noInternet && (diagnosis.visitActiveContracts ?? 0) > 1) {
        const intent = "technical_no_connection";
        await repository.update(ticket.id, { stage: "handoff", intent, queue: queueForIntent(intent) });
        return { text: multiContractOutageQuestion(diagnosis.visitMultiConnectionFinding, true),
          status: "replied", intent, label: "Conferir o endereço com o suporte", handoff: true };
      }
      if (noInternet && diagnosis.verdict === "blocked") {
        // Bloqueio não prova perda de sinal nem autoriza abrir a segunda via. Mantém o caso
        // no suporte até confirmar a causa, sem prometer restabelecimento após pagamento.
        const intent = "technical_no_connection";
        await repository.update(ticket.id, { stage: "handoff", intent, queue: queueForIntent(intent) });
        return { text: "Não consegui confirmar o sinal no IXC. Encaminhei seu atendimento ao suporte técnico para conferir a conexão.",
          status: "replied", intent, label: "Sinal inconclusivo em contrato bloqueado", handoff: true };
      }
      if (context.confirmedLosReport && noInternet && !diagnosis.incident && !diagnosis.openServiceOrderId) {
        const intent = "technical_no_connection";
        await repository.update(ticket.id, { stage: "handoff", intent, queue: queueForIntent(intent) });
        return { text: "Entendi que é a luz LOS. O suporte vai conferir a conexão e o endereço no IXC antes de abrir uma O.S.",
          status: "replied", intent, label: "Relato LOS encaminhado para conferência", handoff: true };
      }
      // Modo autônomo: conexão ativa ou fora sem causa conhecida não encerra a conversa — a IA usa
      // o diagnóstico (sinal da fibra, login, luzes) para conduzir o suporte.
      // Sem sinal chegando na casa (Vinícius, 01/12): não adianta mexer no aparelho — a IA já avisa que manda a equipe
      // técnica e pergunta só o período da visita; com a resposta, o pedido fecha e a OS sai (`n8n-channel-service`).
      if (!mode.strictOpticalTriage && mode.agent && diagnosis.verdict === "offline" && signalAtHome(diagnosis, at().valueOf()) === "missing")
        return { text: diagnosis.needsLocation && !ticket.location ? NO_SIGNAL_LOCATION_TEXT : `Dei uma olhada aqui no sistema e vi que o sinal da internet não está chegando na sua casa. ${visitPeriodQuestion(at())}`, status: "waiting_customer", intent: classified.intent, label: "Sem sinal na casa: visita técnica" };
      if (mode.agent && !(diagnosis.verdict === "blocked" || diagnosis.verdict === "not_active" || diagnosis.incident || diagnosis.openServiceOrderId)) return undefined;
      const canAskCpf = !!invoice && ticket.identification === "identified" && !!ticket.ixcCustomerId;
      const reply = diagnosisReply(diagnosis, canAskCpf);
      if (!reply) return undefined;
      return {
        text: reply.text, status: reply.askCpf ? "waiting_customer" : "replied", intent: classified.intent, label: "Resposta pelo diagnóstico",
        // O cliente bloqueado por atraso já entra no fluxo da segunda via: a resposta dele é o CPF.
        after: async (delivered) => { if (delivered && reply.askCpf) await repository.update(ticket.id, { selfService: { step: "awaiting_cpf", at: at().toISOString(), attempts: 0 } }); },
      };
    },
    menuChoice: (text) => (ticket.stage === "clarifying" ? menuChoice(text) : undefined),
    // Pergunta uma vez por atendimento: se a resposta à pergunta também for vaga,
    // segue o caminho normal (que passa para um atendente) em vez de repetir o menu.
    // Fora do horário vai como lista clicável, já dizendo quando há gente.
    clarification: (classified) => {
      if (!(ticket.stage === "new" && (classified.confidence < CLARIFY_BELOW || classified.intent === "general_information"))) return undefined;
      // Modo autônomo é conversa: cumprimento ou pedido vago ganha "Olá! Aqui é o suporte da BBNET. Me conta o que está
      // acontecendo?" do modelo (roteiro STYLE), não menu numerado — cliente leigo não responde "1" (pedido de 24/11).
      if (mode.agent) return undefined;
      return mode.offHours ? { text: offHoursMenuText(at()), interactive: TRIAGE_LIST } : { text: CLARIFY_TEXT };
    },
    context: () => {
      const strict = mode.strictOpticalTriage && (strictNoConnectionTurn || ticket.intent === "technical_no_connection");
      const multipleWithoutExactMatch = (diagnosisNow?.visitActiveContracts ?? 0) > 1 && !diagnosisNow?.visitAddressProof;
      const currentOptical = currentOpticalEvidence(diagnosisNow, at().valueOf());
      const facts = mode.internalDiagnosisOnly || !diagnosisNow ? [] : multipleWithoutExactMatch
        ? ["O cadastro tem mais de um endereço. Não associe o diagnóstico do IXC a um endereço que ainda não foi confirmado."] : strict
        ? currentOptical ? [
          currentOptical.signal === "reaching" ? "Leitura óptica recente no login certo: o sinal da fibra chega. Isso não confirma que a internet funciona nem que o defeito esteja no Wi-Fi." :
            currentOptical.signal === "critical" ? "Leitura óptica recente no login certo: o sinal da fibra está fraco." :
              currentOptical.basis === "carrier_loss" ? "O concentrador registrou perda de portadora (Lost-Carrier) no login certo e a conexão não voltou. Não há leitura óptica: pode ser fibra ou ONU sem energia — não afirme qual das duas." :
                "Ausência de sinal óptico registrada após a queda no login certo.",
          "Sessão de internet: " + (diagnosisNow.verdict === "online" ? "conectada" : diagnosisNow.verdict === "offline" ? "desconectada" : "não confirmada") + ".",
        ] : ["Não confirme o sinal nem a causa: falta uma leitura atual para o endereço afetado."]
        : [...diagnosisNow.facts, `Leitura do sistema: ${diagnosisNow.next}`];
      if (intakeNow && !mode.internalDiagnosisOnly) facts.push(`Pedido já registrado neste atendimento (${intakeNow.intent}): ${intakeNow.summary}`);
      return { topic: ticket.intent, identified: ticket.identification === "identified" && !!ticket.ixcCustomerId, facts, registered: !!intakeNow, selfServiceDone: ticket.selfService?.step === "verified", signal: multipleWithoutExactMatch ? undefined : strict ? currentOptical?.signal === "reaching" ? "reaching" : currentOptical?.signal === "missing" ? "missing" : undefined : signalAtHome(diagnosisNow, at().valueOf()), openedAt: ticket.openedAt, offHours: !!mode.offHours, protocol: ticket.protocol, resumesAt: nextOpeningText(at()) };
    },
    closeTicket: async () => {
      await repository.update(ticket.id, { status: "closed", closedAt: at().toISOString(), closedReason: "resolved" });
    },
    registerRequest: async (summary, intent) => {
      // A ficha vai para quem não estava na conversa: sem CPF, e-mail nem telefone.
      intakeNow = { intent, summary: sanitizeHandoffText(summary).slice(0, 1500), at: at().toISOString() };
      await repository.update(ticket.id, { intake: intakeNow, queue: queueForIntent(intent) });
    },
    trustUnlock: async (promisedDate, currentText) => {
      if (!mode.trustUnlock) return undefined;
      if (ticket.identification !== "identified" || !ticket.ixcCustomerId) return { status: "denied", text: TRUST_UNLOCK_TEXT.unidentified };
      if (mode.trustIdentity && ticket.stage === "handoff") return undefined;
      const explicit = /^(?:pode liberar minha internet|quero desbloquear minha internet)[.!?]?$/iu.test(currentText?.trim() ?? "");
      let holderVerified = false;
      if (mode.trustIdentity && trustState?.step === "verified" && fresh(trustState) && trustState.verifiedHolderId === ticket.ixcCustomerId) {
        if (!explicit) return { status:"denied", text:"Para conferir a liberação deste atendimento, responda “Pode liberar minha internet”." };
        const inboundAt = Date.parse(mode.trustInboundAt ?? "");
        const proofAt = Date.parse(trustState.at);
        if (!Number.isFinite(inboundAt) || inboundAt <= proofAt || inboundAt > at().valueOf() || !trustState.unlockPromptMessageId
            || !await mode.trustPromptDelivered?.(trustState.unlockPromptMessageId).catch(() => false))
          return { status:"denied", text:"Ainda não consegui confirmar essa solicitação. Responda à mensagem de confirmação mais recente." };
        try { holderVerified = await withinBudget(sameHolder(), DIAGNOSIS_BUDGET_MS); } catch { /* fail closed */ }
      } else if (!mode.trustIdentity) holderVerified = ticket.selfService?.step === "verified";
      const outcome = await mode.trustUnlock({ customerId: ticket.ixcCustomerId, ticketId: ticket.id, holderVerified, promisedDate })
        .catch((): TrustUnlockOutcome => ({ status: "failed", text: TRUST_UNLOCK_TEXT.failed }));
      // Falta o CPF: a próxima fala do cliente é o documento, e a conferência da segunda via cuida dela.
      if (outcome.status === "needs_cpf") await repository.update(ticket.id, { selfService: { step: "awaiting_cpf", at: at().toISOString(), attempts: 0, ...(mode.trustIdentity ? {purpose:"trust_unlock" as const} : {}) } }).catch(() => undefined);
      return outcome;
    },
    openServiceOrder: async (intent) => {
      if (!mode.serviceOrder || !intakeNow) return undefined;
      if ((ticket.intent === "technical_no_connection" || intent === "technical_no_connection") &&
          (ticket.stage === "handoff" || (diagnosisNow?.visitActiveContracts ?? 0) > 1)) {
        // Antes era um return mudo: o cliente pedia o técnico, nada acontecia e a ficha não dizia por quê (bancada de 05/12).
        await saveOutcome("blocked", ticket.stage === "handoff" && (diagnosisNow?.visitActiveContracts ?? 0) <= 1 ? HANDED_TO_TEAM_DETAIL : ADDRESS_UNCONFIRMED_DETAIL);
        return undefined;
      }
      if (!known()) {
        if (!intent.startsWith("technical_")) return undefined;
        // Sem cadastro certo pelo telefone a OS não tem em quem nascer: a IA pede o CPF e abre na resposta seguinte.
        if (mode.customerByDocument) {
          await saveOutcome("awaiting_cpf", `${IDENTIFICATION_LABELS[ticket.identification] ?? ticket.identification}: a IA pediu o CPF do titular para abrir a OS.`,
            { purpose: "service_order", step: "awaiting_cpf", at: at().toISOString(), attempts: 0 });
          return { needsCpf: true };
        }
        await saveOutcome("skipped", `${IDENTIFICATION_LABELS[ticket.identification] ?? ticket.identification}: sem cadastro para abrir a OS, a equipe abre.`);
        return undefined;
      }
      return runServiceOrder(intent);
    },
    footer: (context) => {
      const lines: string[] = [];
      // Pedido completo: uma linha só, com o protocolo e quando a equipe continua.
      if (context?.request) {
        lines.push(requestFooter(ticket.protocol, queueForIntent(context.request), at(), context.serviceOrder));
        if (ticket.protocol) protocolInFooter = true;
        return lines.join("\n");
      }
      if (ticket.protocol && !ticket.protocolSentAt) { lines.push(protocolFooter(ticket.protocol)); protocolInFooter = true; }
      // A abertura fora do horário já diz quando há gente; nas respostas, a promessa "um atendente" ganha data.
      // Resposta que resolve (`handoff: false`) não precisa: ninguém foi prometido.
      // Só na primeira resposta do atendimento (01/12: o aviso em toda mensagem deixava a conversa com cara de robô).
      if (mode.offHours && !context?.clarifying && context?.handoff !== false && !ticket.protocolSentAt) lines.push(offHoursNote(at()));
      return lines.length ? lines.join("\n") : undefined;
    },
    record: async (entry) => {
      await recordTriage(repository, ticket, { ...entry, protocolIncluded: entry.protocolIncluded && protocolInFooter }).catch(() => undefined);
      if (!entry.clarifying && !diagnosedNow) await diagnoseTicket(repository, ticket, entry.intent, diagnose);
    },
  };
}

/**
 * O começo de cada fala do cliente: atendimento aberto (ou continuado), cliente
 * identificado e a triagem pronta para o canal.
 *
 * Nunca derruba o atendimento: se a tabela não responder, devolve `undefined` e
 * o canal segue como antes — sem protocolo e sem menu, mas respondendo.
 */
export async function startTriage(
  repository: TicketRepository,
  input: { channel: string; conversationId: string; lookup: CustomerLookup; identify?: PhoneIdentify; customerByDocument?: DocumentLookup; diagnose?: Diagnose; invoice?: InvoiceOptions; offHours?: boolean; internalDiagnosisOnly?: boolean; verifiedNoConnectionFlow?: boolean; strictOpticalTriage?: boolean; agent?: boolean; serviceOrder?: ServiceOrderOpener; trustUnlock?: TrustUnlocker; visitAddress?: VisitAddressLookup; visitPin?: VisitPin; trustIdentity?: CustomerLookup; trustInboundAt?: string; trustPromptDelivered?: (messageId: string) => Promise<boolean>; now?: number },
): Promise<{ ticket: TicketRow; hooks: TriageHooks; knownCustomer: CustomerLookup; awaitingAnswer: boolean; handedOff: boolean } | undefined> {
  try {
    const { ticket: opened } = await openOrContinueTicket(repository, input);
    const ticket = await identifyTicketCustomer(repository, opened, input.identify ?? input.lookup);
    return {
      ticket, hooks: triageHooks(repository, ticket, input.diagnose, input.invoice, { offHours: input.offHours, internalDiagnosisOnly: input.internalDiagnosisOnly, verifiedNoConnectionFlow: input.verifiedNoConnectionFlow, strictOpticalTriage: input.strictOpticalTriage, agent: input.agent, serviceOrder: input.serviceOrder, customerByDocument: input.customerByDocument, trustUnlock: input.trustUnlock, visitAddress: input.visitAddress, visitPin: input.visitPin, trustIdentity: input.trustIdentity, trustInboundAt: input.trustInboundAt, trustPromptDelivered: input.trustPromptDelivered, now: input.now === undefined ? undefined : () => input.now as number }), knownCustomer: knownCustomer(ticket),
      // A IA perguntou algo (assunto ou CPF): a resposta do cliente merece resposta.
      awaitingAnswer: ticket.stage === "clarifying" || awaitingCpf(ticket),
      // A IA passou para o atendente neste atendimento: no modo autônomo, ela não volta a falar sozinha.
      handedOff: ticket.stage === "handoff",
    };
  } catch {
    return undefined;
  }
}

export function ticketSummary(row: TicketRow): TicketSummary {
  return {
    protocol: row.protocol, status: row.status, openedAt: row.openedAt, closedAt: row.closedAt, closedReason: row.closedReason,
    identification: row.identification, ixcCustomerId: row.ixcCustomerId, intent: row.intent, intentSource: row.intentSource,
    intentConfidence: row.intentConfidence, queue: row.queue, stage: row.stage, protocolSentAt: row.protocolSentAt,
    diagnosis: row.diagnosis, selfService: row.selfService, intake: row.intake ?? null,
  };
}

type Row = typeof supportTickets.$inferSelect;
const toTicket = (row: Row): TicketRow => ({
  id: row.id, channel: row.channel, conversationId: row.externalConversationId, protocol: row.protocol,
  status: row.status === "closed" ? "closed" : "open", openedAt: row.openedAt, lastCustomerAt: row.lastCustomerAt,
  closedAt: row.closedAt, closedReason: row.closedReason,
  identification: (row.identification as TicketIdentification) ?? "pending", ixcCustomerId: row.ixcCustomerId,
  intent: row.intent, intentSource: row.intentSource, intentConfidence: row.intentConfidence, queue: row.queue,
  stage: (row.stage as TicketStage) ?? "new", protocolSentAt: row.protocolSentAt,
  diagnosis: (row.diagnosis as ConnectionDiagnosis | null) ?? null,
  selfService: (row.selfService as InvoiceSelfService | null) ?? null,
  intake: (row.intake as TicketIntake | null) ?? null,
  location: (row.location as TicketRow["location"]) ?? null,
});

export class DbTicketRepository implements TicketRepository {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly db: any;
  constructor(db: unknown) { this.db = db; }

  async findOpen(channel: string, conversationId: string) {
    const rows: Row[] = await this.db.select().from(supportTickets)
      .where(and(eq(supportTickets.channel, channel), eq(supportTickets.externalConversationId, conversationId), eq(supportTickets.status, "open"))).limit(1);
    return rows[0] ? toTicket(rows[0]) : undefined;
  }

  /** Atendimentos resolvidos (não os fechados por inatividade) desde `sinceIso`: a pesquisa pós-atendimento sai deles. */
  async resolvedSince(channel: string, sinceIso: string): Promise<TicketRow[]> {
    const rows: Row[] = await this.db.select().from(supportTickets)
      .where(and(eq(supportTickets.channel, channel), eq(supportTickets.status, "closed"), eq(supportTickets.closedReason, "resolved"), gte(supportTickets.closedAt, sinceIso)))
      .orderBy(asc(supportTickets.closedAt)).limit(200);
    return rows.map(toTicket);
  }
  async latest(channel: string, conversationId: string) {
    const rows: Row[] = await this.db.select().from(supportTickets)
      .where(and(eq(supportTickets.channel, channel), eq(supportTickets.externalConversationId, conversationId)))
      .orderBy(desc(supportTickets.seq)).limit(1);
    return rows[0] ? toTicket(rows[0]) : undefined;
  }

  async openMany(conversationIds: string[]) {
    if (conversationIds.length === 0) return new Map<string, TicketRow>();
    const rows: Row[] = await this.db.select().from(supportTickets)
      .where(and(inArray(supportTickets.externalConversationId, conversationIds), eq(supportTickets.status, "open")));
    return new Map(rows.map((row) => [`${row.channel}:${row.externalConversationId}`, toTicket(row)]));
  }

  async create(row: Omit<TicketRow, "protocol">) {
    const rows: Array<{ seq: number }> = await this.db.insert(supportTickets).values({
      id: row.id, channel: row.channel, externalConversationId: row.conversationId, status: row.status,
      openedAt: row.openedAt, lastCustomerAt: row.lastCustomerAt, identification: row.identification, stage: row.stage,
    }).onConflictDoNothing().returning({ seq: supportTickets.seq });
    return rows[0];
  }

  async update(id: string, patch: TicketPatch) {
    await this.db.update(supportTickets).set(patch).where(eq(supportTickets.id, id));
  }

  async closeIdle(beforeIso: string, nowIso: string) {
    const rows: Array<{ id: string }> = await this.db.update(supportTickets).set({ status: "closed", closedAt: nowIso, closedReason: "inactivity" })
      .where(and(eq(supportTickets.status, "open"), ne(supportTickets.stage, "handoff"), lt(supportTickets.lastCustomerAt, beforeIso)))
      .returning({ id: supportTickets.id });
    return rows.length;
  }
}

export class MemoryTicketRepository implements TicketRepository {
  readonly tickets: TicketRow[] = [];
  private seq = 0;
  failUpdates = false;
  async findOpen(channel: string, conversationId: string) {
    return this.tickets.find((t) => t.channel === channel && t.conversationId === conversationId && t.status === "open");
  }
  async resolvedSince(channel: string, sinceIso: string) {
    return this.tickets.filter((t) => t.channel === channel && t.status === "closed" && t.closedReason === "resolved" && (t.closedAt ?? "") >= sinceIso);
  }
  async latest(channel: string, conversationId: string) {
    return [...this.tickets].reverse().find((t) => t.channel === channel && t.conversationId === conversationId);
  }
  async closeIdle(beforeIso: string, nowIso: string) {
    const idle = this.tickets.filter((t) => t.status === "open" && t.stage !== "handoff" && t.lastCustomerAt < beforeIso);
    for (const t of idle) Object.assign(t, { status: "closed", closedAt: nowIso, closedReason: "inactivity" });
    return idle.length;
  }
  async openMany(conversationIds: string[]) {
    return new Map(this.tickets.filter((t) => t.status === "open" && conversationIds.includes(t.conversationId)).map((t) => [`${t.channel}:${t.conversationId}`, t]));
  }
  async create(row: Omit<TicketRow, "protocol">) {
    // Checagem e inclusão sem `await` no meio, como o índice único faz no banco.
    if (this.tickets.some((t) => t.channel === row.channel && t.conversationId === row.conversationId && t.status === "open")) return undefined;
    this.tickets.push({ ...row, protocol: null });
    return { seq: ++this.seq };
  }
  async update(id: string, patch: TicketPatch) {
    if (this.failUpdates) throw new Error("banco fora");
    const index = this.tickets.findIndex((t) => t.id === id);
    if (index >= 0) this.tickets[index] = { ...this.tickets[index], ...patch };
  }
}
