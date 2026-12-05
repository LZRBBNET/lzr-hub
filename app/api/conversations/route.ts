import { conversationPage, InvalidConversationCursor } from "@/lib/platform/conversation-pages";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { DbConversationsRepository, replyWindowFrom } from "@/lib/platform/conversations-service";
import { metaSendConfigFromEnv } from "@/lib/integrations/meta/cloud-client";
import { REPLY_WINDOW_MS, attendantReplyEnabled } from "@/lib/platform/attendant-reply-service";
import { CHANNEL_NAME } from "@/lib/platform/n8n-channel-service";
import { can } from "@/lib/platform/rbac";
import { authEnforced, authorize } from "@/lib/platform/session-guard";
import { DbTicketRepository, ticketSummary } from "@/lib/platform/triage-service";

const LIST_LIMIT = 40;
const MESSAGE_LIMIT = 200;

/**
 * Conversas reais gravadas pelos canais. Sem banco disponível a resposta diz
 * `available: false` — a tela mostra indisponível em vez de conversa inventada.
 */
export async function GET(request: Request) {
  const guard = await authorize(request, "customer.read");
  if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });

  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const channel = url.searchParams.get("channel") ?? CHANNEL_NAME;
  const channelEnabled = process.env.FEATURE_N8N_CHANNEL === "true";
  // A tela precisa saber se a IA está respondendo sozinha para não deixar o
  // atendente supor que a sugestão que ele lê já foi entregue.
  // `canReply` é o que habilita o campo de resposta: flag ligada, token e número
  // configurados e login exigido — sem autor identificado o envio é recusado, e
  // um campo ativo que sempre falha seria pior que um campo desabilitado.
  const channelState = {
    enabled: channelEnabled,
    // O modo autônomo também é "a IA responde sozinha": a tela não pode dizer "modo observação".
    autoReply: channelEnabled && (process.env.FEATURE_N8N_AUTOREPLY === "true" || process.env.FEATURE_AI_AGENT === "true"),
    canReply: Boolean(guard.user && can(guard.user.role, "support.write")) && attendantReplyEnabled() && authEnforced() && Boolean(metaSendConfigFromEnv()),
  };

  try {
    const db = await getDb();
    const repository = new DbConversationsRepository(db);
    const tickets = new DbTicketRepository(db);
    if (id) {
      const [messages, audit, ticket] = await Promise.all([
        repository.getMessages(channel, id, MESSAGE_LIMIT),
        // A ficha de auditoria vem junto: quem abre a conversa para entender o
        // que aconteceu não deveria precisar de uma segunda tela.
        repository.getAudit(channel, id).catch(() => undefined),
        // O atendimento (protocolo, setor, assunto). Sem tabela, a conversa abre do mesmo jeito.
        tickets.latest(channel, id).catch(() => undefined),
      ]);
      // A janela de 24 horas vem daqui, com a mesma régua do envio: a tela avisa
      // antes, em vez de deixar o atendente escrever para receber uma recusa.
      return NextResponse.json({ available: true, channel, id, messages, audit: audit ?? null, ticket: ticket ? ticketSummary(ticket) : null, channelState, replyWindow: replyWindowFrom(messages, REPLY_WINDOW_MS) });
    }
    // Quem está olhando: a tela separa "Minhas" das outras e sabe quando a conversa é de um colega.
    const viewer = guard.user ? { id: guard.user.id, name: guard.user.name } : null;
    if (url.searchParams.get("view") === "fila") {
      const page = await conversationPage(db, {
        view: "fila", actorId: guard.user?.id, sector: url.searchParams.get("sector") ?? "todos",
        search: url.searchParams.get("q"), cursor: url.searchParams.get("cursor"),
        totalsOnly: url.searchParams.get("totals") === "1", limit: LIST_LIMIT,
      });
      return NextResponse.json({ available: true, ...page, channelState, viewer });
    }
    const items = await repository.listConversations(LIST_LIMIT, url.searchParams.get("q"));
    // Setor e protocolo do atendimento aberto de cada conversa, numa consulta só.
    const open = await tickets.openMany(items.map((item) => item.externalConversationId)).catch(() => new Map());
    const withTickets = items.map((item) => {
      const ticket = open.get(`${item.channel}:${item.externalConversationId}`);
      return ticket ? { ...item, ticket: { protocol: ticket.protocol, queue: ticket.queue, stage: ticket.stage } } : item;
    });
    return NextResponse.json({ available: true, items: withTickets, channelState, viewer });
  } catch (error) {
    if (error instanceof InvalidConversationCursor) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ available: false, detail: "Histórico de conversas indisponível", items: [], messages: [], channelState });
  }
}
