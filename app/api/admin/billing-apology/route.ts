import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getDb } from "@/db";
import { logUnauthenticatedAction } from "@/lib/platform/audit-log";
import { authorize } from "@/lib/platform/session-guard";
import { getIxcRuntime } from "@/lib/integrations/ixc/runtime";
import { metaSendConfigFromEnv, sendContactCard, sendTextMessage } from "@/lib/integrations/meta/cloud-client";
import { CHANNEL_NAME, D1ChannelRepository } from "@/lib/platform/n8n-channel-service";
import { DbBillingApologyRepository, notifyRedirect } from "@/lib/platform/billing-apology-service";
import { REDIRECT_DAYS, validateAttendants } from "@/lib/platform/billing-apology-shared";

/**
 * Desculpas a quem recebeu a cobrança indevida de 01/12/2026 (texto aprovado pelo Vinícius em 01/12).
 * GET: atendentes por cidade e quantos números estão na lista. PUT `{attendants}`: troca a lista de atendentes.
 * POST `{action: "seed"}`: monta a lista pelo registro de disparos. POST `{action: "send", dryRun?}`: manda agora
 * a quem ainda está na janela de 24 horas (os outros recebem quando escreverem). Tudo exige `users.manage`.
 */
const COBRANCA_DE = "2026-12-01T03:00:00.000Z";
const COBRANCA_ATE = "2026-12-02T03:00:00.000Z";
const COBRANCA_PRIMEIRA = "2026-12-01T14:59:00.000Z";
const DAY = 86_400_000;

export async function GET(request: Request) {
  const guard = await authorize(request, "users.manage");
  if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
  try {
    const repository = new DbBillingApologyRepository(await getDb());
    const [attendants, pending] = await Promise.all([repository.attendants(), repository.pending()]);
    return NextResponse.json({ attendants, pending: pending.length });
  } catch {
    return NextResponse.json({ error: "Banco indisponível" }, { status: 503 });
  }
}

export async function PUT(request: Request) {
  const guard = await authorize(request, "users.manage");
  if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
  const body = await request.json().catch(() => null) as { attendants?: unknown } | null;
  const checked = validateAttendants(body?.attendants);
  if (!checked.ok) return NextResponse.json({ error: checked.reason }, { status: 400 });
  try {
    await new DbBillingApologyRepository(await getDb()).replaceAttendants(checked.attendants, guard.user?.email ?? "desconhecido");
  } catch {
    return NextResponse.json({ error: "Banco indisponível" }, { status: 503 });
  }
  await logUnauthenticatedAction({
    action: "store_attendants.replace", entity: "store_attendants", result: "ok", actor: guard.user,
    reason: `Atendentes por cidade trocadas: ${checked.attendants.length} cidades.`,
  }).catch(() => undefined);
  return NextResponse.json({ saved: checked.attendants.length });
}

export async function POST(request: Request) {
  const guard = await authorize(request, "users.manage");
  if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
  const body = await request.json().catch(() => null) as { action?: string; dryRun?: boolean; limit?: number } | null;
  const db = await getDb();
  const repository = new DbBillingApologyRepository(db);
  const correlationId = randomUUID();
  if (body?.action === "seed") {
    const added = await repository.seedFromLedger(COBRANCA_DE, COBRANCA_ATE, new Date(Date.now() + REDIRECT_DAYS * DAY).toISOString());
    await logUnauthenticatedAction({ action: "billing_apology.seed", entity: "ai_redirects", result: "ok", actor: guard.user, correlationId,
      reason: `${added} número(s) da cobrança de 01/12 entraram na lista: a IA não os atende e manda o aviso com a atendente da cidade.` }).catch(() => undefined);
    return NextResponse.json({ added });
  }
  if (body?.action !== "send") return NextResponse.json({ error: "Informe action: seed ou send" }, { status: 400 });

  const sendConfig = metaSendConfigFromEnv();
  if (!sendConfig) return NextResponse.json({ error: "Envio pela Meta não configurado" }, { status: 503 });
  const channel = new D1ChannelRepository(db);
  const pending = await repository.pending();
  const now = Date.now();
  // Lotes: cada aviso gasta duas consultas ao IXC (cidade e fatura), e a cota é de 30 por minuto para o processo inteiro.
  const limit = Math.min(Math.max(Number(body.limit) || 10, 1), 50);
  const report = { pending: pending.length, inWindow: 0, sent: 0, withCard: 0, failed: 0, dryRun: body.dryRun === true, limit };
  for (const row of pending) {
    // Só dentro da janela de 24 horas (texto livre). O número da conversa pode estar sem o nono dígito.
    const digits = row.phone;
    const candidates = [...new Set([digits, digits.length === 13 ? `${digits.slice(0, 4)}${digits.slice(5)}` : digits])];
    let conversation: string | undefined; let last = 0;
    for (const id of candidates) {
      const history = await channel.getHistory(CHANNEL_NAME, id).catch(() => []);
      const at = Math.max(0, ...history.filter((m) => m.role === "customer" && m.createdAt).map((m) => Date.parse(m.createdAt as string)));
      if (at > last) { last = at; conversation = id; }
    }
    // Só quem respondeu depois da cobrança (Vinícius: "só para aqueles que responderem a mensagem da cobrança"): a
    // primeira saiu às 12h de Brasília. E dentro da janela de 24 horas, com folga de 10 minutos.
    if (!conversation || last < Date.parse(COBRANCA_PRIMEIRA) || now - last > DAY - 10 * 60_000) continue;
    report.inWindow++;
    if (report.dryRun) continue;
    if (report.sent + report.failed >= limit) continue;
    const result = await notifyRedirect({
      repository, provider: getIxcRuntime().provider, correlationId,
      sendText: (to, text) => sendTextMessage(sendConfig, { to, text }),
      sendCard: (to, attendant) => sendContactCard(sendConfig, { to, name: attendant.attendantName, phone: attendant.phone, company: `BB NET ${attendant.cityName}` }),
      record: (to, messages) => channel.saveMessages(CHANNEL_NAME, to, messages.map((sent) => ({ role: "agent" as const, content: sent.content, sentBy: "ia", correlationId: "desculpas:cobranca", externalMessageId: sent.messageId }))),
    }, row, conversation);
    if (result.sent) { report.sent++; if (result.card) report.withCard++; } else report.failed++;
  }
  if (!report.dryRun) await logUnauthenticatedAction({ action: "billing_apology.send", entity: "ai_redirects", result: report.failed ? "partial" : "ok", actor: guard.user, correlationId,
    reason: `Aviso de desculpas da cobrança de 01/12: ${report.sent} enviado(s) (${report.withCard} com cartão), ${report.failed} falha(s), entre ${report.inWindow} na janela de 24 horas.` }).catch(() => undefined);
  return NextResponse.json(report);
}
