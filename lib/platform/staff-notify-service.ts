import { staffNotifyRecipients } from "../../db/schema.ts";
import type { OutboundRepository } from "./outbound-service.ts";
import { TEMPLATES, TEMPLATE_LANGUAGE, firstName } from "./outbound-shared.ts";

/**
 * Aviso aos gerentes quando a IA abre uma OS no IXC (Vinícius, 02/12/2026). Vai por **modelo aprovado**
 * (`staffOsOpened`): o gerente não conversa com o número do bot, e fora da janela de 24 h a Meta só aceita modelo.
 *
 * - Lista de gerentes no banco (`staff_notify_recipients`): o repositório é público. Lista vazia = desligado.
 * - Um aviso por OS e por gerente, reservado no ledger `outbound_messages` **antes** do envio (kind `os_notify`):
 *   webhook reentregue ou OS lida de novo não repetem o aviso.
 * - Só OS **nova** (`success`): "já existia OS" não é novidade para ninguém.
 * - Do cliente, só o primeiro nome, o código do IXC e a cidade — sem telefone, CPF ou endereço.
 */

export interface StaffRecipient { phone: string; name: string; active: boolean }

export interface StaffNotifyRepository {
  list(): Promise<StaffRecipient[]>;
  replaceAll(rows: Array<{ phone: string; name: string }>, updatedBy: string): Promise<void>;
}

export class DbStaffNotifyRepository implements StaffNotifyRepository {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly db: any;
  constructor(db: unknown) { this.db = db; }
  async list() {
    const rows = await this.db.select().from(staffNotifyRecipients);
    return rows.map((row: { phone: string; name: string; active: boolean }) => ({ phone: row.phone, name: row.name, active: row.active }));
  }
  async replaceAll(rows: Array<{ phone: string; name: string }>, updatedBy: string) {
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
  async replaceAll(rows: Array<{ phone: string; name: string }>) { this.rows.splice(0, this.rows.length, ...rows.map((row) => ({ ...row, active: true }))); }
}

/** Confere a lista vinda da tela: nome e WhatsApp com DDD (com ou sem 55), sem repetir número. */
export function validateRecipients(value: unknown): { ok: true; recipients: Array<{ phone: string; name: string }> } | { ok: false; reason: string } {
  if (!Array.isArray(value)) return { ok: false, reason: "Envie a lista de gerentes." };
  const seen = new Set<string>();
  const recipients: Array<{ phone: string; name: string }> = [];
  for (const item of value) {
    const row = item as { phone?: unknown; name?: unknown };
    const name = String(row.name ?? "").trim();
    let phone = String(row.phone ?? "").replace(/\D/g, "");
    if (phone.length === 10 || phone.length === 11) phone = `55${phone}`;
    if (!name) return { ok: false, reason: "Cada gerente precisa de um nome." };
    if (!/^55\d{10,11}$/.test(phone)) return { ok: false, reason: `WhatsApp inválido para ${name}: use DDD e número.` };
    if (seen.has(phone)) return { ok: false, reason: `O número de ${name} aparece duas vezes.` };
    seen.add(phone);
    recipients.push({ phone, name });
  }
  return { ok: true, recipients };
}

const SUBJECTS: Record<string, string> = {
  technical_no_connection: "sem internet", technical_slow: "internet lenta", technical_wifi: "Wi-Fi",
  technical_restart: "equipamento", technical_visit: "visita técnica", technical_ticket: "chamado técnico",
};
export const osSubjectLabel = (intent: string) => SUBJECTS[intent] ?? "técnico";

export interface OsOpenedNotice { orderId: string; intent: string; customerId: string; protocol: string | null }
export interface StaffNotifyDeps {
  recipients: StaffNotifyRepository;
  ledger: Pick<OutboundRepository, "reserve" | "finish">;
  send: (input: { to: string; name: string; language: string; bodyParams: string[] }) => Promise<{ ok: true; messageId: string } | { ok: false; reason: string }>;
  /** Primeiro nome e cidade do cliente no IXC (melhor esforço: falhou, o aviso sai só com o código). */
  contact?: (customerId: string) => Promise<{ name?: string; city?: string } | undefined>;
}

/** Os parâmetros do modelo, na ordem: OS, assunto, cliente, cidade, protocolo. */
export function osNoticeParams(notice: OsOpenedNotice, contact?: { name?: string; city?: string }): string[] {
  const first = contact?.name ? firstName(contact.name) : "";
  return [
    notice.orderId,
    osSubjectLabel(notice.intent),
    first ? `${first} (código ${notice.customerId})` : `código ${notice.customerId}`,
    contact?.city?.trim() || "cidade não informada",
    notice.protocol ?? "sem protocolo",
  ];
}

export async function notifyOsOpened(deps: StaffNotifyDeps, notice: OsOpenedNotice): Promise<{ sent: number; failed: number; skipped: number }> {
  const report = { sent: 0, failed: 0, skipped: 0 };
  const recipients = (await deps.recipients.list()).filter((row) => row.active);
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
