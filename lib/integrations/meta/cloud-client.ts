/**
 * Envio pela **WhatsApp Cloud API** (Meta): o caminho de saída, par do webhook
 * em `webhook-parser.ts`.
 *
 * Nunca lança e nunca registra o token: quem chama recebe sempre um resultado
 * tipado, e o texto do erro é montado aqui, sem eco do cabeçalho de autorização.
 */

export const DEFAULT_GRAPH_VERSION = "v26.0";
export const SEND_TIMEOUT_MS = 8000;
/** Limite do corpo de texto no WhatsApp. */
export const MAX_TEXT_LENGTH = 4096;

export interface MetaSendConfig {
  accessToken: string;
  phoneNumberId: string;
  graphVersion: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

/** Sem token ou sem id do número não há envio — e quem chama trata isso como "não configurado". */
export function metaSendConfigFromEnv(env: Record<string, string | undefined> = process.env): MetaSendConfig | undefined {
  const accessToken = env.META_ACCESS_TOKEN?.trim();
  const phoneNumberId = env.META_PHONE_NUMBER_ID?.trim();
  if (!accessToken || !phoneNumberId) return undefined;
  return { accessToken, phoneNumberId, graphVersion: env.META_GRAPH_VERSION?.trim() || DEFAULT_GRAPH_VERSION };
}

export type SendFailureKind =
  | "window_closed"
  | "not_allowed"
  | "invalid_token"
  | "invalid_recipient"
  | "rate_limited"
  | "timeout"
  | "unreachable"
  | "rejected";

export type SendResult =
  /** `waId`: o número como o WhatsApp o reconhece (pode vir sem o nono dígito) — é por ele que a resposta chega. */
  | { ok: true; messageId: string; waId?: string }
  | { ok: false; kind: SendFailureKind; reason: string; metaCode?: number };

interface GraphError { error?: { message?: string; code?: number; error_subcode?: number; type?: string } }

/**
 * Traduz o código de erro da Meta para algo que o atendente entende. Os códigos
 * vêm da documentação de erros da Cloud API; o que não está aqui cai em
 * `rejected` com a mensagem da própria Meta, em vez de ganhar um palpite.
 */
/**
 * Mesmo dicionário para a recusa no envio e para o recibo `failed` que chega
 * depois pelo webhook: o atendente lê a mesma frase pelos dois caminhos.
 */
export function describeMetaError(code: number | undefined, detail?: string, httpStatus?: number): { kind: Exclude<SendFailureKind, "timeout" | "unreachable">; reason: string } {
  const known = describeKnownMetaError(code, detail, httpStatus);
  // O texto da própria Meta vai junto: o mesmo código cobre causas diferentes (131042 = sem cartão, cartão recusado,
  // limite de crédito, moeda…), e só o detalhe dela diz qual.
  const original = String(detail ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  return original && !known.reason.includes(original) ? { ...known, reason: `${known.reason} Meta: ${original}` } : known;
}

function describeKnownMetaError(code: number | undefined, detail?: string, httpStatus?: number): { kind: Exclude<SendFailureKind, "timeout" | "unreachable">; reason: string } {
  if (code === 131047) return { kind: "window_closed", reason: "Passaram mais de 24 horas desde a última mensagem do cliente. A Meta só aceita texto livre dentro dessa janela." };
  if (code === 131030) return { kind: "not_allowed", reason: "A conta da Meta ainda só envia para números cadastrados como destinatários de teste." };
  if (code === 131026) return { kind: "invalid_recipient", reason: "A mensagem não pôde ser entregue: o número pode não ter WhatsApp ou estar indisponível." };
  // Modelos (boas-vindas, pesquisa, cobrança, avisos) são cobrados desde a primeira mensagem: sem forma de pagamento
  // na conta da Meta, ela aceita o envio e recusa a entrega com este código (memória de 18/11/2026).
  if (code === 131042) return { kind: "rejected", reason: "A Meta não entregou por falta de forma de pagamento na conta do WhatsApp (código 131042). Cadastre um cartão no Billing Hub da Meta." };
  if (code === 131049) return { kind: "rejected", reason: "A Meta segurou a mensagem para não saturar o cliente com mensagens de empresas (código 131049). Tente mais tarde; frequente em modelo de marketing." };
  if (code === 131050) return { kind: "rejected", reason: "O cliente pediu à Meta para não receber mensagens de marketing (código 131050)." };
  if (code === 132001) return { kind: "rejected", reason: "O modelo não existe ou não está aprovado nesse idioma na conta da Meta (código 132001)." };
  if (code === 132000) return { kind: "rejected", reason: "O número de variáveis não bate com o modelo aprovado na Meta (código 132000)." };
  if (code === 190 || code === 102 || httpStatus === 401) return { kind: "invalid_token", reason: "A autorização de envio da Meta é inválida ou expirou. Avise quem administra a integração." };
  if (code === 130429 || code === 131056 || httpStatus === 429) return { kind: "rate_limited", reason: "A Meta limitou a taxa de envio. Tente de novo em instantes." };
  const text = String(detail ?? "").slice(0, 200);
  return { kind: "rejected", reason: `A Meta recusou a mensagem${code ? ` (código ${code})` : ""}${text ? `: ${text}` : "."}` };
}

function failureFrom(status: number, body: GraphError): SendResult & { ok: false } {
  const code = body.error?.code;
  const { kind, reason } = describeMetaError(code, body.error?.message, status);
  return { ok: false, kind, metaCode: code, reason };
}

async function post(config: MetaSendConfig, payload: unknown): Promise<{ status: number; body: unknown } | { failure: SendResult & { ok: false } }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? SEND_TIMEOUT_MS);
  try {
    const response = await (config.fetcher ?? fetch)(
      `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(config.phoneNumberId)}/messages`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${config.accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      },
    );
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return aborted
      ? { failure: { ok: false, kind: "timeout", reason: "A Meta demorou demais para responder. Não sei se a mensagem saiu: confira antes de reenviar." } }
      : { failure: { ok: false, kind: "unreachable", reason: "Não consegui falar com a Meta agora." } };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendTextMessage(config: MetaSendConfig, input: { to: string; text: string }): Promise<SendResult> {
  const result = await post(config, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: input.to,
    type: "text",
    text: { preview_url: false, body: input.text },
  });
  if ("failure" in result) return result.failure;
  const body = result.body as GraphError & { messages?: Array<{ id?: string }> };
  if (result.status >= 200 && result.status < 300) {
    const messageId = body.messages?.[0]?.id;
    // 2xx sem id: a Meta aceitou mas não disse qual mensagem — não dá para afirmar o envio.
    return messageId ? { ok: true, messageId } : { ok: false, kind: "rejected", reason: "A Meta respondeu sem identificar a mensagem enviada." };
  }
  return failureFrom(result.status, body);
}

/**
 * Cartão de contato (o "contato" do WhatsApp): o cliente toca e já salva ou chama. Só dentro da janela de 24 horas,
 * como o texto livre. `phone` só com dígitos, com o 55.
 */
export async function sendContactCard(config: MetaSendConfig, input: { to: string; name: string; phone: string; company: string }): Promise<SendResult> {
  const digits = input.phone.replace(/\D/g, "");
  const result = await post(config, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: input.to,
    type: "contacts",
    contacts: [{
      name: { formatted_name: input.name, first_name: input.name.split(" ")[0] ?? input.name },
      org: { company: input.company },
      phones: [{ phone: `+${digits}`, type: "WORK", wa_id: digits }],
    }],
  });
  if ("failure" in result) return result.failure;
  const body = result.body as GraphError & { messages?: Array<{ id?: string }> };
  if (result.status >= 200 && result.status < 300) {
    const messageId = body.messages?.[0]?.id;
    return messageId ? { ok: true, messageId } : { ok: false, kind: "rejected", reason: "A Meta respondeu sem identificar a mensagem enviada." };
  }
  return failureFrom(result.status, body);
}

/**
 * Modelo aprovado (template): o único jeito de a BBNET falar primeiro, fora da janela de 24
 * horas. Os parâmetros são o texto de cada variável do corpo, na ordem. Botão de resposta rápida
 * não precisa de parâmetro: o toque chega ao webhook como a fala do cliente.
 */
export async function sendTemplateMessage(
  config: MetaSendConfig,
  input: { to: string; name: string; language: string; bodyParams: string[] },
): Promise<SendResult> {
  const result = await post(config, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: input.to,
    type: "template",
    template: {
      name: input.name,
      language: { code: input.language },
      components: input.bodyParams.length ? [{ type: "body", parameters: input.bodyParams.map((text) => ({ type: "text", text: text.slice(0, 1024) })) }] : [],
    },
  });
  if ("failure" in result) return result.failure;
  const body = result.body as GraphError & { messages?: Array<{ id?: string }>; contacts?: Array<{ wa_id?: string }> };
  if (result.status >= 200 && result.status < 300) {
    const messageId = body.messages?.[0]?.id;
    const waId = body.contacts?.[0]?.wa_id;
    return messageId ? { ok: true, messageId, ...(waId ? { waId } : {}) } : { ok: false, kind: "rejected", reason: "A Meta respondeu sem identificar a mensagem enviada." };
  }
  return failureFrom(result.status, body);
}

/**
 * Lista clicável (mensagem interativa `list`). Limites da Meta: corpo até 1024
 * caracteres, botão até 20, título de opção até 24, descrição até 72, no máximo
 * 10 opções — acima disso a Meta recusa a mensagem inteira, então cortamos aqui.
 */
export async function sendInteractiveList(
  config: MetaSendConfig,
  input: { to: string; body: string; button: string; rows: Array<{ id: string; title: string; description?: string }> },
): Promise<SendResult> {
  const result = await post(config, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: input.to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: input.body.slice(0, 1024) },
      action: {
        button: input.button.slice(0, 20),
        sections: [{ title: "Assuntos", rows: input.rows.slice(0, 10).map((row) => ({ id: row.id, title: row.title.slice(0, 24), ...(row.description ? { description: row.description.slice(0, 72) } : {}) })) }],
      },
    },
  });
  if ("failure" in result) return result.failure;
  const body = result.body as GraphError & { messages?: Array<{ id?: string }> };
  if (result.status >= 200 && result.status < 300) {
    const messageId = body.messages?.[0]?.id;
    return messageId ? { ok: true, messageId } : { ok: false, kind: "rejected", reason: "A Meta respondeu sem identificar a mensagem enviada." };
  }
  return failureFrom(result.status, body);
}

/** Marca a mensagem do cliente como lida. Melhor esforço: quem chama ignora a falha. */
export async function markAsRead(config: MetaSendConfig, messageId: string): Promise<boolean> {
  const result = await post(config, { messaging_product: "whatsapp", status: "read", message_id: messageId });
  return !("failure" in result) && result.status >= 200 && result.status < 300;
}
