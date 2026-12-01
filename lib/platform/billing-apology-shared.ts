/**
 * O aviso a quem recebeu a cobrança indevida de 01/12/2026: foi um teste, desculpa, fale com a atendente da sua
 * cidade (cartão de contato logo depois). Texto aprovado pelo Vinícius em 01/12. Sem dependência de servidor: a tela
 * também usa.
 */

export interface StoreAttendant { cityName: string; attendantName: string; phone: string }

/** Quem recebeu a cobrança de 01/12 fica sem resposta da IA por este tempo depois do aviso. */
export const REDIRECT_DAYS = 7;

const normalize = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
export const cityKey = (city: string) => normalize(city);

export function apologyText(input: { firstName?: string | null; cityName?: string | null; attendant?: StoreAttendant; paid: boolean }): string {
  const hello = input.firstName ? `Oi, ${input.firstName}! Aqui é da BB NET 😊` : "Oi! Aqui é da BB NET 😊";
  // Só para quem pagou de fato: a fatura do aviso já não está em aberto no IXC. Quem ainda deve não ouve "validado".
  const paid = input.paid ? " Se você já fez o pagamento, pode ficar tranquilo(a): ele já foi validado." : "";
  // A lista da BBNET (26/11) tem o WhatsApp de cada loja, sem nome de atendente: o cartão é da loja da cidade.
  // Cidade sem loja (Areia Branca, Itabaiana…): a equipe continua por este número, e a conversa fica na fila dela.
  const contact = input.attendant
    ? ` Para qualquer assunto, fale direto com a nossa loja de ${input.attendant.cityName} pelo WhatsApp: o contato vai logo abaixo 💚`
    : " Para qualquer assunto, nossa equipe continua te atendendo por aqui 💚";
  return `${hello} A mensagem que você recebeu sobre a fatura foi enviada durante um teste da nossa empresa com a assistente virtual, e pedimos desculpas pelo incômodo.${paid}${contact}`;
}

/** Confere a lista vinda da tela: cidade, nome e WhatsApp com DDD (com ou sem 55). Devolve com o telefone só em dígitos, com 55. */
export function validateAttendants(value: unknown): { ok: true; attendants: StoreAttendant[] } | { ok: false; reason: string } {
  if (!Array.isArray(value)) return { ok: false, reason: "Envie a lista de atendentes." };
  const seen = new Set<string>();
  const attendants: StoreAttendant[] = [];
  for (const item of value) {
    const row = item as Partial<StoreAttendant>;
    const cityName = String(row.cityName ?? "").trim();
    const attendantName = String(row.attendantName ?? "").trim();
    let phone = String(row.phone ?? "").replace(/\D/g, "");
    if (phone.length === 10 || phone.length === 11) phone = `55${phone}`;
    if (!cityName || !attendantName) return { ok: false, reason: "Cada linha precisa de cidade e nome da atendente." };
    if (!/^55\d{10,11}$/.test(phone)) return { ok: false, reason: `WhatsApp inválido para ${cityName}: use DDD e número.` };
    if (seen.has(cityKey(cityName))) return { ok: false, reason: `${cityName} aparece duas vezes.` };
    seen.add(cityKey(cityName));
    attendants.push({ cityName, attendantName, phone });
  }
  return { ok: true, attendants };
}
