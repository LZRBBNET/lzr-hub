import { checkDocument } from "./document-check.ts";

/**
 * Segunda via com confirmação do titular — o autoatendimento financeiro que os
 * bots de provedor oferecem (SimplesDesk, Talqui, o Opa! Suite da IXC).
 *
 * Regra decidida pela BBNET: **o telefone não basta, a IA pede o CPF**. E o CPF
 * sozinho também não: ele precisa ser do mesmo cadastro que o telefone da
 * conversa identificou. CPF vaza com facilidade; telefone de terceiro também.
 * Os dois juntos são o que dá para conferir sem senha.
 *
 * O CPF nunca é gravado: o atendimento guarda só o resultado da conferência.
 *
 * Sem dependência de servidor: a tela usa os rótulos e o mesmo rascunho.
 */

export const INVOICE_INTENTS = new Set(["financial_invoice", "financial_pix"]);
/** Tentativas de CPF antes de passar para o atendente. */
export const MAX_CPF_ATTEMPTS = 2;

export type InvoiceStep = "awaiting_cpf" | "invalid_cpf" | "verified" | "mismatch" | "unavailable" | "awaiting_choice" | "awaiting_billing_choice";

export interface InvoicePreviewItem { id: string; dueAt: string | null; value: number | null; overdue: boolean; paymentCode: string | null }

export interface InvoiceSelfService {
  step: InvoiceStep;
  at: string;
  attempts: number;
  /** `service_order`: o CPF pedido para achar o cadastro da OS quando o telefone não bastou. */
  purpose?: "trust_unlock" | "service_order";
  verifiedHolderId?: string;
  unlockPromptMessageId?: string;
  paymentMethod?: "pix" | "boleto";
  /** OS de cliente com mais de um contrato: os endereços oferecidos, na ordem em que o cliente os viu. */
  options?: Array<{ contractId: string; label: string }>;
  /** Faturas em aberto do titular confirmado. Ausente antes da confirmação. */
  invoices?: InvoicePreviewItem[];
  /** PIX copia-e-cola da fatura que vence primeiro. Nulo = o IXC não devolveu (o rascunho segue sem ele). */
  pix?: { invoiceId: string; copyPaste: string; expiresAt: string | null } | null;
  /** O que a IA mandaria ao cliente com a fatura — rascunho para o atendente enquanto o envio não é ligado. */
  draft?: string;
}

export const ASK_CPF_TEXT = "Claro, já te ajudo com isso! 😊 Para mandar a segunda via com segurança, só preciso confirmar quem é o titular: me passa o CPF (ou CNPJ) do titular do contrato? Pode mandar com ou sem pontos e hífen.";
/** O cliente respondeu ao pedido do CPF sem mandar o CPF ("ok", "vou ver"): lembra, sem repetir o texto inteiro. */
export const CPF_REMINDER_TEXT = "Fico no aguardo 😊 É só me mandar o CPF (ou CNPJ) do titular do contrato, pode ser com ou sem pontos.";
export const INVALID_CPF_TEXT = "Esse documento não parece válido. Pode conferir e mandar de novo? Aceito com ou sem pontos e hífen.";
export const MISMATCH_TEXT = "Esse documento não bate com o cadastro deste número de WhatsApp. Sem problema: um atendente vai te ajudar por aqui, tá bom?";
/** O CPF está em mais de um cadastro e nada diz qual é o deste número: a equipe confere, sem acusar o cliente de errar. */
export const SEVERAL_RECORDS_INVOICE_TEXT = "Encontrei mais de um cadastro com esse documento, então vou pedir para um atendente conferir qual é o seu e te enviar a segunda via por aqui, tá bom? 😊";
export const UNAVAILABLE_TEXT = "Poxa, não consegui consultar seu cadastro agora, a falha é do nosso lado. Um atendente vai te enviar a segunda via por aqui, tá bom?";
export const VERIFIED_HANDOFF_TEXT = "Prontinho, titular confirmado, obrigado! Um atendente já vai te enviar a segunda via por aqui.";

// Reconhecimento e máscara usam a mesma regra para os formatos aceitos.
const documentPattern = () => /(?<!\d)(?:\d{3}[.\s]?\d{3}[.\s]?\d{3}[.\s-]?\d{2}|\d{2}[.\s]?\d{3}[.\s]?\d{3}[/\s]?\d{4}[-\s]?\d{2})(?!\d)/g;

/**
 * O documento na fala do cliente: o primeiro número com cara de CPF ou CNPJ,
 * com ou sem pontuação. `invalid` = tem o tamanho, mas os dígitos verificadores
 * não fecham (erro de digitação, na maioria das vezes).
 */
export function extractDocument(text: string): { digits?: string; invalid?: boolean } {
  // Sem dígito colado antes nem depois: um telefone de 13 dígitos não pode virar
  // um "CPF" de 11 por acaso — 1 em cada 100 sequências fecharia os verificadores.
  const candidates = text.match(documentPattern()) ?? [];
  let sawLength = false;
  for (const candidate of candidates) {
    const digits = candidate.replace(/\D/g, "");
    if (digits.length !== 11 && digits.length !== 14) continue;
    sawLength = true;
    if (checkDocument(digits).valid) return { digits };
  }
  return sawLength ? { invalid: true } : {};
}

/** O que fica no histórico no lugar do documento do cliente. */
export const DOCUMENT_PLACEHOLDER = "[documento omitido]";

/**
 * O texto do cliente sem CPF/CNPJ, para gravar. A conferência do titular usa o número na hora e ele não fica em lugar
 * nenhum: em 30/11 o CPF mandado na 2ª via ficou inteiro no histórico da conversa (o desbloqueio e a OS já omitiam).
 * Só some o que fecha os dígitos verificadores — telefone de 11 dígitos quase nunca fecha — e nunca um número com
 * cara de protocolo do LZR (AAAAMMDD + 6), que tem os mesmos 14 dígitos de um CNPJ.
 */
export function maskDocuments(text: string): string {
  return text.replace(documentPattern(), (candidate) => {
    const digits = candidate.replace(/\D/g, "");
    if (digits.length !== 11 && digits.length !== 14) return candidate;
    if (digits.length === 14 && /^20\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{6}$/.test(digits)) return candidate;
    return checkDocument(digits).valid ? DOCUMENT_PLACEHOLDER : candidate;
  });
}

const money = (value: number) => value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const day = (iso: string) => iso.replace(/^(\d{4})-(\d{2})-(\d{2}).*$/, "$3/$2/$1");

/**
 * O texto com as faturas. Só leva o que veio do IXC: vencimento, valor e, quando
 * o IXC devolve, a linha digitável. Nada de PIX enquanto o formato do `get_pix`
 * não for provado com uma fatura real.
 */
export function invoiceDraft(invoices: InvoicePreviewItem[], pix?: InvoiceSelfService["pix"]): string {
  if (invoices.length === 0) return "Prontinho, titular confirmado! Boa notícia: não encontrei nenhuma fatura em aberto no seu cadastro 🙌 Se você recebeu alguma cobrança, me manda uma foto que um atendente confere pra você.";
  const lines = invoices.slice(0, 5).map((invoice) => `• vence ${invoice.dueAt ? day(invoice.dueAt) : "sem data"} — ${invoice.value !== null ? money(invoice.value) : "valor não informado"}${invoice.overdue ? " (vencida)" : ""}`);
  const first = invoices[0];
  // PIX primeiro: fatura de gateway (o caso da BBNET) não tem linha digitável no IXC.
  // No backup de Itabaiana o cliente achava que o código era link ("não consigo pagar por esse link"): a explicação
  // vai antes do código, e o código fica por último para sair numa mensagem só dele (`splitPixCode`).
  const code = pix && pix.invoiceId === first.id
    ? `\n\nÉ bem simples: copie o código da próxima mensagem e cole no aplicativo do seu banco, na opção *Pix Copia e Cola* (não é link). Qualquer dúvida, é só me chamar!\nPIX copia e cola da que vence primeiro${first.value !== null ? ` (${money(first.value)})` : ""}:\n${pix.copyPaste}`
    : first.paymentCode ? `\n\nLinha digitável da que vence primeiro:\n${first.paymentCode}` : "";
  const intro = invoices.length === 1 ? "Prontinho, titular confirmado! Encontrei 1 fatura em aberto:" : `Prontinho, titular confirmado! Encontrei ${invoices.length} faturas em aberto:`;
  return `${intro}\n${lines.join("\n")}${code}`;
}

export function billingChoiceText(items: InvoicePreviewItem[]): string {
  return "Encontrei mais de uma fatura vencida. Qual você quer? Responda com o número da opção:\n" +
    items.map((item, i) => `${i + 1}. ${day(item.dueAt!)} · ${money(item.value!)}`).join("\n");
}

export function selectedInvoiceText(item: InvoicePreviewItem, method: "pix" | "boleto", pix?: InvoiceSelfService["pix"]): string {
  const label = `fatura vencida em ${day(item.dueAt!)} (${money(item.value!)})`;
  if (method === "boleto")
    return item.paymentCode ? `Pronto, aqui está a linha digitável da ${label}:\n${item.paymentCode}`
      : "Não encontrei a linha digitável dessa fatura no IXC. O financeiro pode conferir o boleto pra você.";
  return pix ? `Segue o Pix da ${label}. No app do seu banco, escolha *Pix Copia e Cola* (não é link).\n${pix.copyPaste}`
    : "Não consegui obter o Pix dessa fatura no IXC. O financeiro pode conferir pra você.";
}

/**
 * Código PIX no fim do texto sai numa mensagem só dele. Copiar uma mensagem do WhatsApp copia a mensagem inteira:
 * com o texto junto, o banco recusa o código. A atendente de Itabaiana manda o código sozinho ~3 mil vezes no backup.
 */
export function splitPixCode(text: string): { body: string; code: string } | undefined {
  const match = /\n(000201\S{20,})\s*$/.exec(text);
  if (!match) return undefined;
  const body = text.slice(0, match.index).trim();
  return body ? { body, code: match[1] } : undefined;
}

export const INVOICE_STEP_LABELS: Record<InvoiceStep, string> = {
  awaiting_cpf: "IA pediu o CPF do titular",
  invalid_cpf: "CPF inválido — IA pediu de novo",
  verified: "Titular confirmado pelo CPF",
  mismatch: "CPF não confere com o cadastro do número",
  unavailable: "IXC não respondeu à conferência",
  awaiting_choice: "IA perguntou em qual endereço é o problema",
  awaiting_billing_choice: "IA perguntou qual fatura vencida enviar",
};
