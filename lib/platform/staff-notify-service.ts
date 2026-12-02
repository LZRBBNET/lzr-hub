import { staffNotifyRecipients } from "../../db/schema.ts";
import type { OutboundRepository } from "./outbound-service.ts";
import { TEMPLATES, TEMPLATE_LANGUAGE } from "./outbound-shared.ts";

/**
 * Aviso aos gerentes quando a IA abre uma OS no IXC (Vinícius, 02/12/2026). Vai por **modelo aprovado**
 * (`staffOsOpened`): o gerente não conversa com o número do bot, e fora da janela de 24 h a Meta só aceita modelo.
 *
 * - Lista de gerentes no banco (`staff_notify_recipients`): o repositório é público. Lista vazia = desligado.
 * - Um aviso por OS e por gerente, reservado no ledger `outbound_messages` **antes** do envio (kind `os_notify`):
 *   webhook reentregue ou OS lida de novo não repetem o aviso.
 * - Só OS **nova** (`success`): "já existia OS" não é novidade para ninguém.
 * - Do cliente, o nome (Vinícius, 02/12: "colocar o nome do cliente"), o código do IXC e a cidade — sem telefone, CPF ou
 *   endereço. O nome vai só no envio: o ledger guarda OS e gerente, não os parâmetros da mensagem.
 */

/** Gerente e a equipe que ele integra, com as cidades e os técnicos (nome no IXC) pelos quais ela responde. */
export interface StaffRecipientInput { phone: string; name: string; team: string; cities: string[]; technicians: string[] }
export interface StaffRecipient extends StaffRecipientInput { active: boolean }

export interface StaffNotifyRepository {
  list(): Promise<StaffRecipient[]>;
  replaceAll(rows: StaffRecipientInput[], updatedBy: string): Promise<void>;
}

export class DbStaffNotifyRepository implements StaffNotifyRepository {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly db: any;
  constructor(db: unknown) { this.db = db; }
  async list() {
    const rows = await this.db.select().from(staffNotifyRecipients);
    return rows.map((row: StaffRecipient) => ({ phone: row.phone, name: row.name, active: row.active, team: row.team ?? "", cities: row.cities ?? [], technicians: row.technicians ?? [] }));
  }
  async replaceAll(rows: StaffRecipientInput[], updatedBy: string) {
    const now = new Date().toISOString();
    // Numa transação: quem lê no meio nunca vê a lista vazia (e um aviso não se perde na troca).
    await this.db.transaction(async (tx: { delete: (t: unknown) => Promise<unknown>; insert: (t: unknown) => { values: (v: unknown) => Promise<unknown> } }) => {
      await tx.delete(staffNotifyRecipients);
      if (rows.length) await tx.insert(staffNotifyRecipients).values(rows.map((row) => ({ ...row, active: true, updatedBy, createdAt: now, updatedAt: now })));
    });
  }
}

export class MemoryStaffNotifyRepository implements StaffNotifyRepository {
  readonly rows: StaffRecipient[] = [];
  async list() { return this.rows; }
  async replaceAll(rows: StaffRecipientInput[]) { this.rows.splice(0, this.rows.length, ...rows.map((row) => ({ ...row, active: true }))); }
}

/** Confere a lista vinda da tela: nome e WhatsApp com DDD (com ou sem 55), sem repetir número. */
export function validateRecipients(value: unknown): { ok: true; recipients: StaffRecipientInput[] } | { ok: false; reason: string } {
  if (!Array.isArray(value)) return { ok: false, reason: "Envie a lista de gerentes." };
  const seen = new Set<string>();
  const recipients: StaffRecipientInput[] = [];
  const names = (list: unknown) => (Array.isArray(list) ? list : []).map((item) => String(item ?? "").trim().slice(0, 120)).filter(Boolean).slice(0, 200);
  for (const item of value) {
    const row = item as { phone?: unknown; name?: unknown; team?: unknown; cities?: unknown; technicians?: unknown };
    const name = String(row.name ?? "").trim();
    let phone = String(row.phone ?? "").replace(/\D/g, "");
    if (phone.length === 10 || phone.length === 11) phone = `55${phone}`;
    if (!name) return { ok: false, reason: "Cada gerente precisa de um nome." };
    if (!/^55\d{10,11}$/.test(phone)) return { ok: false, reason: `WhatsApp inválido para ${name}: use DDD e número.` };
    if (seen.has(phone)) return { ok: false, reason: `O número de ${name} aparece duas vezes.` };
    seen.add(phone);
    recipients.push({ phone, name, team: String(row.team ?? "").trim().slice(0, 60), cities: names(row.cities), technicians: names(row.technicians) });
  }
  return { ok: true, recipients };
}

const SUBJECTS: Record<string, string> = {
  technical_no_connection: "sem internet", technical_slow: "internet lenta", technical_wifi: "Wi-Fi",
  technical_restart: "equipamento", technical_visit: "visita técnica", technical_ticket: "chamado técnico",
};
export const osSubjectLabel = (intent: string) => SUBJECTS[intent] ?? "técnico";

export interface OsOpenedNotice { orderId: string; intent: string; customerId: string; protocol: string | null; technicianName?: string; cityName?: string }
export interface StaffNotifyDeps {
  recipients: StaffNotifyRepository;
  ledger: Pick<OutboundRepository, "reserve" | "finish">;
  send: (input: { to: string; name: string; language: string; bodyParams: string[] }) => Promise<{ ok: true; messageId: string } | { ok: false; reason: string }>;
  /** Nome e cidade do cliente no IXC (melhor esforço: falhou, o aviso sai só com o código). */
  contact?: (customerId: string) => Promise<{ name?: string; city?: string } | undefined>;
}

const PARTICLES = new Set(["da", "das", "de", "do", "dos", "e"]);
/**
 * Nome do cadastro do IXC como se escreve ("MARIA DA SILVA" → "Maria da Silva"), numa linha e com até 60 caracteres:
 * a Meta recusa parâmetro com quebra de linha ou espaços seguidos, e o aviso é para ler de relance.
 */
export function customerDisplayName(name: string): string {
  const words = name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g, " ").trim().split(/\s+/).filter(Boolean);
  const titled = words.map((word, index) => {
    const lower = word.toLocaleLowerCase("pt-BR");
    return index > 0 && PARTICLES.has(lower) ? lower : lower.replace(/(^|[-'])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toLocaleUpperCase("pt-BR"));
  }).join(" ");
  return titled.length > 60 ? `${titled.slice(0, 59).trimEnd()}…` : titled;
}

/** Os parâmetros do modelo, na ordem: OS, assunto, cliente, cidade, técnico, protocolo. */
export function osNoticeParams(notice: OsOpenedNotice, contact?: { name?: string; city?: string }): string[] {
  const name = contact?.name ? customerDisplayName(contact.name) : "";
  return [
    notice.orderId,
    osSubjectLabel(notice.intent),
    name ? `${name} (código ${notice.customerId})` : `código ${notice.customerId}`,
    notice.cityName?.trim() || contact?.city?.trim() || "cidade não informada",
    notice.technicianName?.trim() || "a definir pelo setor",
    notice.protocol ?? "sem protocolo",
  ];
}

const fold = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const SMALL = new Set(["de", "da", "das", "do", "dos", "e"]);
/** O nome da lista ("Ricarte", "Matheus Alemão") casa com o do IXC se todas as palavras dele estão no do IXC. */
export function technicianMatches(configured: string, ixcName: string): boolean {
  const wanted = fold(configured).split(" ").filter((word) => word.length > 1 && !SMALL.has(word));
  const have = new Set(fold(ixcName).split(" "));
  return wanted.length > 0 && wanted.every((word) => have.has(word));
}

/**
 * Para qual equipe vai o aviso (Vinícius, 02/12: "com base no técnico que entrar lá no IXC… para o gerente
 * responsável"; as duas equipes recebem juntas o que é de uma das suas cidades). Primeiro pelo técnico da OS; sem
 * técnico, ou técnico de mais de uma equipe, pela cidade; sem nenhum dos dois, todos os gerentes — melhor um aviso a
 * mais do que uma OS que ninguém viu.
 */
export function recipientsFor(recipients: StaffRecipient[], notice: Pick<OsOpenedNotice, "technicianName" | "cityName">): { rows: StaffRecipient[]; by: "technician" | "city" | "all" } {
  const teams = (match: (row: StaffRecipient) => boolean) => new Set(recipients.filter(match).map((row) => row.team));
  const pick = (found: Set<string>) => recipients.filter((row) => found.has(row.team));
  if (notice.technicianName) {
    const found = teams((row) => row.technicians.some((name) => technicianMatches(name, notice.technicianName!)));
    if (found.size === 1) return { rows: pick(found), by: "technician" };
  }
  if (notice.cityName) {
    const found = teams((row) => row.cities.some((city) => fold(city) === fold(notice.cityName!)));
    if (found.size === 1) return { rows: pick(found), by: "city" };
  }
  return { rows: recipients, by: "all" };
}

export async function notifyOsOpened(deps: StaffNotifyDeps, notice: OsOpenedNotice): Promise<{ sent: number; failed: number; skipped: number }> {
  const report = { sent: 0, failed: 0, skipped: 0 };
  const recipients = recipientsFor((await deps.recipients.list()).filter((row) => row.active), notice).rows;
  if (!recipients.length || !/^\d+$/.test(notice.orderId)) return report;
  const contact = await deps.contact?.(notice.customerId).catch(() => undefined);
  const params = osNoticeParams(notice, contact);
  const template = TEMPLATES.staffOsOpened;
  for (const recipient of recipients) {
    const entry = { kind: "os_notify", refId: notice.orderId, customerId: `staff:${recipient.phone}`, phone: recipient.phone, template: template.name };
    if (!await deps.ledger.reserve(entry)) { report.skipped++; continue; }
    const result = await deps.send({ to: recipient.phone, name: template.name, language: TEMPLATE_LANGUAGE, bodyParams: params })
      .catch((error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : "erro no envio" }));
    await deps.ledger.finish(entry, result.ok ? "sent" : "failed", result.ok ? result.messageId : null, result.ok ? null : result.reason.slice(0, 240)).catch(() => undefined);
    if (result.ok) report.sent++; else report.failed++;
  }
  return report;
}
