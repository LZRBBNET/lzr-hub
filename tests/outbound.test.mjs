import test from "node:test";
import assert from "node:assert/strict";
import {
  BILLING_STAGES, TEMPLATES, canonicalPhone, firstName, isOptIn, isOptOut, parseOnlyTo, templatePayload, whatsappNumber,
} from "../lib/platform/outbound-shared.ts";
import { MemoryCursorStore, MemoryOutboundRepository, renderTemplate, runAfterServiceSurvey, runBillingReminders, runNetworkNotices, runWelcomeMessages } from "../lib/platform/outbound-service.ts";

/** Cobrança e avisos de rede que a BBNET manda primeiro, por modelo aprovado da Meta. */

// Quarta, 18/11/2026, 10h em Brasília.
const DIA = new Date("2026-11-18T13:00:00Z");

test("modelos: corpo não começa nem termina com variável, exemplo para cada uma, rodapé de descadastro", () => {
  for (const template of Object.values(TEMPLATES)) {
    const vars = template.body.match(/\{\{\d+\}\}/g) ?? [];
    assert.equal(vars.length, template.example.length, template.name);
    assert.doesNotMatch(template.body.trim(), /^\{\{|\}\}$/, `${template.name}: a Meta recusa variável na ponta`);
    assert.match(template.name, /^[a-z0-9_]+$/, "nome aceito pela Meta");
    const payload = templatePayload(template);
    assert.equal(payload.category, "UTILITY");
    if (template.optOutFooter === false) assert.ok(!payload.components.some((part) => part.type === "FOOTER"), `${template.name}: só o corpo`);
    else assert.equal(payload.components[1].text, "Para não receber estes avisos, responda SAIR");
  }
  // Boas-vindas e pós-atendimento (Breno, 30/11): nomes e corpo exatos do pedido, sem rodapé.
  assert.equal(TEMPLATES.welcome.name, "bbnet_boas_vindas_cadastro_v1");
  assert.equal(TEMPLATES.afterService.name, "bbnet_pos_atendimento_v1");
  assert.deepEqual(templatePayload(TEMPLATES.afterService).components.map((part) => part.type), ["BODY"]);
  assert.deepEqual(BILLING_STAGES.map((stage) => stage.offsetDays), [-6, -1, 0, 3], "véspera do bloqueio (7 dias) primeiro");
});

test("telefone: só celular, no formato do WhatsApp; o nono dígito que o WhatsApp às vezes omite volta", () => {
  assert.equal(whatsappNumber("", "(79) 99830-7232"), "5579998307232");
  assert.equal(whatsappNumber("79 3431-2233"), undefined, "fixo não recebe WhatsApp");
  assert.equal(whatsappNumber("(79) 99830-7232", "79 98888-7777"), "5579998307232", "WhatsApp antes do celular");
  assert.equal(canonicalPhone("557998307232"), "5579998307232");
  assert.equal(canonicalPhone("5579998307232"), "5579998307232");
  assert.equal(firstName("MARIA DA SILVA SANTOS"), "Maria");
  assert.equal(firstName("PADARIA BOM PAO LTDA"), "cliente");
  assert.ok(isOptOut("SAIR") && isOptOut("parar") && isOptOut("Não quero mais receber"));
  assert.equal(isOptOut("quero sair do plano de 100 mega"), false, "pedido de atendimento não é descadastro");
  assert.ok(isOptIn("voltar"));
});

function cenario({ invoicesByDate = {}, contacts = {}, neighborhood = [], send } = {}) {
  const repository = new MemoryOutboundRepository();
  const enviados = [];
  const provider = {
    listOpenInvoicesDue: async (date) => ({ items: invoicesByDate[date] ?? [], total: (invoicesByDate[date] ?? []).length }),
    listCustomerContacts: async (ids) => ids.map((id) => contacts[id]).filter(Boolean),
    listCustomersInNeighborhood: async () => ({ items: neighborhood, total: neighborhood.length }),
  };
  const sender = send ?? (async (input) => { enviados.push(input); return { ok: true, messageId: `wamid.${enviados.length}` }; });
  const run = (extra = {}) => runBillingReminders({ provider, repository, send: sender, dryRun: false, maxSends: 100, dailyCap: 900, correlationId: "c", now: () => DIA, ...extra });
  return { repository, enviados, provider, sender, run };
}
const contato = (id, extra = {}) => ({ id, name: "JOANA SOUZA", mobile: "(79) 99999-00" + id.padStart(2, "0").slice(-2), whatsapp: "", active: true, neighborhood: "Centro", city: "Itabaiana", ...extra });

test("cobrança: as quatro etapas, a véspera do bloqueio primeiro, uma mensagem por cliente e nunca duas vezes", async () => {
  const { run, enviados, repository } = cenario({
    invoicesByDate: {
      "2026-11-12": [{ id: "f1", customerId: "1", dueAt: "2026-11-12", value: 99.9 }],
      "2026-11-17": [{ id: "f2", customerId: "2", dueAt: "2026-11-17", value: 79.9 }],
      "2026-11-18": [{ id: "f3", customerId: "3", dueAt: "2026-11-18", value: 99.9 }, { id: "f3b", customerId: "3", dueAt: "2026-11-18", value: 10 }],
      "2026-11-21": [{ id: "f4", customerId: "4", dueAt: "2026-11-21", value: 120 }],
    },
    contacts: { 1: contato("1"), 2: contato("2"), 3: contato("3"), 4: contato("4") },
  });
  const report = await run();
  assert.deepEqual(enviados.map((item) => item.name), ["lzr_aviso_antes_do_bloqueio", "lzr_fatura_em_atraso", "lzr_fatura_vence_hoje", "lzr_fatura_vence_em_3_dias"]);
  // A moeda sai com espaço que não quebra linha entre "R$" e o valor — igual para quem lê.
  assert.deepEqual(enviados[2].bodyParams.map((p) => p.replace(/ /g, " ")), ["Joana", "R$ 99,90", "18/11"], "duas faturas no mesmo dia: uma mensagem, a maior");
  assert.equal(report.sent, 4);
  const again = await run();
  assert.equal(again.sent, 0, "a rodada seguinte não repete");
  assert.equal(again.stages.billing_due_today.skipped.ja_enviado, 1);
  assert.equal(repository.rows.every((row) => row.status === "sent"), true);
});

test("cobrança: quem pediu para sair, sem celular ou inativo não recebe; simulação não envia nem reserva", async () => {
  const { run, enviados, repository } = cenario({
    invoicesByDate: { "2026-11-18": [{ id: "a", customerId: "1", dueAt: "2026-11-18", value: 50 }, { id: "b", customerId: "2", dueAt: "2026-11-18", value: 50 }, { id: "c", customerId: "3", dueAt: "2026-11-18", value: 50 }] },
    contacts: { 1: contato("1"), 2: contato("2", { mobile: "79 3431-2233" }), 3: contato("3", { active: false }) },
  });
  await repository.setOptOut(canonicalPhone(whatsappNumber(contato("1").mobile)), true, "whatsapp");
  const simulado = await run({ dryRun: true });
  assert.equal(enviados.length, 0);
  assert.equal(repository.rows.length, 0, "simulação não reserva");
  assert.deepEqual(simulado.stages.billing_due_today.skipped, { pediu_para_sair: 1, sem_celular: 1, cliente_inativo: 1 });
});

test("cobrança: teto por rodada, fora do horário não manda, e o limite da Meta para a rodada inteira", async () => {
  const invoices = { "2026-11-18": [1, 2, 3].map((n) => ({ id: `f${n}`, customerId: String(n), dueAt: "2026-11-18", value: 50 })) };
  const contacts = { 1: contato("1"), 2: contato("2"), 3: contato("3") };
  const teto = cenario({ invoicesByDate: invoices, contacts });
  const r1 = await teto.run({ maxSends: 2 });
  assert.equal(r1.sent, 2);
  assert.equal(r1.stoppedBy, "max_per_run");
  const noite = cenario({ invoicesByDate: invoices, contacts });
  const r2 = await noite.run({ now: () => new Date("2026-11-18T23:30:00Z") });
  assert.equal(r2.stoppedBy, "outside_hours");
  assert.equal(noite.enviados.length, 0);
  let tentativas = 0;
  const limitado = cenario({ invoicesByDate: invoices, contacts, send: async () => { tentativas++; return { ok: false, kind: "rate_limited", reason: "limite", metaCode: 131056 }; } });
  const r3 = await limitado.run();
  assert.equal(tentativas, 1, "parou no primeiro aviso de limite");
  assert.equal(r3.stoppedBy, "meta_limit");
});

test("avisos de rede: começo para o bairro, normalização só para quem foi avisado, manutenção até 48 h antes", async () => {
  const { repository, enviados, provider, sender } = cenario({ neighborhood: [contato("1"), contato("2"), contato("9", { city: "Aracaju" })], contacts: { 1: contato("1"), 2: contato("2") } });
  const opts = { provider, repository, send: sender, dryRun: false, maxSends: 100, dailyCap: 900, correlationId: "c", now: () => DIA };
  const aberta = { id: "m1", title: "Rompimento", severity: "high", status: "investigating", city: "Itabaiana", neighborhood: "Centro", equipment: null, affectedCustomers: 0, startedAt: "2026-11-18T12:00:00Z", endedAt: null, kind: "outage", scheduledStart: null, scheduledEnd: null };
  await runNetworkNotices({ ...opts, incidents: [aberta] });
  assert.equal(enviados.length, 2, "Aracaju é outra cidade com o mesmo bairro");
  assert.deepEqual(enviados[0].bodyParams, ["Joana", "Centro, Itabaiana"]);
  const resolvida = { ...aberta, status: "resolved", endedAt: "2026-11-18T12:40:00Z" };
  await runNetworkNotices({ ...opts, incidents: [resolvida] });
  assert.equal(enviados.filter((item) => item.name === "lzr_aviso_instabilidade_resolvida").length, 2);
  const manutencao = { ...aberta, id: "m2", kind: "maintenance", scheduledStart: "2026-11-19T04:00:00Z", scheduledEnd: "2026-11-19T08:00:00Z" };
  await runNetworkNotices({ ...opts, incidents: [manutencao] });
  const aviso = enviados.find((item) => item.name === "lzr_aviso_manutencao_programada");
  assert.deepEqual(aviso.bodyParams, ["Joana", "Centro, Itabaiana", "19/11", "das 01h às 05h"]);
  const distante = { ...manutencao, id: "m3", scheduledStart: "2026-11-25T04:00:00Z", scheduledEnd: "2026-11-25T08:00:00Z" };
  const antes = enviados.length;
  await runNetworkNotices({ ...opts, incidents: [distante] });
  assert.equal(enviados.length, antes, "manutenção daqui a uma semana ainda não avisa");
});

/* ------------------------------------------------- boas-vindas e pós-atendimento (Breno, 30/11) --- */

function welcomeCenario(customers, latest = 21800) {
  const repository = new MemoryOutboundRepository();
  const cursor = new MemoryCursorStore();
  const enviados = [];
  const provider = {
    listOpenInvoicesDue: async () => ({ items: [], total: 0 }), listCustomerContacts: async () => [], listCustomersInNeighborhood: async () => ({ items: [], total: 0 }),
    latestCustomerId: async () => latest,
    listCustomersCreatedAfter: async (lastId) => customers.filter((customer) => Number(customer.id) > lastId),
  };
  const send = async (input) => { enviados.push(input); return { ok: true, messageId: `wamid.${enviados.length}` }; };
  const run = (extra = {}) => runWelcomeMessages({ provider, repository, cursor, send, dryRun: false, maxSends: 100, dailyCap: 900, correlationId: "c", now: () => DIA, ...extra });
  return { run, enviados, cursor, repository };
}

test("boas-vindas: a primeira rodada só marca o ponto (a base antiga não recebe nada); depois, uma por cadastro novo", async () => {
  const novos = [contato("21801", { name: "DAVID TELES", createdAt: "2026-11-18 09:30:00" }), contato("21802", { name: "MARIA LIMA", createdAt: "2026-11-10" })];
  const { run, enviados, cursor } = welcomeCenario(novos);
  const primeira = await run();
  assert.equal(enviados.length, 0);
  assert.equal(cursor.value, 21800, "ponto no cadastro mais novo");
  const segunda = await run();
  assert.deepEqual(enviados.map((item) => [item.name, item.bodyParams]), [["bbnet_boas_vindas_cadastro_v1", ["David"]]]);
  assert.equal(segunda.stages.welcome.skipped.cadastro_antigo, 1, "cadastro de 8 dias atrás não ganha boas-vindas");
  assert.equal(cursor.value, 21802, "o ponto avança até o último lido");
  await run();
  assert.equal(enviados.length, 1, "não repete");
  assert.equal(primeira.stages.welcome.skipped.ponto_inicial_marcado, 1);
});

test("boas-vindas: fora do horário não envia nem avança o ponto; a trava de teste só deixa passar o número liberado", async () => {
  const novos = [contato("21801", { createdAt: "2026-11-18 09:00:00" }), contato("21802", { createdAt: "2026-11-18 09:10:00" })];
  const { run, enviados, cursor } = welcomeCenario(novos);
  cursor.value = 21800;
  await run({ now: () => new Date("2026-11-18T02:00:00Z") });
  assert.equal(enviados.length, 0);
  assert.equal(cursor.value, 21800);
  const report = await run({ onlyTo: new Set([canonicalPhone(whatsappNumber(novos[1].mobile))]) });
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].to, whatsappNumber(novos[1].mobile));
  assert.equal(report.stages.welcome.skipped.fora_do_teste, 1);
});

test("pesquisa pós-atendimento: 45 min depois de resolvido, com o protocolo, no número da conversa — uma por semana", async () => {
  const repository = new MemoryOutboundRepository();
  const enviados = [];
  const gravadas = [];
  const send = async (input) => { enviados.push(input); return { ok: true, messageId: `wamid.${enviados.length}` }; };
  const provider = { listCustomerContacts: async (ids) => ids.map((id) => contato(id, { name: "DAVID TELES DOS SANTOS" })) };
  const minutos = (m) => new Date(DIA.getTime() - m * 60_000).toISOString();
  const tickets = [
    { id: "t1", conversationId: "557998422285", protocol: "20261118000001", closedAt: minutos(60), ixcCustomerId: "21855", reopened: false },
    { id: "t2", conversationId: "5579911112222", protocol: "20261118000002", closedAt: minutos(20), ixcCustomerId: null, reopened: false },
    { id: "t3", conversationId: "5579933334444", protocol: "20261118000003", closedAt: minutos(90), ixcCustomerId: null, reopened: true },
    { id: "t4", conversationId: "557998422285", protocol: "20261118000004", closedAt: minutos(50), ixcCustomerId: "21855", reopened: false },
  ];
  const run = () => runAfterServiceSurvey({ provider, repository, send, tickets, dryRun: false, maxSends: 100, dailyCap: 900, correlationId: "c", now: () => DIA,
    onSent: async (input) => { gravadas.push(input); } });
  const report = await run();
  assert.deepEqual(enviados.map((item) => [item.to, item.name, item.bodyParams]), [["5579998422285", "bbnet_pos_atendimento_v1", ["David", "20261118000001"]]]);
  assert.equal(report.stages.after_service.skipped.voltou_a_falar, 1);
  assert.equal(report.stages.after_service.skipped.pesquisa_recente, 1, "o segundo atendimento do mesmo número na semana não ganha outra pesquisa");
  assert.equal(gravadas[0].text, "Olá, David! Sobre o atendimento de protocolo 20261118000001, você foi bem atendido e ficou tudo certo?");
  await run();
  assert.equal(enviados.length, 1, "não repete");
});

test("o texto gravado na conversa é o modelo com as variáveis preenchidas", () => {
  assert.equal(renderTemplate(TEMPLATES.welcome.body, ["Ana"]), "Olá, Ana! Ficamos felizes por você ter escolhido a BB NET como seu provedor de internet. Seu cadastro foi concluído. Receba as nossas boas-vindas! 💚");
});

test("trava de teste: com ou sem o 55; preenchida só com número inválido não libera para todos", async () => {
  assert.equal(parseOnlyTo(undefined), undefined);
  assert.equal(parseOnlyTo("  "), undefined, "vazia = sem trava");
  assert.deepEqual([...parseOnlyTo("5579999151289, 79999151289,557999377530")], ["5579999151289", "5579999151289", "5579999377530"].filter((v, i, a) => a.indexOf(v) === i));
  const invalida = parseOnlyTo("999");
  assert.equal(invalida.size, 0);
  const novos = [contato("21801", { createdAt: "2026-11-18 09:00:00" })];
  const { run, enviados, cursor } = welcomeCenario(novos);
  cursor.value = 21800;
  const report = await run({ onlyTo: invalida });
  assert.equal(enviados.length, 0, "número digitado errado: ninguém recebe");
  assert.equal(report.stages.welcome.skipped.fora_do_teste, 1);
});

test("reenvio: solta a reserva do aviso que não chegou; entregue ou lido fica", async () => {
  const repository = new MemoryOutboundRepository();
  const entry = { kind: "welcome", refId: "45445", customerId: "45445", phone: "5579999151289", template: "bbnet_boas_vindas_cadastro_v1" };
  await repository.reserve(entry);
  await repository.finish(entry, "failed", "wamid.1", "Número sem WhatsApp");
  assert.equal(await repository.release("welcome", "45445", "45445"), true);
  assert.equal(await repository.reserve(entry), true, "a próxima rodada reserva de novo");
  await repository.finish(entry, "delivered", "wamid.2", null);
  assert.equal(await repository.release("welcome", "45445", "45445"), false, "entregue não reenvia");
  assert.equal((await repository.recent(5))[0].status, "delivered");
});

test("recibos: entrega e leitura não liberam outra pesquisa nem devolvem orçamento diário", async () => {
  for (const status of ["delivered", "read"]) {
    const { repository, enviados, provider, sender } = cenario();
    const ago = (m) => new Date(DIA.getTime() - m * 60_000).toISOString();
    const make = (id, closed, conversationId) => ({ id, closedAt: ago(closed), conversationId, protocol: `qa-${id}`, ixcCustomerId: null, reopened: false });
    const first = make("a", 50, "5511980000001");
    const run = (tickets, dailyCap = 900) => runAfterServiceSurvey({ provider, repository, send: sender, tickets, dryRun: false, maxSends: 10, dailyCap, correlationId: "fixture", now: () => DIA });
    assert.equal((await run([first])).sent, 1);
    const prior = repository.rows[0];
    prior.createdAt = ago(5);
    await repository.finish(prior, status, prior.externalMessageId, null);
    const repeat = await run([make("b", 50, first.conversationId)]);
    assert.equal(repeat.stages.after_service.skipped.pesquisa_recente, 1, status);
    assert.equal((await run([make("c", 50, "5511980000002")], 1)).stoppedBy, "daily_cap", status);
    assert.equal(enviados.length, 1, status);
  }
});

test("recibos: normalização preserva quem recebeu o aviso, inclusive leitura direta, sem repetir", async () => {
  const contacts = Object.fromEntries(["1","2","3","4","5"].map(id => [id, contato(id)]));
  const { repository, enviados, provider, sender } = cenario({ neighborhood: Object.values(contacts), contacts });
  const run = (incident) => runNetworkNotices({ provider, repository, send: sender, incidents: [incident], dryRun: false, maxSends: 100, dailyCap: 900, correlationId: "fixture", now: () => DIA });
  const outage = { id: "receipt-fixture", title: "QA", severity: "high", status: "investigating", city: "Itabaiana", neighborhood: "Centro", equipment: null, affectedCustomers: 0, startedAt: "2026-11-18T12:00:00Z", endedAt: null, kind: "outage", scheduledStart: null, scheduledEnd: null };
  await run(outage);
  const states = ["sent","delivered","read","pending","failed"];
  for (const [i, row] of repository.rows.entries()) await repository.finish(row, states[i], row.externalMessageId, null);
  const resolved = { ...outage, status: "resolved", endedAt: "2026-11-18T12:40:00Z" };
  await run(resolved);
  await run(resolved);
  assert.deepEqual(enviados.filter(item => item.name === TEMPLATES.outageEnd.name).map(item => item.to).sort(), ["1","2","3"].map(id => whatsappNumber("", contato(id).mobile)).sort());
});

test("piloto isolado: boas-vindas e pesquisa só chamam o transporte para o único telefone permitido", async () => {
  const allowed = "5511980000001";
  const other = "5511980000002";
  const onlyTo = new Set([allowed]);
  const since = new Date(DIA.getTime() - 60 * 60_000).toISOString();
  const welcome = welcomeCenario([
    contato("21801", { whatsapp: other, createdAt: "2026-11-18 09:00:00" }),
    contato("21802", { whatsapp: allowed, createdAt: "2026-11-18 09:00:00" }),
  ]);
  welcome.cursor.value = 21800;
  await welcome.run({ onlyTo });
  const survey = cenario();
  const tickets = [other, allowed].map((conversationId, i) => ({ id: `fixture-${i}`, conversationId, protocol: `qa-${i}`, closedAt: since, ixcCustomerId: null, reopened: false }));
  await runAfterServiceSurvey({ ...survey, send: survey.sender, tickets, onlyTo, dryRun: false, maxSends: 10, dailyCap: 900, correlationId: "fixture", now: () => DIA });
  assert.deepEqual([...welcome.enviados, ...survey.enviados].map(({ to, name }) => [to,name]), [[allowed,TEMPLATES.welcome.name],[allowed,TEMPLATES.afterService.name]]);
  assert.equal(welcome.repository.rows.length, 1);
  assert.equal(survey.repository.rows.length, 1);
});
