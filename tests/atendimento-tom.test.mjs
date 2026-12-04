import test from "node:test";
import assert from "node:assert/strict";
import { CHANNEL_NAME, MemoryChannelRepository, isAutomatedReply, isDispatchQuestion, processChannelMessage } from "../lib/platform/n8n-channel-service.ts";
import { MemorySupportMetricsRepository } from "../lib/platform/support-metrics.ts";
import { MemoryReplyRepository } from "../lib/platform/attendant-reply-service.ts";
import { MemoryConversationStateRepository } from "../lib/platform/conversation-state-service.ts";
import { metaAutoReplyOptions } from "../lib/platform/meta-auto-reply-service.ts";
import { MemoryTicketRepository, startTriage } from "../lib/platform/triage-service.ts";
import { promisesPayment, resolveSupportReply } from "../lib/platform/support-reply.ts";
import { BILLING_DISPUTE_REPLY, DEFAULT_REPLY_TEMPLATES, PAYMENT_PROMISE_REPLY } from "../lib/platform/reply-templates-shared.ts";
import { CPF_REMINDER_TEXT } from "../lib/platform/invoice-self-service-shared.ts";

// Casos reais das conversas de 01/12 que saíram secas, erradas ou em beco sem saída.

test("saudação automática de outra empresa é reconhecida; gente falando não", () => {
  assert.equal(isAutomatedReply("Horário de atendimento: Segunda a sexta das 8:00 as 14:00. Feriado: não funcionamos. Deixe sua mensagem e responderemos assim que possível."), true);
  assert.equal(isAutomatedReply("Licia agradece seu contato. Como podemos ajudar?"), true);
  assert.equal(isAutomatedReply("Obrigado, vou pagar amanhã"), false);
  assert.equal(isAutomatedReply("Quero o PIX"), false);
});

test("pergunta sobre o aviso recebido", () => {
  for (const text of ["Oque é isso ?", "o que é isso", "Quem é?", "não entendi"]) assert.equal(isDispatchQuestion(text), true, text);
  assert.equal(isDispatchQuestion("o que é isso de fatura vencida se eu paguei dia 25"), false);
});

test("promessa de pagamento não é 'já paguei'", () => {
  for (const text of ["Eu so tenho mesmo o dinheiro dia 12,, si vcs puder esperar até lá.", "E amanhã eu faço o Pix pra você, viu?", "Ô mulher, deixa liberado até sexta. Sexta eu pago", "Só tô esperando o pagamento cair pra regularizar", "Maredo vai pagar mais tarde"])
    assert.equal(promisesPayment(text), true, text);
  for (const text of ["Boa tarde paguei ai dia 25", "Bbnet já fiz o pagamento da internet, ok", "Quero o PIX"]) assert.equal(promisesPayment(text), false, text);
  assert.equal(resolveSupportReply({ intent: "financial_payment", message: "só vou ter o dinheiro dia 12", history: [] }), PAYMENT_PROMISE_REPLY);
  assert.equal(resolveSupportReply({ intent: "financial_unlock", message: "deixa liberado até sexta que eu pago", history: [] }), PAYMENT_PROMISE_REPLY);
  assert.equal(resolveSupportReply({ intent: "financial_payment", message: "já paguei", history: [] }), DEFAULT_REPLY_TEMPLATES.financial_payment);
});

test("cobrança contestada: acolhe e passa ao financeiro, sem pedir CPF", () => {
  for (const text of ["Olá eu não uso mas a bbnet pq estão mim cobrando", "Não tenho essa fatura vencida, eu pago todo mês", "já cancelei"])
    assert.equal(resolveSupportReply({ intent: "financial_invoice", message: text, history: [] }), BILLING_DISPUTE_REPLY, text);
});

test("pergunta da loja não vira 'outro assunto'", () => {
  assert.match(resolveSupportReply({ intent: "out_of_scope", message: "Onde voce está?", history: [] }), /loja/);
});

test("nenhuma resposta aprovada fala como sistema", () => {
  for (const text of Object.values(DEFAULT_REPLY_TEMPLATES)) assert.doesNotMatch(text, /ainda não tenho|é necessária|não consigo confirmar|confirmad[oa]s? por aqui/i, text);
});

/* --------------------------------------------- fluxo pelo canal (Meta) --- */

const CLIENTE = "5579999990000";
const NOITE = Date.parse("2026-11-18T01:00:00Z");
const CPF_CERTO = "52998224725";

function montar({ identify, byDocument }) {
  const channel = new MemoryChannelRepository();
  const tickets = new MemoryTicketRepository();
  const claims = new MemoryReplyRepository();
  const states = new MemoryConversationStateRepository();
  const enviados = [];
  let saida = 0;
  const config = { accessToken: "T", phoneNumberId: "999", graphVersion: "v26.0",
    fetcher: async (_url, init) => { enviados.push(JSON.parse(init.body)); return { status: 200, json: async () => ({ messages: [{ id: `wamid.S${++saida}` }] }) }; } };
  const invoice = {
    lookup: { documentOf: async () => "529.982.247-25", openInvoices: async () => [{ id: "77", dueAt: "2026-10-10", value: 99.9 }], pixCode: async () => ({ copyPaste: "000201PIXDETESTE0123456789ABCDE", expiresAt: null }) },
    sendData: true, now: () => NOITE,
  };
  let n = 0;
  const receber = async (text) => {
    const wamid = `wamid.E${++n}`;
    const triage = await startTriage(tickets, { channel: CHANNEL_NAME, conversationId: CLIENTE, lookup: async () => undefined, identify, customerByDocument: byDocument, invoice, offHours: true, now: NOITE });
    const auto = await metaAutoReplyOptions({
      enabled: true, states, messages: channel, claims, config, channel: CHANNEL_NAME,
      delivery: { begin: async () => "t", finish: async () => {}, settleUncertain: async () => {} },
      customerMessageAt: new Date().toISOString(), awaitingAnswer: triage?.awaitingAnswer,
    }, CLIENTE);
    return processChannelMessage(channel, { externalConversationId: CLIENTE, text, idempotencyKey: wamid, correlationId: `c-${wamid}` }, new MemorySupportMetricsRepository(), { ...auto, triage: triage?.hooks });
  };
  const textos = () => enviados.map((body) => body.type === "interactive" ? body.interactive.body.text : body.text.body);
  return { receber, textos, ticket: () => tickets.tickets.find((t) => t.status === "open") };
}

test("telefone em mais de um cadastro: o CPF de um deles libera a segunda via com PIX (eram 10 becos sem saída em 01/12)", async () => {
  const consultas = [];
  const { receber, textos, ticket } = montar({
    identify: async () => ({ ambiguous: true }),
    byDocument: async (document, phone) => { consultas.push([document, phone]); return { id: "21857", phoneMatches: true }; },
  });
  await receber("Quero a segunda via da fatura");
  assert.match(textos().at(-1), /CPF/);
  await receber("ok");
  assert.match(textos().at(-1), new RegExp(CPF_REMINDER_TEXT.slice(0, 14)), "lembrete curto, não o pedido inteiro de novo");
  await receber(CPF_CERTO);
  assert.equal(consultas.length, 1);
  assert.equal(ticket().identification, "identified");
  assert.equal(ticket().ixcCustomerId, "21857");
  assert.ok(textos().some((t) => /000201PIXDETESTE/.test(t)), "o PIX sai");
});

test("telefone em mais de um cadastro e CPF de cadastro sem este telefone: não manda fatura", async () => {
  const { receber, textos, ticket } = montar({
    identify: async () => ({ ambiguous: true }),
    byDocument: async () => ({ id: "999", phoneMatches: false }),
  });
  await receber("Quero a segunda via da fatura");
  await receber(CPF_CERTO);
  assert.equal(ticket().ixcCustomerId, null);
  assert.ok(!textos().some((t) => /PIXDETESTE/.test(t)));
  assert.match(textos().at(-1), /não bate com o cadastro/);
});

test("CPF em mais de um cadastro sem desempate: a equipe confere, sem dizer que o documento não bate", async () => {
  const { receber, textos, ticket } = montar({
    identify: async () => ({ ambiguous: true }),
    byDocument: async () => ({ ambiguous: true }),
  });
  await receber("Quero a segunda via da fatura");
  await receber(CPF_CERTO);
  assert.equal(ticket().ixcCustomerId, null);
  assert.ok(!textos().some((t) => /PIXDETESTE/.test(t)));
  assert.match(textos().at(-1), /mais de um cadastro com esse documento/);
  assert.doesNotMatch(textos().at(-1), /não bate/);
});

test("cliente que some por 1 hora fecha o protocolo; atendimento com a equipe espera", async () => {
  const { openOrContinueTicket, IDLE_CLOSE_MS } = await import("../lib/platform/triage-service.ts");
  const repo = new MemoryTicketRepository();
  const t0 = Date.parse("2026-12-01T15:00:00Z");
  const first = await openOrContinueTicket(repo, { channel: CHANNEL_NAME, conversationId: "A", now: t0 });
  const again = await openOrContinueTicket(repo, { channel: CHANNEL_NAME, conversationId: "A", now: t0 + IDLE_CLOSE_MS - 60_000 });
  assert.equal(again.ticket.id, first.ticket.id, "antes de 1 hora é o mesmo atendimento");
  const later = await openOrContinueTicket(repo, { channel: CHANNEL_NAME, conversationId: "A", now: t0 + 2 * IDLE_CLOSE_MS });
  assert.notEqual(later.ticket.id, first.ticket.id, "depois de 1 hora calado, protocolo novo");
  assert.equal(repo.tickets.find((t) => t.id === first.ticket.id).closedReason, "inactivity");

  const team = await openOrContinueTicket(repo, { channel: CHANNEL_NAME, conversationId: "B", now: t0 });
  await repo.update(team.ticket.id, { stage: "handoff" });
  await openOrContinueTicket(repo, { channel: CHANNEL_NAME, conversationId: "C", now: t0 + 2 * IDLE_CLOSE_MS });
  assert.equal(repo.tickets.find((t) => t.id === team.ticket.id).status, "open", "pedido com a equipe não fecha em 1 hora");
});

// Teste do Vinícius (01/12): o IXC devolve `online = "SS"` (login sem sessão nenhuma, 2.591 na base) e o cadastro dele
// é pré-contrato aguardando assinatura — o diagnóstico dizia "o IXC não informou" e a IA ficava sem saber o que dizer.
test("diagnóstico completo: contrato não ativo, login que nunca conectou, OS técnica e contrato certo", async () => {
  const { diagnoseConnection, signalAtHome } = await import("../lib/platform/connection-diagnosis-shared.ts");
  const { diagnosisReply } = await import("../lib/platform/triage-service.ts");
  const pre = diagnoseConnection({ contracts: [{ id: "61668", status: "P", internetStatus: "AA", trustUnlockActive: false }], logins: [{ id: "62100", contractId: "61668", online: false, neverConnected: true }], openServiceOrders: [] }, []);
  assert.equal(pre.verdict, "not_active");
  assert.equal(signalAtHome(pre), undefined, "não é caso de técnico");
  assert.match(diagnosisReply(pre, true).text, /aguardando assinatura/);
  assert.doesNotMatch(pre.facts.join(" "), /Nenhum contrato/);

  const nunca = diagnoseConnection({ contracts: [{ id: "9", status: "A", internetStatus: "A", trustUnlockActive: false }], logins: [{ id: "1", contractId: "9", online: false, neverConnected: true }], openServiceOrders: [] }, []);
  assert.equal(nunca.verdict, "offline");
  assert.equal(signalAtHome(nunca), "missing", "ativo que nunca conectou: o sinal não chega, vai técnico");

  const dois = diagnoseConnection({
    contracts: [{ id: "1", status: "A", internetStatus: "A", trustUnlockActive: false }, { id: "2", status: "A", internetStatus: "A", trustUnlockActive: false }, { id: "3", status: "I", internetStatus: "D", trustUnlockActive: false }],
    logins: [{ id: "10", contractId: "1", online: true }, { id: "20", contractId: "2", online: false, lastDisconnectedAt: "2026-12-01 10:00:00" }],
    openServiceOrders: [{ id: "500", status: "A", subjectId: "200" }],
  }, []);
  assert.match(dois.facts[0], /Contrato 2/, "entre os ativos, o que está com a conexão fora");
  assert.equal(dois.verdict, "offline");
  assert.equal(dois.openServiceOrderId, null, "OS de outro assunto não é o chamado do problema");
});

test("localização do WhatsApp: o parser traz latitude e longitude", async () => {
  const { parseMetaMessages } = await import("../lib/integrations/meta/webhook-parser.ts");
  const payload = { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "1" }, contacts: [{ wa_id: "5579999990000", profile: { name: "X" } }],
    messages: [{ from: "5579999990000", id: "wamid.L1", timestamp: "1764600000", type: "location", location: { latitude: -10.6834, longitude: -37.4251, name: "Casa" } }] } }] }] };
  const [message] = parseMetaMessages(payload);
  assert.equal(message.kind, "location");
  assert.deepEqual(message.visitPin, { latitude: -10.6834, longitude: -37.4251 });
});

test("diagnóstico sabe se o endereço da OS tem coordenadas (fonte do login: S cliente, C contrato, N login)", async () => {
  const { diagnoseConnection } = await import("../lib/platform/connection-diagnosis-shared.ts");
  const base = { contracts: [{ id: "9", status: "A", internetStatus: "A", trustUnlockActive: false, hasCoordinates: true }], openServiceOrders: [] };
  assert.equal(diagnoseConnection({ ...base, logins: [{ id: "1", contractId: "9", online: false, addressSource: "S" }], customerHasCoordinates: false }, []).needsLocation, true);
  assert.equal(diagnoseConnection({ ...base, logins: [{ id: "1", contractId: "9", online: false, addressSource: "S" }], customerHasCoordinates: true }, []).needsLocation, undefined);
  assert.equal(diagnoseConnection({ ...base, logins: [{ id: "1", contractId: "9", online: false, addressSource: "C" }], customerHasCoordinates: false }, []).needsLocation, undefined, "C usa o contrato, que tem");
  assert.equal(diagnoseConnection({ ...base, logins: [{ id: "1", contractId: "9", online: false, addressSource: "N", hasCoordinates: false }] }, []).needsLocation, true);
  assert.equal(diagnoseConnection({ ...base, logins: [{ id: "1", contractId: "9", online: false, addressSource: "S" }] }, []).needsLocation, undefined, "sem saber, não pede");
});
