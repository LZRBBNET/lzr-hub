import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, notInArray, sql } from "drizzle-orm";
import { outboundMessages, syncCheckpoints, whatsappOptOuts } from "../../db/schema.ts";
import type { IxcCustomerContactDto, IxcDueInvoiceDto } from "../integrations/ixc/types.ts";
import type { SendResult } from "../integrations/meta/cloud-client.ts";
import type { NetworkIncidentRow } from "./incidents-service.ts";
import {
  BILLING_STAGES, TEMPLATES, TEMPLATE_LANGUAGE, brasiliaDate, canonicalPhone, firstName, formatDay, formatMoney, sendingHours, whatsappNumber,
  type TemplateKey,
} from "./outbound-shared.ts";

/**
 * Cobrança e avisos de rede que a BBNET manda primeiro, pelo WhatsApp (modelos aprovados).
 *
 * Quem dispara é o agendamento (`.github/workflows/outbound.yml` → `/api/jobs/outbound`): o app
 * não tem relógio. Cada rodada é limitada (`maxSends`) — a Meta tem limite diário de conversas
 * iniciadas pela empresa e cobra por mensagem — e retoma de onde parou: a reserva no ledger
 * (`outbound_messages`, índice único por aviso + referência + cliente) é o que impede mandar a
 * mesma cobrança duas vezes. A reserva vem **antes** do envio; envio que falhou fica marcado e
 * não é refeito sozinho.
 *
 * Do IXC só se lê o necessário, em lote: as faturas do dia numa consulta por página, e o
 * contato de até 200 clientes por consulta (`IN`) — a cota é de 30 consultas por minuto
 * para o processo inteiro, e o atendimento tem prioridade.
 */

export type OutboundStatus = "pending" | "sent" | "delivered" | "read" | "failed" | "skipped";

export interface OutboundEntry { kind: string; refId: string; customerId: string; phone: string; template: string }

export interface OutboundRepository {
  /** `false` = já existe (este aviso já saiu ou foi tentado para este cliente e referência). */
  reserve(entry: OutboundEntry): Promise<boolean>;
  finish(entry: Pick<OutboundEntry, "kind" | "refId" | "customerId">, status: OutboundStatus, externalMessageId: string | null, detail: string | null): Promise<void>;
  /** Clientes que já receberam este aviso desta referência — a normalização vai só para eles. */
  recipients(kind: string, refId: string): Promise<Array<{ customerId: string; phone: string }>>;
  sentSince(isoDate: string): Promise<number>;
  /** As últimas mensagens disparadas, com o recibo da Meta — para conferir um teste sem abrir o banco. */
  recent(limit: number): Promise<Array<{ kind: string; refId: string; customerId: string; phone: string; template: string; status: string; detail: string | null; createdAt: string; updatedAt: string }>>;
  /** Quantas por tipo, recibo e dia (Brasília) — o tamanho de cada rodada sem abrir o banco. */
  summary(): Promise<Array<{ kind: string; status: string; day: string; total: number }>>;
  /** Apaga a reserva de um aviso que não chegou, para a próxima rodada tentar de novo. Entregue ou lido não sai. */
  release(kind: string, refId: string, customerId: string): Promise<boolean>;
  /** Já saiu este tipo de aviso para este número desde `isoDate`? (pesquisa: uma por semana por número). */
  sentToPhoneSince(kind: string, phone: string, isoDate: string): Promise<boolean>;
  isOptedOut(phone: string): Promise<boolean>;
  setOptOut(phone: string, out: boolean, source: string): Promise<void>;
}

export class DbOutboundRepository implements OutboundRepository {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly db: any;
  constructor(db: unknown) { this.db = db; }
  async reserve(entry: OutboundEntry) {
    const now = new Date().toISOString();
    const rows = await this.db.insert(outboundMessages).values({ id: randomUUID(), ...entry, status: "pending", externalMessageId: null, detail: null, createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: [outboundMessages.kind, outboundMessages.refId, outboundMessages.customerId] }).returning({ id: outboundMessages.id });
    return rows.length === 1;
  }
  async finish(entry: Pick<OutboundEntry, "kind" | "refId" | "customerId">, status: OutboundStatus, externalMessageId: string | null, detail: string | null) {
    await this.db.update(outboundMessages).set({ status, externalMessageId, detail, updatedAt: new Date().toISOString() })
      .where(and(eq(outboundMessages.kind, entry.kind), eq(outboundMessages.refId, entry.refId), eq(outboundMessages.customerId, entry.customerId)));
  }
  async recipients(kind: string, refId: string) {
    return this.db.select({ customerId: outboundMessages.customerId, phone: outboundMessages.phone }).from(outboundMessages)
      .where(and(eq(outboundMessages.kind, kind), eq(outboundMessages.refId, refId), eq(outboundMessages.status, "sent")));
  }
  async sentSince(isoDate: string) {
    const rows = await this.db.select({ total: sql<number>`count(*)` }).from(outboundMessages)
      .where(and(eq(outboundMessages.status, "sent"), gte(outboundMessages.createdAt, isoDate)));
    return Number(rows[0]?.total ?? 0);
  }
  async recent(limit: number) {
    return this.db.select({ kind: outboundMessages.kind, refId: outboundMessages.refId, customerId: outboundMessages.customerId, phone: outboundMessages.phone,
      template: outboundMessages.template, status: outboundMessages.status, detail: outboundMessages.detail, createdAt: outboundMessages.createdAt, updatedAt: outboundMessages.updatedAt })
      .from(outboundMessages).orderBy(desc(outboundMessages.createdAt)).limit(limit);
  }
  async summary() {
    const day = sql<string>`to_char((${outboundMessages.createdAt})::timestamptz at time zone 'America/Sao_Paulo', 'YYYY-MM-DD')`;
    const rows = await this.db.select({ kind: outboundMessages.kind, status: outboundMessages.status, day, total: sql<number>`count(*)` })
      .from(outboundMessages).groupBy(outboundMessages.kind, outboundMessages.status, day).orderBy(desc(day));
    return rows.map((row: { kind: string; status: string; day: string; total: number }) => ({ ...row, total: Number(row.total) }));
  }
  async release(kind: string, refId: string, customerId: string) {
    const rows = await this.db.delete(outboundMessages)
      .where(and(eq(outboundMessages.kind, kind), eq(outboundMessages.refId, refId), eq(outboundMessages.customerId, customerId), notInArray(outboundMessages.status, ["delivered", "read"])))
      .returning({ id: outboundMessages.id });
    return rows.length > 0;
  }
  async sentToPhoneSince(kind: string, phone: string, isoDate: string) {
    const rows = await this.db.select({ id: outboundMessages.id }).from(outboundMessages)
      .where(and(eq(outboundMessages.kind, kind), eq(outboundMessages.phone, phone), eq(outboundMessages.status, "sent"), gte(outboundMessages.createdAt, isoDate))).limit(1);
    return rows.length > 0;
  }
  async isOptedOut(phone: string) {
    const rows = await this.db.select({ phone: whatsappOptOuts.phone }).from(whatsappOptOuts).where(eq(whatsappOptOuts.phone, phone)).limit(1);
    return rows.length > 0;
  }
  async setOptOut(phone: string, out: boolean, source: string) {
    if (!out) { await this.db.delete(whatsappOptOuts).where(eq(whatsappOptOuts.phone, phone)); return; }
    const now = new Date().toISOString();
    await this.db.insert(whatsappOptOuts).values({ phone, source, createdAt: now, updatedAt: now }).onConflictDoNothing();
  }
}

export class MemoryOutboundRepository implements OutboundRepository {
  readonly rows: Array<OutboundEntry & { status: OutboundStatus; externalMessageId: string | null; detail: string | null; createdAt: string }> = [];
  readonly optOuts = new Set<string>();
  async reserve(entry: OutboundEntry) {
    if (this.rows.some((row) => row.kind === entry.kind && row.refId === entry.refId && row.customerId === entry.customerId)) return false;
    this.rows.push({ ...entry, status: "pending", externalMessageId: null, detail: null, createdAt: new Date().toISOString() });
    return true;
  }
  async finish(entry: Pick<OutboundEntry, "kind" | "refId" | "customerId">, status: OutboundStatus, externalMessageId: string | null, detail: string | null) {
    const row = this.rows.find((item) => item.kind === entry.kind && item.refId === entry.refId && item.customerId === entry.customerId);
    if (row) Object.assign(row, { status, externalMessageId, detail });
  }
  async recipients(kind: string, refId: string) { return this.rows.filter((row) => row.kind === kind && row.refId === refId && row.status === "sent").map(({ customerId, phone }) => ({ customerId, phone })); }
  async sentSince(isoDate: string) { return this.rows.filter((row) => row.status === "sent" && row.createdAt >= isoDate).length; }
  async recent(limit: number) { return [...this.rows].reverse().slice(0, limit).map((row) => ({ ...row, updatedAt: row.createdAt })); }
  async summary() {
    const map = new Map<string, { kind: string; status: string; day: string; total: number }>();
    for (const row of this.rows) {
      const key = `${row.kind}|${row.status}|${row.createdAt.slice(0, 10)}`;
      const entry = map.get(key) ?? { kind: row.kind, status: row.status, day: row.createdAt.slice(0, 10), total: 0 };
      entry.total++; map.set(key, entry);
    }
    return [...map.values()];
  }
  async release(kind: string, refId: string, customerId: string) {
    const index = this.rows.findIndex((row) => row.kind === kind && row.refId === refId && row.customerId === customerId && row.status !== "delivered" && row.status !== "read");
    if (index < 0) return false;
    this.rows.splice(index, 1);
    return true;
  }
  async sentToPhoneSince(kind: string, phone: string, isoDate: string) { return this.rows.some((row) => row.kind === kind && row.phone === phone && row.status === "sent" && row.createdAt >= isoDate); }
  async isOptedOut(phone: string) { return this.optOuts.has(phone); }
  async setOptOut(phone: string, out: boolean) { if (out) this.optOuts.add(phone); else this.optOuts.delete(phone); }
}

export type TemplateSender = (input: { to: string; name: string; language: string; bodyParams: string[] }) => Promise<SendResult>;

export interface OutboundProvider {
  listOpenInvoicesDue(date: string, page: number, pageSize: number, correlationId: string): Promise<{ items: IxcDueInvoiceDto[]; total: number }>;
  listCustomerContacts(ids: string[], correlationId: string): Promise<IxcCustomerContactDto[]>;
  listCustomersInNeighborhood(neighborhood: string, page: number, pageSize: number, correlationId: string): Promise<{ items: IxcCustomerContactDto[]; total: number }>;
}

export interface OutboundRunOptions {
  provider: OutboundProvider;
  repository: OutboundRepository;
  send: TemplateSender;
  /** Com `dryRun`, conta e monta as mensagens sem reservar nem enviar nada. */
  dryRun: boolean;
  /** Teto desta rodada; o resto fica para a próxima. */
  maxSends: number;
  /** Teto do dia, contando o que já saiu hoje (limite de conversas da Meta). */
  dailyCap: number;
  correlationId: string;
  now?: () => Date;
  /**
   * Trava de teste (`OUTBOUND_ONLY_TO`): com números aqui, só eles recebem — o resto conta como `fora_do_teste` e nem
   * é reservado. É o "destino travado no 7530" do teste das boas-vindas e da pesquisa.
   */
  onlyTo?: ReadonlySet<string>;
  /** A mensagem que saiu também entra na conversa (Atendimentos), para o atendente e a IA verem o que o cliente recebeu. */
  onSent?: (input: { phone: string; waId?: string; text: string; messageId: string | null; kind: string }) => Promise<void>;
}

export interface OutboundReport {
  job: string;
  dryRun: boolean;
  /** Por aviso: quantos caberiam hoje, quantos saíram, por que o resto não saiu. Só contagens — nada de dado de cliente (fica no log do Actions). */
  stages: Record<string, { candidates: number; sent: number; skipped: Record<string, number> }>;
  sent: number;
  stoppedBy?: "max_per_run" | "daily_cap" | "meta_limit" | "outside_hours";
}

const bump = (map: Record<string, number>, key: string) => { map[key] = (map[key] ?? 0) + 1; };
/** O texto que o cliente recebeu: o corpo do modelo com as variáveis preenchidas. */
export const renderTemplate = (body: string, params: string[]) => body.replace(/\{\{(\d+)\}\}/g, (_match, n) => params[Number(n) - 1] ?? "");
/** A Meta disse que o limite acabou: parar a rodada inteira, não insistir mensagem por mensagem. */
const metaStop = (result: SendResult) => !result.ok && (result.kind === "rate_limited" || result.metaCode === 131048 || result.metaCode === 131049);

interface Delivery { kind: string; refId: string; contact: IxcCustomerContactDto; template: TemplateKey; params: string[] }

async function deliverAll(options: OutboundRunOptions, report: OutboundReport, stage: string, deliveries: Delivery[], budget: { left: number }): Promise<boolean> {
  const stats = report.stages[stage] ??= { candidates: 0, sent: 0, skipped: {} };
  for (const delivery of deliveries) {
    stats.candidates++;
    const phone = whatsappNumber(delivery.contact.whatsapp, delivery.contact.mobile);
    if (!delivery.contact.active) { bump(stats.skipped, "cliente_inativo"); continue; }
    if (!phone) { bump(stats.skipped, "sem_celular"); continue; }
    if (options.onlyTo && !options.onlyTo.has(canonicalPhone(phone))) { bump(stats.skipped, "fora_do_teste"); continue; }
    if (await options.repository.isOptedOut(canonicalPhone(phone))) { bump(stats.skipped, "pediu_para_sair"); continue; }
    if (options.dryRun) { stats.sent++; continue; }
    if (budget.left <= 0) return false;
    const template = TEMPLATES[delivery.template];
    const entry = { kind: delivery.kind, refId: delivery.refId, customerId: delivery.contact.id, phone, template: template.name };
    if (!await options.repository.reserve(entry)) { bump(stats.skipped, "ja_enviado"); continue; }
    const result = await options.send({ to: phone, name: template.name, language: TEMPLATE_LANGUAGE, bodyParams: delivery.params });
    await options.repository.finish(entry, result.ok ? "sent" : "failed", result.ok ? result.messageId : null, result.ok ? null : result.reason.slice(0, 240)).catch(() => undefined);
    if (result.ok) {
      stats.sent++; report.sent++; budget.left--;
      await options.onSent?.({ phone: canonicalPhone(phone), waId: result.waId, text: renderTemplate(template.body, delivery.params), messageId: result.messageId ?? null, kind: delivery.kind }).catch(() => undefined);
      continue;
    }
    bump(stats.skipped, `meta_${result.kind}`);
    if (metaStop(result)) { report.stoppedBy = "meta_limit"; return false; }
  }
  return true;
}

async function budgetFor(options: OutboundRunOptions, report: OutboundReport, at: Date): Promise<{ left: number } | undefined> {
  if (!options.dryRun && !sendingHours(at)) { report.stoppedBy = "outside_hours"; return undefined; }
  const today = `${brasiliaDate(at)}T03:00:00.000Z`; // meia-noite de Brasília
  const already = options.dryRun ? 0 : await options.repository.sentSince(today);
  const left = Math.min(options.maxSends, Math.max(options.dailyCap - already, 0));
  if (left <= 0 && !options.dryRun) { report.stoppedBy = "daily_cap"; return undefined; }
  return { left };
}

/** Lembrete 3 dias antes, vence hoje, 1 dia de atraso e véspera do bloqueio (7 dias). */
/* ------------------------------------------------- boas-vindas e pós-atendimento (Breno, 30/11) --- */

/** Ponto de parada das boas-vindas: o `id` do último cadastro do IXC já visto. */
export interface CursorStore {
  get(): Promise<number | null>;
  /** Só avança. */
  save(id: number, correlationId: string): Promise<void>;
  /** Reposiciona (inclusive para trás) — ação de administrador, auditada pela rota. */
  set(id: number, correlationId: string): Promise<void>;
}

export class DbCursorStore implements CursorStore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly db: any;
  private readonly subject: string;
  constructor(db: unknown, subject: string) { this.db = db; this.subject = subject; }
  async get() {
    const rows = await this.db.select({ cursor: syncCheckpoints.cursorMasked }).from(syncCheckpoints)
      .where(and(eq(syncCheckpoints.provider, "lzr"), eq(syncCheckpoints.subjectId, this.subject))).limit(1);
    const value = Number(rows[0]?.cursor);
    return rows[0] && Number.isFinite(value) ? value : null;
  }
  async save(id: number, correlationId: string) {
    const now = new Date().toISOString();
    await this.db.insert(syncCheckpoints).values({ id: `lzr:${this.subject}`, provider: "lzr", subjectId: this.subject, cursorMasked: String(id), lastSuccessAt: now, lastAttemptAt: now, status: "ok", correlationId, updatedAt: now })
      .onConflictDoUpdate({ target: [syncCheckpoints.provider, syncCheckpoints.subjectId],
        // Só avança: duas rodadas fora de ordem não fazem o ponto voltar (e mandar boas-vindas de novo).
        set: { cursorMasked: sql`greatest(coalesce(nullif(${syncCheckpoints.cursorMasked}, '')::bigint, 0), ${id})::text`, lastSuccessAt: now, lastAttemptAt: now, status: "ok", correlationId, updatedAt: now } });
  }
  async set(id: number, correlationId: string) {
    const now = new Date().toISOString();
    await this.db.insert(syncCheckpoints).values({ id: `lzr:${this.subject}`, provider: "lzr", subjectId: this.subject, cursorMasked: String(id), lastSuccessAt: now, lastAttemptAt: now, status: "ok", correlationId, updatedAt: now })
      .onConflictDoUpdate({ target: [syncCheckpoints.provider, syncCheckpoints.subjectId], set: { cursorMasked: String(id), lastAttemptAt: now, correlationId, updatedAt: now } });
  }
}

export class MemoryCursorStore implements CursorStore {
  value: number | null = null;
  async get() { return this.value; }
  async save(id: number) { this.value = Math.max(this.value ?? 0, id); }
  async set(id: number) { this.value = id; }
}

/** Cadastro mais velho que isso não ganha boas-vindas: o ponto de parada atrasou ou o cadastro foi importado. */
export const WELCOME_MAX_AGE_DAYS = 3;
const WELCOME_PER_RUN = 50;

/**
 * Boas-vindas a cada cadastro novo do IXC, feito pelo funil do LZR ou direto no IXC. A primeira rodada só marca o
 * cadastro mais novo como ponto de partida: a base que já existia não recebe nada. Depois, cada rodada lê os cadastros
 * criados desde o ponto, manda uma mensagem por cliente (`welcome`, referência = o próprio cadastro) e avança o ponto
 * até o último lido — se a rodada parar no meio (teto, horário, limite da Meta), a próxima continua de onde parou.
 */
export async function runWelcomeMessages(options: OutboundRunOptions & { provider: OutboundProvider & WelcomeProvider; cursor: CursorStore }): Promise<OutboundReport> {
  const at = (options.now ?? (() => new Date()))();
  const report: OutboundReport = { job: "welcome", dryRun: options.dryRun, stages: {}, sent: 0 };
  const start = await options.cursor.get();
  if (start === null) {
    const latest = await options.provider.latestCustomerId(options.correlationId);
    if (latest !== null && !options.dryRun) await options.cursor.save(latest, options.correlationId);
    report.stages.welcome = { candidates: 0, sent: 0, skipped: { ponto_inicial_marcado: 1 } };
    return report;
  }
  const budget = await budgetFor(options, report, at);
  if (!budget) return report;
  const created = await options.provider.listCustomersCreatedAfter(start, WELCOME_PER_RUN, options.correlationId);
  const stats = report.stages.welcome ??= { candidates: 0, sent: 0, skipped: {} };
  // Com a trava de teste, o ponto não passa por quem ela barrou: ao tirar a trava, esses cadastros ainda recebem
  // (dentro dos 3 dias). Em 01/12 três clientes novos ficariam sem boas-vindas para sempre por causa de um teste.
  let held = false;
  for (const customer of created) {
    const phone = whatsappNumber(customer.whatsapp, customer.mobile);
    if (options.onlyTo && !(phone && options.onlyTo.has(canonicalPhone(phone)))) {
      stats.candidates++; bump(stats.skipped, "fora_do_teste"); held = true;
      continue;
    }
    const createdAt = Date.parse(String(customer.createdAt).replace(" ", "T") + (customer.createdAt.length <= 10 ? "T12:00:00-03:00" : "-03:00"));
    const old = !Number.isFinite(createdAt) || at.getTime() - createdAt > WELCOME_MAX_AGE_DAYS * 86_400_000;
    if (old) { stats.candidates++; bump(stats.skipped, "cadastro_antigo"); }
    else if (!await deliverAll(options, report, "welcome", [{ kind: "welcome", refId: customer.id, contact: customer, template: "welcome", params: [firstName(customer.name)] }], budget)) {
      report.stoppedBy ??= "max_per_run";
      return report;
    }
    if (!options.dryRun && !held) await options.cursor.save(Number(customer.id), options.correlationId);
  }
  return report;
}

export interface BirthdayProvider {
  listCustomersBornOn(monthDay: string, page: number, pageSize: number, correlationId: string): Promise<{ items: IxcCustomerContactDto[]; total: number }>;
}

/**
 * Feliz aniversário no dia, para cliente ativo com celular. Uma vez por ano por cliente (`birthday`, referência = o ano):
 * rodada repetida no mesmo dia não manda de novo. Lê o IXC por página de 500 (~50 aniversariantes por dia).
 */
export async function runBirthdayMessages(options: OutboundRunOptions & { provider: OutboundProvider & BirthdayProvider }): Promise<OutboundReport> {
  const at = (options.now ?? (() => new Date()))();
  const report: OutboundReport = { job: "birthday", dryRun: options.dryRun, stages: {}, sent: 0 };
  const budget = await budgetFor(options, report, at);
  if (!budget) return report;
  const today = brasiliaDate(at);
  const year = today.slice(0, 4);
  for (let page = 1; page <= 10; page++) {
    const { items, total } = await options.provider.listCustomersBornOn(today.slice(5), page, 500, options.correlationId);
    const deliveries = items.map((contact): Delivery => ({ kind: "birthday", refId: year, contact, template: "birthday", params: [firstName(contact.name)] }));
    if (!await deliverAll(options, report, "birthday", deliveries, budget)) { report.stoppedBy ??= "max_per_run"; return report; }
    if (items.length < 500 || page * 500 >= total) break;
  }
  return report;
}

export interface WelcomeProvider {
  listCustomersCreatedAfter(lastId: number, pageSize: number, correlationId: string): Promise<Array<IxcCustomerContactDto & { createdAt: string }>>;
  latestCustomerId(correlationId: string): Promise<number | null>;
}

/** Atendimento resolvido, do jeito que a pesquisa precisa. */
export interface ResolvedTicket { id: string; conversationId: string; protocol: string | null; closedAt: string | null; ixcCustomerId: string | null; reopened: boolean }

/** A pesquisa sai 45 minutos depois de resolver, e não depois de 6 horas (aí a pergunta já não faz sentido). */
export const SURVEY_AFTER_MINUTES = 45;
export const SURVEY_UNTIL_HOURS = 6;
/** Uma pesquisa por número a cada 7 dias: quem fala muito com o suporte não é perguntado a cada atendimento. */
export const SURVEY_EVERY_DAYS = 7;

/**
 * Pesquisa pós-atendimento: "você foi bem atendido e ficou tudo certo?" com o protocolo, para cada atendimento
 * resolvido (pela equipe ou pela IA) entre 45 minutos e 6 horas atrás. Vai para o número da conversa — quem foi
 * atendido —, não para o telefone do cadastro. Não sai se o cliente voltou a falar depois (já há outro atendimento
 * aberto) nem se o número recebeu pesquisa nos últimos 7 dias.
 */
export async function runAfterServiceSurvey(options: OutboundRunOptions & { tickets: ResolvedTicket[] }): Promise<OutboundReport> {
  const at = (options.now ?? (() => new Date()))();
  const report: OutboundReport = { job: "survey", dryRun: options.dryRun, stages: {}, sent: 0 };
  const budget = await budgetFor(options, report, at);
  if (!budget) return report;
  const stats = report.stages.after_service ??= { candidates: 0, sent: 0, skipped: {} };
  const due = options.tickets.filter((ticket) => {
    const closed = Date.parse(ticket.closedAt ?? "");
    return Number.isFinite(closed) && at.getTime() - closed >= SURVEY_AFTER_MINUTES * 60_000 && at.getTime() - closed <= SURVEY_UNTIL_HOURS * 3_600_000;
  });
  const ids = [...new Set(due.map((ticket) => ticket.ixcCustomerId).filter((id): id is string => !!id))];
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 200) {
    for (const contact of await options.provider.listCustomerContacts(ids.slice(start, start + 200), options.correlationId)) names.set(contact.id, contact.name);
  }
  const weekAgo = new Date(at.getTime() - SURVEY_EVERY_DAYS * 86_400_000).toISOString();
  for (const ticket of due) {
    if (!ticket.protocol) { stats.candidates++; bump(stats.skipped, "sem_protocolo"); continue; }
    if (ticket.reopened) { stats.candidates++; bump(stats.skipped, "voltou_a_falar"); continue; }
    const phone = canonicalPhone(ticket.conversationId);
    if (await options.repository.sentToPhoneSince("after_service", phone, weekAgo)) { stats.candidates++; bump(stats.skipped, "pesquisa_recente"); continue; }
    const contact: IxcCustomerContactDto = { id: ticket.ixcCustomerId ?? `wa:${phone}`, name: names.get(ticket.ixcCustomerId ?? "") ?? "", mobile: phone, whatsapp: phone, active: true, neighborhood: "", city: "" };
    if (!await deliverAll(options, report, "after_service", [{ kind: "after_service", refId: ticket.id, contact, template: "afterService", params: [firstName(contact.name), ticket.protocol] }], budget)) {
      report.stoppedBy ??= "max_per_run";
      return report;
    }
  }
  return report;
}

export async function runBillingReminders(options: OutboundRunOptions): Promise<OutboundReport> {
  const at = (options.now ?? (() => new Date()))();
  const report: OutboundReport = { job: "billing", dryRun: options.dryRun, stages: {}, sent: 0 };
  const budget = await budgetFor(options, report, at);
  if (!budget) return report;
  for (const stage of BILLING_STAGES) {
    const date = brasiliaDate(at, stage.offsetDays);
    const invoices: IxcDueInvoiceDto[] = [];
    for (let page = 1; page <= 10; page++) {
      const { items, total } = await options.provider.listOpenInvoicesDue(date, page, 500, options.correlationId);
      invoices.push(...items);
      if (items.length < 500 || invoices.length >= total) break;
    }
    // Um aviso por cliente e etapa: quem tem duas faturas no mesmo dia recebe uma mensagem só (a maior).
    const byCustomer = new Map<string, IxcDueInvoiceDto>();
    for (const invoice of invoices) {
      if (!invoice.customerId || invoice.value <= 0) continue;
      const current = byCustomer.get(invoice.customerId);
      if (!current || invoice.value > current.value) byCustomer.set(invoice.customerId, invoice);
    }
    const ids = [...byCustomer.keys()];
    for (let start = 0; start < ids.length; start += 200) {
      const contacts = await options.provider.listCustomerContacts(ids.slice(start, start + 200), options.correlationId);
      const deliveries = contacts.map((contact): Delivery => {
        const invoice = byCustomer.get(contact.id) as IxcDueInvoiceDto;
        return { kind: stage.kind, refId: invoice.id, contact, template: stage.template, params: [firstName(contact.name), formatMoney(invoice.value), formatDay(invoice.dueAt)] };
      });
      if (!await deliverAll(options, report, stage.kind, deliveries, budget)) { report.stoppedBy ??= "max_per_run"; return report; }
    }
  }
  return report;
}

const sameCity = (a: string, b: string) => !a || !b || a.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim() === b.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const region = (incident: NetworkIncidentRow) => `${incident.neighborhood}, ${incident.city}`;
const windowText = (startIso: string, endIso: string) => {
  const hour = (iso: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)).replace(":00", "h").replace(":", "h");
  return `das ${hour(startIso)} às ${hour(endIso)}`;
};

/**
 * Avisos de rede pelas massivas registradas no LZR: começo (enquanto está aberta), normalização
 * (nas 24 horas depois de resolvida, só para quem recebeu o começo) e manutenção programada
 * (nas 48 horas antes da janela). O público é o cadastro do IXC daquele bairro e cidade.
 */
export async function runNetworkNotices(options: OutboundRunOptions & { incidents: NetworkIncidentRow[] }): Promise<OutboundReport> {
  const at = (options.now ?? (() => new Date()))();
  const report: OutboundReport = { job: "network", dryRun: options.dryRun, stages: {}, sent: 0 };
  const budget = await budgetFor(options, report, at);
  if (!budget) return report;
  const audience = async (incident: NetworkIncidentRow) => {
    const people: IxcCustomerContactDto[] = [];
    for (let page = 1; page <= 10; page++) {
      const { items, total } = await options.provider.listCustomersInNeighborhood(incident.neighborhood, page, 500, options.correlationId);
      people.push(...items.filter((item) => sameCity(item.city, incident.city)));
      if (items.length < 500 || page * 500 >= total) break;
    }
    return people;
  };
  for (const incident of options.incidents) {
    if (incident.kind === "maintenance") {
      const start = incident.scheduledStart ? Date.parse(incident.scheduledStart) : NaN;
      if (!incident.scheduledEnd || !Number.isFinite(start) || incident.status === "resolved" || start < at.getTime() || start - at.getTime() > 48 * 3_600_000) continue;
      const deliveries = (await audience(incident)).map((contact): Delivery => ({ kind: "maintenance", refId: incident.id, contact, template: "maintenance",
        params: [firstName(contact.name), region(incident), formatDay(brasiliaDate(new Date(start))), windowText(incident.scheduledStart as string, incident.scheduledEnd as string)] }));
      if (!await deliverAll(options, report, "maintenance", deliveries, budget)) { report.stoppedBy ??= "max_per_run"; return report; }
      continue;
    }
    if (incident.status !== "resolved") {
      const deliveries = (await audience(incident)).map((contact): Delivery => ({ kind: "outage_start", refId: incident.id, contact, template: "outageStart", params: [firstName(contact.name), region(incident)] }));
      if (!await deliverAll(options, report, "outage_start", deliveries, budget)) { report.stoppedBy ??= "max_per_run"; return report; }
      continue;
    }
    if (!incident.endedAt || at.getTime() - Date.parse(incident.endedAt) > 24 * 3_600_000) continue;
    // Normalização só para quem foi avisado do começo: quem não soube do problema não precisa saber que acabou.
    const told = await options.repository.recipients("outage_start", incident.id);
    if (!told.length) continue;
    for (let start = 0; start < told.length; start += 200) {
      const contacts = await options.provider.listCustomerContacts(told.slice(start, start + 200).map((item) => item.customerId), options.correlationId);
      const deliveries = contacts.map((contact): Delivery => ({ kind: "outage_end", refId: incident.id, contact, template: "outageEnd", params: [firstName(contact.name), region(incident)] }));
      if (!await deliverAll(options, report, "outage_end", deliveries, budget)) { report.stoppedBy ??= "max_per_run"; return report; }
    }
  }
  return report;
}
