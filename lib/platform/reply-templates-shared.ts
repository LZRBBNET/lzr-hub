import { sanitizeHandoffText } from "../agent/handoff.ts";
import type { Intent } from "../agent/types.ts";

/**
 * Respostas aprovadas por intenção — o que o canal sugere (e, um dia, envia) no
 * lugar do texto de homologação do pipeline.
 *
 * Este arquivo não importa nada de servidor: a tela de edição também o usa, e
 * arrastar o banco para o navegador já quebrou um build antes.
 *
 * Por que **textos e não um prompt livre**: o modelo de linguagem do projeto só
 * escolhe uma intenção de uma lista fechada, e a resposta ao cliente tem
 * garantias que um prompt aberto jogaria fora (nunca afirmar ação não
 * executada, transbordar quando não sabe). Editar o texto aprovado dá à BBNET o
 * controle do tom sem abrir essa porta.
 *
 * Sem recibo de ação operacional, o texto descreve uma necessidade de revisão,
 * não promete envio, retorno, baixa, acordo ou desbloqueio. Financeiro usa
 * padrões protegidos até existir um caminho de resposta com evidência real.
 */

export const REPLY_INTENTS: Array<{ intent: Intent; label: string }> = [
  { intent: "technical_no_connection", label: "Sem conexão" },
  { intent: "technical_slow", label: "Lentidão" },
  { intent: "technical_wifi", label: "Wi-Fi" },
  { intent: "technical_restart", label: "Reinício de equipamento" },
  { intent: "technical_ticket", label: "Abertura de chamado" },
  { intent: "technical_visit", label: "Visita técnica" },
  { intent: "financial_invoice", label: "Fatura / segunda via" },
  { intent: "financial_pix", label: "PIX" },
  { intent: "financial_payment", label: "Pagamento" },
  { intent: "financial_unlock", label: "Desbloqueio" },
  { intent: "financial_discount_request", label: "Pedido de desconto" },
  { intent: "complaint", label: "Reclamação" },
  { intent: "cancellation_risk", label: "Risco de cancelamento" },
  { intent: "human_handoff", label: "Pedido de atendente" },
  { intent: "unauthorized_request", label: "Pedido não autorizado" },
  { intent: "out_of_scope", label: "Fora de escopo" },
  { intent: "sales_inquiry", label: "Planos e contratação" },
  { intent: "general_information", label: "Informação geral" },
];

export const DEFAULT_REPLY_TEMPLATES: Record<Intent, string> = {
  technical_no_connection: "Poxa, vamos resolver isso juntos! Me conta: alguma luzinha da caixinha da internet está vermelha ou apagada?",
  technical_slow: "Internet lenta é chato demais, vamos ver isso! A lentidão acontece em todos os aparelhos ou só em um?",
  technical_wifi: "Vamos dar um jeito nesse Wi-Fi! Em qual cômodo o sinal fica ruim?",
  technical_restart: "Vamos lá: tire o roteador da tomada, espere 30 segundinhos e ligue de novo. Só não aperte o botão de reset, tá? Depois me conta se a conexão voltou.",
  technical_ticket: "Certo! A equipe técnica vai conferir o seu pedido e te retorna por aqui com os próximos passos.",
  technical_visit: "Certo! A equipe vai conferir a agenda dos técnicos e combinar a visita com você por aqui, tá bom?",
  financial_invoice: "Claro, te ajudo com a fatura! Um atendente vai conferir e te enviar a segunda via por aqui.",
  financial_pix: "Claro! Para o PIX sair certinho para a sua fatura, um atendente vai conferir e te enviar o código por aqui.",
  financial_payment: "Obrigado por avisar! 💚 O pagamento pode levar um tempinho para aparecer no sistema. Se tiver o comprovante, pode mandar por aqui que a equipe confere e te retorna.",
  financial_unlock: "Entendo, ficar sem internet é complicado. A equipe vai conferir o seu contrato e ver a liberação com você por aqui.",
  financial_discount_request: "Entendi! Seu pedido fica com a equipe do financeiro, que avalia e te retorna por aqui com as opções.",
  complaint: "Sinto muito por isso, de verdade. Um atendente vai cuidar do seu caso com tudo o que você contou aqui, sem precisar repetir.",
  cancellation_risk: "Entendi, e sinto muito que não esteja sendo bom. Um atendente vai conversar com você por aqui para entender o que aconteceu.",
  human_handoff: "Claro! Um atendente continua com você por aqui, com o que você já contou.",
  unauthorized_request: "Por segurança, não passo dados pessoais pelo WhatsApp, tá bom? Mas posso te ajudar com a sua internet, Wi-Fi, segunda via ou dúvidas sobre o seu plano.",
  out_of_scope: "Esse assunto eu não consigo ajudar por aqui 😅 Mas se for algo da sua internet, Wi-Fi, fatura ou plano da BBNET, é só me falar!",
  sales_inquiry: "Que bom que você quer conhecer a BBNET! 💚 Me diga o seu bairro e a cidade, que um consultor te chama por aqui com os planos disponíveis no seu endereço.",
  general_information: "Oi! Aqui é o suporte da BBNET 😊 Me conta, como posso te ajudar?",
};

/** Cliente avisando quando vai pagar. Não promete prazo nem que a internet não será bloqueada: só acolhe e registra. */
export const PAYMENT_PROMISE_REPLY = "Entendi, obrigado por avisar! 💚 Sua mensagem fica registrada aqui para a equipe do financeiro ver. Quando pagar, se a internet estiver bloqueada, pelo PIX ela volta na hora. E se precisar de ajuda até lá, é só chamar por aqui.";
/** Cobrança que o cliente não reconhece: acolhe e passa para quem confere, sem pedir CPF nem mandar PIX. */
export const BILLING_DISPUTE_REPLY = "Entendo, e desculpa pelo transtorno. Vou passar para a equipe do financeiro conferir essa cobrança com você por aqui, tá bom?";
/** Pergunta sobre a mensagem que a BBNET acabou de mandar ("o que é isso?"). */
export const DISPATCH_QUESTION_REPLY = "Oi! Essa mensagem foi um aviso automático da BB NET, sua provedora de internet 😊 Se tiver qualquer dúvida sobre ela, é só me contar por aqui.";

export const FINANCIAL_REPLY_LOCK_REASON = "Escolha uma das respostas financeiras revisadas. O texto livre já salvo fica guardado e não é aplicado. Salvar uma nova opção substitui esse texto pelo fluxo existente.";
export function isProtectedFinancialReply(intent: string): boolean {
  return ["financial_invoice", "financial_pix", "financial_payment", "financial_unlock", "financial_discount_request"].includes(intent);
}

/** Closed reviewed variants: customization without pretending arbitrary prose
 * is semantically verified by a keyword filter. No values or payment links. */
const FINANCIAL_SHORT_REPLIES: Partial<Record<Intent, string>> = {
  financial_invoice: "Claro! Um atendente confere e te envia a segunda via por aqui.",
  financial_pix: "Claro! Um atendente confere a fatura e te envia o PIX por aqui.",
  financial_payment: "Obrigado por avisar! Se tiver o comprovante, manda por aqui que a equipe confere.",
  financial_unlock: "Entendo! A equipe confere o seu contrato e vê a liberação com você por aqui.",
  financial_discount_request: "Entendi! A equipe do financeiro avalia o seu pedido e te retorna por aqui.",
};
export function financialReplyOptions(intent: Intent): string[] {
  const short = FINANCIAL_SHORT_REPLIES[intent];
  return short ? [DEFAULT_REPLY_TEMPLATES[intent], short] : [];
}
export function isReviewedFinancialReply(intent: Intent, content: string): boolean {
  return financialReplyOptions(intent).includes(content.trim());
}

export type ReplyOverrides = Partial<Record<Intent, string>>;

export const MAX_REPLY_LENGTH = 1000;

/**
 * O pipeline escreve texto de homologação ("preparei a segunda via *fictícia*").
 * Entregar essa palavra a um cliente real é o erro que este arquivo existe para
 * evitar — vale para o texto editado, para o envio pela tela e para o rascunho.
 */
const HOMOLOGATION_MARKERS = /fict[ií]ci|homologa[cç][aã]o|simulad[oa]|ambiente de teste/i;

export function containsHomologationText(text: string): boolean {
  return HOMOLOGATION_MARKERS.test(text);
}

/** `null` quando o texto serve; senão, o motivo em português para mostrar a quem editou. */
export function validateReplyText(text: string): string | null {
  const value = text.trim();
  if (!value) return "Escreva o texto da resposta.";
  if (value.length > MAX_REPLY_LENGTH) return `A resposta passa de ${MAX_REPLY_LENGTH} caracteres.`;
  if (containsHomologationText(value)) return "O texto menciona homologação, simulação ou dado fictício — isso não pode chegar a um cliente.";
  // Uma resposta aprovada vai para todo cliente daquela intenção. Dado pessoal ali
  // seria entregue a quem não é o titular.
  if (sanitizeHandoffText(value) !== value) return "O texto não pode conter e-mail, CPF ou telefone — ele vale para todos os clientes.";
  return null;
}

/** A resposta aprovada para a intenção: a editada, se existir e servir; senão o padrão. */
export function resolveReply(intent: Intent, overrides?: ReplyOverrides): string {
  const edited = overrides?.[intent]?.trim();
  if (isProtectedFinancialReply(intent)) return edited && isReviewedFinancialReply(intent, edited) ? edited : DEFAULT_REPLY_TEMPLATES[intent];
  return edited && validateReplyText(edited) === null ? edited : DEFAULT_REPLY_TEMPLATES[intent];
}
