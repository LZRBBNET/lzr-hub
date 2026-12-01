import { and, eq, gte, inArray, isNull, lt } from "drizzle-orm";
import { aiRedirects, outboundMessages, storeAttendants } from "../../db/schema.ts";
import { REDIRECT_DAYS, apologyText, cityKey, type StoreAttendant } from "./billing-apology-shared.ts";
import { canonicalPhone, firstName } from "./outbound-shared.ts";

/**
 * Quem recebeu a cobrança indevida de 01/12/2026 (Vinícius: "para os clientes que havia disparado, para você não
 * responder mais eles… mande entrar em contato com a atendente da cidade e envie o número e o cartão de contato").
 *
 * Na próxima fala do cliente (ou agora, para quem ainda está na janela de 24 horas): desculpas, "foi um teste", e o
 * cartão da atendente da cidade. Depois disso, por `REDIRECT_DAYS`, a IA não responde: as falas ficam guardadas.
 * "Já foi validado" só sai para quem não tem mais em aberto nenhuma das faturas dos avisos (conferido no IXC na hora).
 */

export interface RedirectRow { phone: string; customerId: string; invoiceIds: string[]; until: string; notifiedAt: string | null }

export interface BillingApologyRepository {
  attendants(): Promise<StoreAttendant[]>;
  replaceAttendants(rows: StoreAttendant[], updatedBy: string): Promise<void>;
  /** Os números da cobrança de 01/12 (ledger), agrupados por telefone. Grava só os que ainda não estão. */
  seedFromLedger(fromIso: string, toIso: string, untilIso: string): Promise<number>;
  active(phone: string, nowIso: string): Promise<RedirectRow | undefined>;
  pending(): Promise<RedirectRow[]>;
  markNotified(phone: string, nowIso: string, untilIso: string, cityName: string | null, first: string | null): Promise<void>;
}

const BILLING_KINDS = ["billing_block_warning", "billing_overdue_1", "billing_due_today", "billing_due_3"];
const phoneVariants = (phone: string) => { const digits = phone.replace(/\D/g, ""); return [...new Set([digits, canonicalPhone(digits)])]; };

export class DbBillingApologyRepository implements BillingApologyRepository {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly db: any;
  constructor(db: unknown) { this.db = db; }
  async attendants() {
    const rows = await this.db.select().from(storeAttendants);
    return rows.map((row: { cityName: string; attendantName: string; phone: string }) => ({ cityName: row.cityName, attendantName: row.attendantName, phone: row.phone }));
  }
  async replaceAttendants(rows: StoreAttendant[], updatedBy: string) {
    const now = new Date().toISOString();
    await this.db.transaction(async (tx: { delete: (t: unknown) => Promise<unknown>; insert: (t: unknown) => { values: (v: unknown) => Promise<unknown> } }) => {
      await tx.delete(storeAttendants);
      if (rows.length) await tx.insert(storeAttendants).values(rows.map((row) => ({ ...row, updatedBy, createdAt: now, updatedAt: now })));
    });
  }
  async seedFromLedger(fromIso: string, toIso: string, untilIso: string) {
    const sent: Array<{ phone: string; customerId: string; refId: string }> = await this.db.select({ phone: outboundMessages.phone, customerId: outboundMessages.customerId, refId: outboundMessages.refId })
      .from(outboundMessages)
      .where(and(inArray(outboundMessages.kind, BILLING_KINDS), inArray(outboundMessages.status, ["sent", "delivered", "read"]), gte(outboundMessages.createdAt, fromIso), lt(outboundMessages.createdAt, toIso)));
    const byPhone = new Map<string, { customerId: string; invoices: Set<string> }>();
    for (const row of sent) {
      const phone = canonicalPhone(row.phone);
      const entry = byPhone.get(phone) ?? { customerId: row.customerId, invoices: new Set<string>() };
      entry.invoices.add(row.refId);
      byPhone.set(phone, entry);
    }
    if (!byPhone.size) return 0;
    const now = new Date().toISOString();
    const inserted: unknown[] = await this.db.insert(aiRedirects).values([...byPhone].map(([phone, entry]) => ({
      phone, customerId: entry.customerId, invoiceIds: [...entry.invoices].join(","), reason: "cobranca-indevida-2026-12-01", until: untilIso, createdAt: now, updatedAt: now,
    }))).onConflictDoNothing().returning({ phone: aiRedirects.phone });
    return inserted.length;
  }
  async active(phone: string, nowIso: string) {
    const rows = await this.db.select().from(aiRedirects).where(and(inArray(aiRedirects.phone, phoneVariants(phone)), gte(aiRedirects.until, nowIso))).limit(1);
    return rows[0] ? toRow(rows[0]) : undefined;
  }
  async pending() {
    const rows = await this.db.select().from(aiRedirects).where(isNull(aiRedirects.notifiedAt));
    return rows.map(toRow);
  }
  async markNotified(phone: string, nowIso: string, untilIso: string, cityName: string | null, first: string | null) {
    await this.db.update(aiRedirects).set({ notifiedAt: nowIso, until: untilIso, cityName, firstName: first, updatedAt: nowIso }).where(eq(aiRedirects.phone, phone));
  }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toRow = (row: any): RedirectRow => ({ phone: row.phone, customerId: row.customerId, invoiceIds: String(row.invoiceIds ?? "").split(",").filter(Boolean), until: row.until, notifiedAt: row.notifiedAt ?? null });

export class MemoryBillingApologyRepository implements BillingApologyRepository {
  readonly list: StoreAttendant[] = [];
  readonly rows: RedirectRow[] = [];
  async attendants() { return this.list; }
  async replaceAttendants(rows: StoreAttendant[]) { this.list.splice(0, this.list.length, ...rows); }
  async seedFromLedger() { return 0; }
  async active(phone: string, nowIso: string) { return this.rows.find((row) => phoneVariants(phone).includes(row.phone) && row.until >= nowIso); }
  async pending() { return this.rows.filter((row) => !row.notifiedAt); }
  async markNotified(phone: string, nowIso: string, untilIso: string) {
    const row = this.rows.find((r) => r.phone === phone);
    if (row) Object.assign(row, { notifiedAt: nowIso, until: untilIso });
  }
}

export interface ApologyDeps {
  repository: BillingApologyRepository;
  provider: {
    listCustomerContacts(ids: string[], correlationId: string): Promise<Array<{ id: string; name: string; city: string }>>;
    listOpenInvoicesOf(customerId: string, correlationId: string): Promise<Array<{ id: string }>>;
  } | undefined;
  sendText(to: string, text: string): Promise<{ ok: true; messageId: string } | { ok: false; reason: string }>;
  sendCard(to: string, attendant: StoreAttendant): Promise<{ ok: true; messageId: string } | { ok: false; reason: string }>;
  /** Grava na conversa o que saiu (texto e cartão), para a tela mostrar. */
  record(to: string, messages: Array<{ content: string; messageId: string }>): Promise<void>;
  correlationId: string;
  now?: () => number;
}

/**
 * Manda o aviso a um número da lista. `sent` = o texto saiu (o cartão é melhor esforço). Sem atendente cadastrada
 * para a cidade, o texto diz "fale com a loja da sua cidade" e não há cartão.
 */
export async function notifyRedirect(deps: ApologyDeps, row: RedirectRow, to: string): Promise<{ sent: boolean; card: boolean; reason?: string }> {
  const now = (deps.now ?? Date.now)();
  let city: string | null = null; let first: string | null = null; let paid = false;
  try {
    const contact = (await deps.provider?.listCustomerContacts([row.customerId], deps.correlationId))?.[0];
    city = contact?.city || null; first = contact?.name ? firstName(contact.name) || null : null;
  } catch { /* sem cidade: o texto manda à loja da cidade */ }
  try {
    if (deps.provider && row.invoiceIds.length) {
      const open = await deps.provider.listOpenInvoicesOf(row.customerId, deps.correlationId);
      paid = row.invoiceIds.every((id) => !open.some((invoice) => invoice.id === id));
    }
  } catch { paid = false; /* IXC fora: não afirma que validou */ }
  const attendant = city ? (await deps.repository.attendants()).find((item) => cityKey(item.cityName) === cityKey(city as string)) : undefined;
  const text = apologyText({ firstName: first, cityName: city, attendant, paid });
  const textSent = await deps.sendText(to, text);
  if (!textSent.ok) return { sent: false, card: false, reason: textSent.reason };
  const recorded = [{ content: text, messageId: textSent.messageId }];
  let card = false;
  if (attendant) {
    const cardSent = await deps.sendCard(to, attendant);
    if (cardSent.ok) { card = true; recorded.push({ content: `[Cartão de contato: ${attendant.attendantName} — BB NET ${attendant.cityName}]`, messageId: cardSent.messageId }); }
  }
  await deps.record(to, recorded).catch(() => undefined);
  const until = new Date(now + REDIRECT_DAYS * 86_400_000).toISOString();
  await deps.repository.markNotified(row.phone, new Date(now).toISOString(), until, city, first);
  return { sent: true, card };
}
