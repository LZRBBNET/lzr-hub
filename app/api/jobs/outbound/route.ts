import { NextResponse } from "next/server";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { getDb } from "@/db";
import { getIxcRuntime } from "@/lib/integrations/ixc/runtime";
import { metaSendConfigFromEnv, sendTemplateMessage } from "@/lib/integrations/meta/cloud-client";
import { DbCursorStore, DbOutboundRepository, SURVEY_UNTIL_HOURS, runAfterServiceSurvey, runBillingReminders, runBirthdayMessages, runNetworkNotices, runWelcomeMessages } from "@/lib/platform/outbound-service";
import { isBillingTemplate, TEMPLATES, TEMPLATE_LANGUAGE, canonicalPhone, parseOnlyTo, type TemplateKey } from "@/lib/platform/outbound-shared";
import { DbTicketRepository } from "@/lib/platform/triage-service";
import { CHANNEL_NAME, D1ChannelRepository } from "@/lib/platform/n8n-channel-service";
import { DbIncidentsRepository } from "@/lib/platform/incidents-service";
import { logUnauthenticatedAction } from "@/lib/platform/audit-log";
import { authorize } from "@/lib/platform/session-guard";

/**
 * Rodada de cobrança (`job: "billing"`), avisos de rede (`job: "network"`), boas-vindas a cadastro novo
 * (`job: "welcome"`) ou pesquisa pós-atendimento (`job: "survey"`).
 *
 * Quem dispara é o agendamento (`.github/workflows/outbound.yml`) com `x-job-secret` igual ao
 * `OUTBOUND_JOB_SECRET` do Railway. Quem administra (`users.manage`) pode chamar só com
 * `dryRun: true`: conta quantas mensagens sairiam, sem reservar nem enviar — para conferir antes
 * de ligar. Envio de verdade exige a flag do aviso (`FEATURE_BILLING_REMINDERS`,
 * `FEATURE_NETWORK_NOTICES`, `FEATURE_WELCOME_MESSAGES`, `FEATURE_AFTER_SERVICE_SURVEY`). A resposta só tem
 * contagens: fica no log de cada execução.
 *
 * `OUTBOUND_ONLY_TO` (números separados por vírgula) trava o envio nesses números: o resto conta como
 * `fora_do_teste`. É como se testa um aviso novo sem mandar para cliente nenhum.
 */

const JOBS = {
  billing: { flag: "FEATURE_BILLING_REMINDERS", label: "cobrança" },
  network: { flag: "FEATURE_NETWORK_NOTICES", label: "avisos de rede" },
  welcome: { flag: "FEATURE_WELCOME_MESSAGES", label: "boas-vindas" },
  survey: { flag: "FEATURE_AFTER_SERVICE_SURVEY", label: "pesquisa pós-atendimento" },
  birthday: { flag: "FEATURE_BIRTHDAY_MESSAGES", label: "aniversário" },
} as const;
type Job = keyof typeof JOBS;

function jobAuthorized(request: Request): boolean {
  const expected = process.env.OUTBOUND_JOB_SECRET?.trim();
  const offered = request.headers.get("x-job-secret")?.trim();
  if (!expected || !offered) return false;
  const a = Buffer.from(expected); const b = Buffer.from(offered);
  return a.length === b.length && timingSafeEqual(a, b);
}

const positive = (value: string | undefined, fallback: number) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
};

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({})) as { job?: unknown; dryRun?: unknown; startAfterId?: unknown; resendCustomerId?: unknown; template?: unknown };
  // Reposiciona o ponto das boas-vindas (ex.: o cadastro de teste foi criado antes da 1ª rodada, que o marcou como ponto).
  // Só quem administra; nada é enviado aqui. Repetição não acontece: o ledger guarda quem já recebeu.
  // Teste de um modelo aprovado: só para os números da trava de teste (`OUTBOUND_ONLY_TO`), com os valores de exemplo do
  // modelo. Serve para conferir a entrega (recibo da Meta) sem cadastro nem atendimento de verdade. Sem trava, recusa.
  if (body.job === "test") {
    const guard = await authorize(request, "users.manage");
    if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
    const key = typeof body.template === "string" && body.template in TEMPLATES ? body.template as TemplateKey : undefined;
    if (!key) return NextResponse.json({ error: `Informe template: ${Object.keys(TEMPLATES).join(", ")}` }, { status: 400 });
    if (isBillingTemplate(key)) {
      // Nem o teste administrativo pode contornar a pausa de cobrança.
      if (body.dryRun === true) return NextResponse.json({ job: "test", dryRun: true, template: TEMPLATES[key].name, body: TEMPLATES[key].body });
      return NextResponse.json({ job: "test", skipped: "cobrança suspensa no código" });
    }
    const numbers = [...(parseOnlyTo(process.env.OUTBOUND_ONLY_TO) ?? [])];
    if (!numbers.length) return NextResponse.json({ error: "Teste só com OUTBOUND_ONLY_TO preenchida: ele nunca vai para cliente." }, { status: 409 });
    const sendConfig = metaSendConfigFromEnv();
    if (!sendConfig) return NextResponse.json({ error: "Envio pela Meta não configurado" }, { status: 503 });
    const template = TEMPLATES[key];
    const repository = new DbOutboundRepository(await getDb());
    const minute = new Date().toISOString().slice(0, 16);
    const results = [];
    for (const phone of numbers) {
      const entry = { kind: "test", refId: `${key}:${minute}`, customerId: `wa:${phone}`, phone, template: template.name };
      if (!await repository.reserve(entry)) { results.push({ phone: phone.replace(/\d(?=\d{4})/g, "*"), result: "já enviado neste minuto" }); continue; }
      const sent = await sendTemplateMessage(sendConfig, { to: phone, name: template.name, language: TEMPLATE_LANGUAGE, bodyParams: [...template.example] });
      await repository.finish(entry, sent.ok ? "sent" : "failed", sent.ok ? sent.messageId : null, sent.ok ? null : sent.reason.slice(0, 240)).catch(() => undefined);
      results.push({ phone: phone.replace(/\d(?=\d{4})/g, "*"), result: sent.ok ? "aceito pela Meta (veja o recibo em GET /api/jobs/outbound)" : sent.reason });
    }
    await logUnauthenticatedAction({ action: "outbound.test", entity: "whatsapp", result: "ok", correlationId: randomUUID(), actor: guard.user,
      reason: `Teste do modelo ${template.name} para ${numbers.length} número(s) da trava de teste.` }).catch(() => undefined);
    return NextResponse.json({ job: "test", template: template.name, results });
  }
  // Reenvio das boas-vindas de um cadastro cuja mensagem não chegou: solta a reserva (só se não foi entregue).
  if (body.job === "welcome" && body.resendCustomerId !== undefined) {
    const guard = await authorize(request, "users.manage");
    if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
    const customerId = String(body.resendCustomerId);
    if (!/^[1-9]\d{0,31}$/.test(customerId)) return NextResponse.json({ error: "resendCustomerId inválido" }, { status: 400 });
    const released = await new DbOutboundRepository(await getDb()).release("welcome", customerId, customerId);
    await logUnauthenticatedAction({ action: "outbound.welcome.resend", entity: `customer:${customerId}`, result: released ? "ok" : "nada_a_soltar", correlationId: randomUUID(), actor: guard.user,
      reason: released ? `Boas-vindas do cadastro ${customerId} liberadas para reenvio na próxima rodada.` : `Nada a reenviar para o cadastro ${customerId} (já entregue ou nunca enviado).` }).catch(() => undefined);
    return NextResponse.json({ job: "welcome", resendCustomerId: customerId, released });
  }
  if (body.job === "welcome" && body.startAfterId !== undefined) {
    const guard = await authorize(request, "users.manage");
    if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
    const id = Number(body.startAfterId);
    if (!Number.isSafeInteger(id) || id < 0) return NextResponse.json({ error: "startAfterId inválido" }, { status: 400 });
    const correlationId = randomUUID();
    const cursor = new DbCursorStore(await getDb(), "welcome");
    const previous = await cursor.get();
    await cursor.set(id, correlationId);
    await logUnauthenticatedAction({ action: "outbound.welcome.start_point", entity: "whatsapp", result: "ok", correlationId, actor: guard.user,
      reason: `Ponto das boas-vindas reposicionado de ${previous ?? "nenhum"} para ${id}: os cadastros com código acima de ${id} entram na próxima rodada.` }).catch(() => undefined);
    return NextResponse.json({ job: "welcome", startAfterId: id, previous });
  }
  const job = typeof body.job === "string" && body.job in JOBS ? body.job as Job : undefined;
  if (!job) return NextResponse.json({ error: "Informe job: billing, network, welcome ou survey" }, { status: 400 });
  let dryRun = body.dryRun === true;
  if (!jobAuthorized(request)) {
    const guard = await authorize(request, "users.manage");
    if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
    // Pela tela, só a simulação: o envio de verdade é do agendamento, com limite e horário.
    dryRun = true;
  }
  const flag = process.env[JOBS[job].flag] === "true";
  if (!dryRun && !flag) return NextResponse.json({ job, skipped: `${JOBS[job].flag} desligada` });
  // Cobrança suspensa pelo Vinícius (01/12): "CANCELA A FILA ESTÁ COBRANDO OS CLIENTES". Trava no código, por cima da
  // flag, até decisão explícita de voltar — tirar esta linha é o que religa.
  if (!dryRun && job === "billing") return NextResponse.json({ job, skipped: "cobrança suspensa no código" });

  const provider = getIxcRuntime().provider;
  if (!provider) return NextResponse.json({ error: "IXC indisponível" }, { status: 503 });
  const sendConfig = metaSendConfigFromEnv();
  if (!sendConfig && !dryRun) return NextResponse.json({ error: "Envio pela Meta não configurado" }, { status: 503 });

  const correlationId = randomUUID();
  const db = await getDb();
  const options = {
    provider, repository: new DbOutboundRepository(db), dryRun, correlationId,
    send: (input: { to: string; name: string; language: string; bodyParams: string[] }) => sendTemplateMessage(sendConfig!, input),
    // Teto por rodada e por dia: a Meta limita as conversas que a empresa começa e cobra por mensagem.
    maxSends: positive(process.env.OUTBOUND_MAX_PER_RUN, 150),
    dailyCap: positive(process.env.OUTBOUND_DAILY_CAP, 900),
    onlyTo: parseOnlyTo(process.env.OUTBOUND_ONLY_TO),
    // Toda mensagem disparada entra na conversa do cliente (Vinícius, 01/12: "mostrar a conversa inteira… está cortado"):
    // quem responde ("obrigado!", "Quero o PIX") tem contexto para o atendente e para a IA. Vai no número que a Meta
    // devolve (`wa_id`), o mesmo da resposta — sem nono dígito, quando for o caso. Cobrança e avisos de rede (centenas
    // por dia) levam a marca `aviso:` no correlationId: a lista de Atendimentos só mostra a conversa quando há algo além
    // deles (o cliente respondeu, um atendente escreveu). Boas-vindas e aniversário (`disparo:`) aparecem sempre.
    onSent: async ({ phone, waId, text, messageId, kind }: { phone: string; waId?: string; text: string; messageId: string | null; kind: string }) => {
      const mark = kind === "welcome" || kind === "birthday" ? "disparo" : "aviso";
      await new D1ChannelRepository(db).saveMessages(CHANNEL_NAME, waId ?? phone, [{ role: "agent", content: text, sentBy: "ia", correlationId: `${mark}:${kind}`, ...(messageId ? { externalMessageId: messageId } : {}) }]);
    },
  };
  try {
    const report = job === "billing" ? await runBillingReminders(options)
      : job === "network" ? await runNetworkNotices({ ...options, incidents: await new DbIncidentsRepository(db).list(50) })
      : job === "welcome" ? await runWelcomeMessages({ ...options, provider, cursor: new DbCursorStore(db, "welcome") })
      : job === "birthday" ? await runBirthdayMessages({ ...options, provider })
      : await surveyRun(db, options);
    if (!dryRun) {
      await logUnauthenticatedAction({
        action: `outbound.${job}`, entity: "whatsapp", result: report.stoppedBy ?? "ok", correlationId, actorNotApplicable: true,
        reason: `Rodada de ${JOBS[job].label}: ${report.sent} enviada(s)${report.stoppedBy ? `, parou por ${report.stoppedBy}` : ""}.`,
      }).catch(() => undefined);
    }
    return NextResponse.json(report);
  } catch {
    return NextResponse.json({ error: "A rodada falhou ao ler o IXC; a próxima retoma de onde parou." }, { status: 503 });
  }
}

/**
 * A pesquisa lê os atendimentos resolvidos nas últimas horas e grava a pergunta na conversa de cada um, com o número
 * como a Meta o entrega (o do atendimento): a resposta do cliente chega no mesmo fio, e a IA e o atendente veem a pergunta.
 */
async function surveyRun(db: unknown, options: Parameters<typeof runAfterServiceSurvey>[0] extends infer O ? Omit<O & object, "tickets"> : never) {
  const tickets = new DbTicketRepository(db);
  const since = new Date(Date.now() - SURVEY_UNTIL_HOURS * 3_600_000).toISOString();
  const resolved = await tickets.resolvedSince(CHANNEL_NAME, since);
  const rows = await Promise.all(resolved.map(async (ticket) => ({
    id: ticket.id, conversationId: ticket.conversationId, protocol: ticket.protocol, closedAt: ticket.closedAt, ixcCustomerId: ticket.ixcCustomerId,
    // O cliente voltou a falar depois de resolvido: já há um atendimento mais novo, a pesquisa não faz sentido.
    reopened: (await tickets.latest(CHANNEL_NAME, ticket.conversationId).catch(() => undefined))?.id !== ticket.id,
  })));
  const conversationOf = new Map(rows.map((row) => [canonicalPhone(row.conversationId), row.conversationId]));
  const channel = new D1ChannelRepository(db);
  return runAfterServiceSurvey({
    ...options, tickets: rows,
    onSent: async ({ phone, text, messageId }) => {
      const conversationId = conversationOf.get(phone);
      if (conversationId) await channel.saveMessages(CHANNEL_NAME, conversationId, [{ role: "agent", content: text, sentBy: "ia", ...(messageId ? { externalMessageId: messageId } : {}) }]);
    },
  });
}

/**
 * As últimas mensagens disparadas, com o recibo da Meta (enviada, entregue, lida ou falhou com o motivo). Só quem
 * administra; o número sai mascarado. É como se confere um teste sem abrir o banco.
 */
export async function GET(request: Request) {
  const guard = await authorize(request, "users.manage");
  if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
  const repository = new DbOutboundRepository(await getDb());
  const rows = await repository.recent(30);
  return NextResponse.json({ summary: await repository.summary(), items: rows.map((row: { phone: string }) => ({ ...row, phone: row.phone.replace(/\d(?=\d{4})/g, "*") })) });
}
