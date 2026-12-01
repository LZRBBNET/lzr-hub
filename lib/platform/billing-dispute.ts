import { servicePreferences } from "../agent/service-preferences.ts";

const normalizedOwnText = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/"[^"\n]*"|“[^”\n]*”|'[^'\n]*'/g, " ");

/** A contestação ganha do autoatendimento, mesmo se o CPF vier na mesma fala. */
export function isBillingDispute(text: string): boolean {
  if (servicePreferences(text).dispute) return true;
  const own = normalizedOwnText(text);
  const billing = /\b(?:cobr(?:anca|ancas|ando|aram|ado|ada|ar|am)|fatur(?:a|as)|boleto(?:s)?|mensalidade(?:s)?)\b/;
  const former = /\b(?:ja cancelei|pedi (?:o )?cancelamento|nao sou mais cliente|nao uso (?:mais|mas)|nao utilizo mais|meu contrato (?:ja )?(?:foi )?cancelado)\b/;
  const reason = /\b(?:por que|porque|pq|qual o motivo)\b[^!?]{0,65}\bcobr(?:ando|aram|ado|ada|am|anca)\b/;
  return (billing.test(own) && former.test(own)) || reason.test(own)
    || /\bcobranca\s+(?:indevida|duplicada|errada)\b|\bme cobraram\s+(?:duas vezes|em duplicidade)\b/.test(own);
}

export const BILLING_DISPUTE_SOURCE = "billing_dispute";
export const BILLING_DISPUTE_REPLY = "Entendi. Deixei sua cobrança para o Financeiro conferir o que foi lançado e te explicar por aqui.";
export const BILLING_DISPUTE_UNAVAILABLE = "Entendi sua dúvida sobre a cobrança. Ela precisa ser conferida pela equipe antes de você receber qualquer orientação de pagamento.";
