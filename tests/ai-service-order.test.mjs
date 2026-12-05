import test from "node:test";
import assert from "node:assert/strict";
import { AI_OS_SUBJECTS, aiServiceOrderSubject, openAiServiceOrder } from "../lib/platform/ai-service-order.ts";
import { MemoryIxcWriteOperationsRepository } from "../lib/platform/ixc-write-service.ts";
import { requestFooter } from "../lib/platform/triage-service.ts";
import { MemoryTechnicianRoutesRepository } from "../lib/platform/technician-routes-service.ts";
import { completionLimits, llmConfigFromEnv } from "../lib/agent/llm-classifier.ts";
import { copilotLlmConfigFromEnv } from "../lib/platform/copilot-service.ts";

/**
 * A IA abre a OS no IXC quando o atendimento técnico termina com o pedido pronto.
 * Assuntos do questionário de 18/11/2026: 14 sem internet, 116 lenta, 118 quedas, 49 roteador; setor 1.
 */

test("assunto da OS: sem internet, lenta, quedas e roteador; endereço e cancelamento não abrem OS", () => {
  assert.equal(aiServiceOrderSubject("technical_no_connection", "Sem internet desde 7h, luz LOS vermelha"), AI_OS_SUBJECTS.noConnection);
  assert.equal(aiServiceOrderSubject("technical_slow", "Lenta em todos os aparelhos; sinal fraco"), AI_OS_SUBJECTS.slow);
  assert.equal(aiServiceOrderSubject("technical_slow", "Internet cai e volta toda hora"), AI_OS_SUBJECTS.drops);
  assert.equal(aiServiceOrderSubject("technical_no_connection", "Quedas constantes à noite"), AI_OS_SUBJECTS.drops);
  assert.equal(aiServiceOrderSubject("technical_visit", "Roteador queimou, precisa trocar"), AI_OS_SUBJECTS.equipment);
  assert.equal(aiServiceOrderSubject("technical_visit", "Mudança de endereço para a Rua B"), undefined);
  assert.equal(aiServiceOrderSubject("cancellation_risk", "Quer cancelar, motivo preço"), undefined);
  assert.equal(aiServiceOrderSubject("sales_inquiry", "Cliente novo"), undefined);
});

const FORMATO = "#uf# #cidade# #cep# #bairro# - #endereco#, #numero#";
function provider({ openOrders = [], contracts = [{ id: "48882", status: "A", internetStatus: "A", trustUnlockActive: false }], activeComplete = true, logins = [{ id: "32844", online: false }], loginsComplete = true, readBack = true, loginFlag = "N", loads = {}, closedOrders = [], fiber = [], loginsByContract = {} } = {}) {
  return {
    getServiceDiagnosis: async () => ({ logins: [{ id: "32844", contractId: "48882", online: false }], contracts, openServiceOrders: openOrders, fiber }),
    listActiveContracts: async () => ({ ids: contracts.filter((c) => c.status === "A").map((c) => c.id), complete: activeComplete }),
    listContractLogins: async (_customerId, contractId) => ({ logins: loginsByContract[contractId] ?? logins, complete: loginsComplete }),
    reconcileServiceOrder: async (customerId, contractId, orderId) => { if (!readBack) throw new Error("IXC_OS_UNCONFIRMED"); return { id: orderId, customerId, contractId, status: closedOrders.includes(orderId) ? "F" : "A" }; },
    getServiceOrderAddressSources: async (_customerId, contractId = "48882") => ({
      customer: { id: "21857", endereco: "Rua do Cliente", numero: "1", bairro: "Centro", cep: "49500-000", cidade: "1771" },
      contract: { id: contractId, endereco: contractId === "48882" ? "Rua do Contrato" : `Rua ${contractId}`, numero: "2", bairro: "Bairro C", cep: "49500-222", cidade: "1771" },
      login: { id: "32844", endereco_padrao_cliente: loginFlag, endereco: "Rua do Login", numero: "7", bairro: "Bairro L", cep: "49500-111", cidade: "1771", latitude: "-10.7", longitude: "-37.4" },
    }),
    getCityAndState: async () => ({ name: "Campo do Brito", state: "SE" }),
    getOsSubjectConfig: async (id) => ({ id, addressOrigin: "L", addressFormat: FORMATO, loginRequired: ["9", "14", "49"].includes(id), active: true }),
    countOpenOrdersOfTechnician: async (id) => loads[id] ?? 0,
    getServiceOrderContract: async (customerId, contractId) => ({ id: contractId, customerId, status: "A" }),
    getCustomerRecord: async () => ({ id: "21857", filial_id: "1" }),
    listOsSubjects: async () => [{ id: "9" }, { id: "14" }, { id: "116" }, { id: "118" }, { id: "49" }],
    listSectors: async () => [{ id: "1" }],
  };
}
const INPUT = { customerId: "21857", ticketId: "t1", intent: "technical_no_connection", summary: "Sem internet desde 7h\nLuz LOS vermelha\nVisita à tarde\nCPF 529.982.247-25", protocol: "20261118000001" };

test("pedido técnico pronto: abre a OS com assunto, setor, login e a ficha — sem dado pessoal", async () => {
  const before = process.env.FEATURE_IXC_WRITE;
  process.env.FEATURE_IXC_WRITE = "true";
  try {
    const ledger = new MemoryIxcWriteOperationsRepository();
    const sent = [];
    const open = async (order) => { sent.push(order); return { raw: { type: "success", message: "Registro inserido com sucesso!", id: "301041" } }; };
    const result = await openAiServiceOrder({ enabled: true, provider: provider(), ledger, open, correlationId: "c1" }, INPUT);
    assert.deepEqual([result.status, result.orderId, result.vehicle], ["success", "301041", "carro"], "LOS vermelha: carro");
    assert.equal(sent[0].subjectId, "14");
    assert.equal(sent[0].sectorId, "1");
    assert.equal(sent[0].priority, "N");
    assert.equal(sent[0].loginId, "32844", "assunto 14 exige login");
    assert.equal(sent[0].branchId, "1");
    assert.match(sent[0].message, /Aberta pela IA do LZR HUB \(protocolo 20261118000001\)/);
    assert.match(sent[0].message, /Luz LOS vermelha/);
    assert.doesNotMatch(sent[0].message, /529\.982/, "a OS não leva CPF");
    // Webhook reentregue: a mesma chave não abre outra OS e devolve a mesma.
    const again = await openAiServiceOrder({ enabled: true, provider: provider(), ledger, open, correlationId: "c2" }, INPUT);
    assert.equal(sent.length, 1, "uma OS por atendimento");
    assert.equal(again.orderId, "301041");
  } finally {
    if (before === undefined) delete process.env.FEATURE_IXC_WRITE; else process.env.FEATURE_IXC_WRITE = before;
  }
});

test("já tem OS técnica aberta: a IA informa o número e não abre outra", async () => {
  let opened = 0;
  const result = await openAiServiceOrder({ enabled: true, provider: provider({ openOrders: [{ id: "555", status: "A", subjectId: "14" }] }), ledger: new MemoryIxcWriteOperationsRepository(), open: async () => { opened++; return { raw: {} }; }, correlationId: "c" }, INPUT);
  assert.deepEqual(result, { status: "existing", orderId: "555", detail: result.detail });
  assert.equal(opened, 0);
});

test("contrato ambíguo, flag desligada ou IXC fora: nada é aberto e a ficha fica para a equipe", async () => {
  const open = async () => { throw new Error("não devia chamar"); };
  const dois = provider({ contracts: [{ id: "1", status: "A" }, { id: "2", status: "A" }] });
  assert.equal((await openAiServiceOrder({ enabled: true, provider: dois, ledger: new MemoryIxcWriteOperationsRepository(), open, correlationId: "c" }, INPUT)).status, "blocked");
  assert.equal((await openAiServiceOrder({ enabled: false, provider: provider(), ledger: new MemoryIxcWriteOperationsRepository(), open, correlationId: "c" }, INPUT)).status, "skipped");
  const fora = { ...provider(), getServiceDiagnosis: async () => { throw new Error("IXC fora"); } };
  assert.equal((await openAiServiceOrder({ enabled: true, provider: fora, ledger: new MemoryIxcWriteOperationsRepository(), open, correlationId: "c" }, INPUT)).status, "failed");
  assert.equal(await openAiServiceOrder({ enabled: true, provider: provider(), ledger: new MemoryIxcWriteOperationsRepository(), open, correlationId: "c" }, { ...INPUT, intent: "cancellation_risk" }), undefined, "não é caso de OS");
});

test("IXC recusa (HTTP 200 com type error): bloqueado no ledger, sem afirmar OS ao cliente", async () => {
  const before = process.env.FEATURE_IXC_WRITE;
  process.env.FEATURE_IXC_WRITE = "true";
  try {
    const open = async () => { throw new Error("IXC_RECUSOU: Origem do endereço"); };
    const result = await openAiServiceOrder({ enabled: true, provider: provider(), ledger: new MemoryIxcWriteOperationsRepository(), open, correlationId: "c" }, INPUT);
    assert.equal(result.status, "unknown", "resultado incerto não vira OS nem libera nova tentativa");
    assert.equal("orderId" in result, false);
  } finally {
    if (before === undefined) delete process.env.FEATURE_IXC_WRITE; else process.env.FEATURE_IXC_WRITE = before;
  }
});

test("o que o cliente lê: OS aberta com número, OS já existente, ou pedido registrado", () => {
  const tarde = new Date("2026-11-18T17:00:00Z"); // quarta, 14h em Brasília
  assert.equal(requestFooter("P1", "tecnico", tarde, { id: "301041" }), "Prontinho, abri a ordem de serviço nº 301041 (protocolo P1)! 🙌 A equipe pode combinar os detalhes da visita com você por aqui.");
  assert.match(requestFooter("P1", "tecnico", tarde, { id: "555", existing: true }), /Você já tem uma ordem de serviço aberta, a nº 555/);
  assert.match(requestFooter("P1", "comercial", tarde), /Seu pedido ficou registrado no protocolo P1, e a equipe de comercial dá continuidade/);
});

test("classificador e copiloto só no ChatGPT quando há OPENAI_API_KEY", () => {
  const openai = llmConfigFromEnv({ FEATURE_LLM_INTENT: "true", OPENAI_API_KEY: "sk-x", GROQ_API_KEY: "gsk_y" });
  assert.deepEqual(openai, { apiKey: "sk-x", model: "gpt-5.4-mini", baseUrl: "https://api.openai.com/v1" });
  assert.equal(copilotLlmConfigFromEnv({ FEATURE_COPILOT_LLM: "true", OPENAI_API_KEY: "sk-x" }).baseUrl, "https://api.openai.com/v1");
  assert.equal(llmConfigFromEnv({ FEATURE_LLM_INTENT: "true" }), undefined, "sem chave não chama nada");
  // A família gpt-5 recusa temperature.
  assert.deepEqual(completionLimits("gpt-5.4-mini", 60, 0), { max_completion_tokens: 600, reasoning_effort: "none" });
  assert.deepEqual(completionLimits("gpt-4.1-mini", 60, 0), { temperature: 0, max_tokens: 60 });
});

/* ---------------- lições do SeeNet: lista incompleta, OS antiga de outro assunto, releitura ---------------- */

async function withWrite(fn) {
  const before = process.env.FEATURE_IXC_WRITE;
  process.env.FEATURE_IXC_WRITE = "true";
  try { return await fn(); } finally { if (before === undefined) delete process.env.FEATURE_IXC_WRITE; else process.env.FEATURE_IXC_WRITE = before; }
}
const opener = (sent) => async (order) => { sent.push(order); return { raw: { type: "success", message: "Registro inserido com sucesso!", id: "301399" } }; };

test("lista de contratos incompleta: não abre (o ativo pode estar fora da página)", async () => withWrite(async () => {
  const sent = [];
  const result = await openAiServiceOrder({ enabled: true, provider: provider({ activeComplete: false }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" }, INPUT);
  assert.equal(result.status, "blocked");
  assert.match(result.detail, /lista incompleta/);
  assert.equal(sent.length, 0);
}));

test("dois contratos ativos sem como saber qual e sem poder perguntar: não escolhe por palpite", async () => withWrite(async () => {
  const sent = [];
  const contracts = [{ id: "36058", status: "A" }, { id: "48901", status: "A" }];
  const result = await openAiServiceOrder({ enabled: true, provider: provider({ contracts }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" }, INPUT);
  assert.equal(result.status, "blocked");
  assert.match(result.detail, /2 contratos ativos e 2 conexões caídas/);
  assert.equal(sent.length, 0);
}));

test("casa e escritório: sem internet vai para o contrato cuja conexão caiu (Vinícius, 27/11)", async () => withWrite(async () => {
  const sent = [];
  const contracts = [{ id: "36058", status: "A" }, { id: "48901", status: "A" }];
  const loginsByContract = { "36058": [{ id: "500", online: true }], "48901": [{ id: "600", online: false }] };
  const result = await openAiServiceOrder({ enabled: true, provider: provider({ contracts, loginsByContract }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" }, INPUT);
  assert.equal(result.status, "success");
  assert.equal(sent[0].contractId, "48901", "o escritório funciona: a OS é da casa");
  assert.equal(sent[0].loginId, "600");
}));

test("dois contratos e a conexão não diz qual: pergunta o endereço; com a escolha, abre nele", async () => withWrite(async () => {
  const contracts = [{ id: "36058", status: "A" }, { id: "48901", status: "A" }];
  const deps = (sent) => ({ enabled: true, provider: provider({ contracts, loginFlag: "C" }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" });
  const sent = [];
  const ask = await openAiServiceOrder(deps(sent), { ...INPUT, allowChoice: true });
  assert.equal(ask.status, "choose");
  assert.deepEqual(ask.options, [{ contractId: "36058", label: "Rua 36058, 2 - Bairro C" }, { contractId: "48901", label: "Rua 48901, 2 - Bairro C" }]);
  assert.equal(sent.length, 0);
  const lenta = await openAiServiceOrder(deps(sent), { ...INPUT, intent: "technical_slow", summary: "Internet lenta", ticketId: "t-lenta", allowChoice: true });
  assert.equal(lenta.status, "choose", "lentidão não aparece no login: pergunta mesmo com uma conexão caída só");
  const escolhido = await openAiServiceOrder(deps(sent), { ...INPUT, contractId: "48901", ticketId: "t-escolha" });
  assert.equal(escolhido.status, "success");
  assert.equal(sent[0].contractId, "48901");
  const inativo = await openAiServiceOrder(deps(sent), { ...INPUT, contractId: "99999", ticketId: "t-inativo" });
  assert.equal(inativo.status, "blocked");
}));

test("vários logins no contrato: sem internet usa o único que caiu; sem um claro, não abre o assunto que exige login", async () => withWrite(async () => {
  const sent = [];
  const umOnline = [{ id: "41895", online: true }, { id: "39938", online: false }];
  const ok = await openAiServiceOrder({ enabled: true, provider: provider({ logins: umOnline }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" }, INPUT);
  assert.equal(ok.status, "success");
  assert.equal(sent[0].loginId, "39938", "o login sem conexão é o do problema");
  const ambiguos = [{ id: "41895", online: true }, { id: "42926", online: true }];
  const blocked = await openAiServiceOrder({ enabled: true, provider: provider({ logins: ambiguos }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" }, { ...INPUT, ticketId: "t-amb" });
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.detail, /Login do contrato/);
}));

test("OS antiga de outro assunto não bloqueia; OS técnica aberta sim", async () => withWrite(async () => {
  const sent = [];
  const antigas = [{ id: "209169", status: "A", subjectId: "90" }, { id: "188248", status: "A", subjectId: "33" }];
  const abre = await openAiServiceOrder({ enabled: true, provider: provider({ openOrders: antigas }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" }, INPUT);
  assert.equal(abre.status, "success", "cobrança/retirada antigas não são o chamado deste problema");
  const tecnica = [{ id: "300001", status: "AG", subjectId: "118" }];
  const ja = await openAiServiceOrder({ enabled: true, provider: provider({ openOrders: tecnica }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" }, { ...INPUT, ticketId: "t2" });
  assert.deepEqual([ja.status, ja.orderId], ["existing", "300001"]);
}));

test("sem releitura confirmada, não diz ao cliente que abriu", async () => withWrite(async () => {
  const sent = [];
  const result = await openAiServiceOrder({ enabled: true, provider: provider({ readBack: false }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" }, INPUT);
  assert.equal(sent.length, 1, "a escrita aconteceu");
  assert.equal(result.status, "unknown");
  assert.match(result.detail, /não foi confirmada na releitura/);
}));

/* ---------------- OS igual à de atendente: assunto do veículo, endereço, técnico, horário, protocolo ---------------- */

const ROTAS = () => new MemoryTechnicianRoutesRepository([
  { cityId: "1771", cityName: "Campo do Brito", vehicle: "moto", technicianId: "43", technicianName: "Moto A", active: true },
  { cityId: "1771", cityName: "Campo do Brito", vehicle: "moto", technicianId: "49", technicianName: "Moto B", active: true },
  { cityId: "1771", cityName: "Campo do Brito", vehicle: "carro", technicianId: "6", technicianName: "Carro A", active: true },
]);
const SEG = () => new Date("2026-11-23T15:00:00Z");
const DENTRO = { ...INPUT, summary: "Sem internet desde ontem\nPrecisa subir em poste ou telhado: não\nRoteador travado\nMelhor período: manhã" };

test("dentro de casa: assunto 9 (moto), técnico moto com menos OS, endereço do login, horário e protocolo", async () => withWrite(async () => {
  const sent = [];
  const routes = ROTAS();
  const result = await openAiServiceOrder({ enabled: true, provider: provider({ loads: { 43: 3, 49: 1 } }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), routes, now: SEG, correlationId: "c" }, DENTRO);
  assert.equal(result.status, "success");
  assert.equal(sent[0].subjectId, "9", "SEM FUNCIONAR/TÉC. MOTO");
  assert.equal(sent[0].technicianId, "49", "o de menos OS aberta");
  assert.equal(result.technicianName, "Moto B", "o nome do técnico vai no aviso aos gerentes");
  assert.equal(result.cityName, "Campo do Brito");
  assert.equal(sent[0].bestTime, "M");
  assert.equal(sent[0].protocol, "20261118000001");
  assert.equal(sent[0].address.text, "SE Campo do Brito 49500-111 Bairro L - Rua do Login, 7");
  assert.equal(sent[0].address.cityId, "1771");
  assert.match(sent[0].message, /Equipe indicada: moto/);
  assert.equal(await routes.lastAssigned("1771", "moto"), "49", "guardado para alternar");
}));

test("fio caído: assunto 14 (carro) e técnico de carro", async () => withWrite(async () => {
  const sent = [];
  const fio = { ...INPUT, summary: "Sem internet\nO fio caiu do poste\nPrecisa subir em poste ou telhado: sim" };
  const result = await openAiServiceOrder({ enabled: true, provider: provider(), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), routes: ROTAS(), now: SEG, correlationId: "c" }, fio);
  assert.equal(result.status, "success");
  assert.equal(sent[0].subjectId, "14");
  assert.equal(sent[0].technicianId, "6");
  assert.equal(result.vehicle, "carro");
}));

test("empate alterna entre os técnicos", async () => withWrite(async () => {
  const routes = ROTAS();
  const first = [], second = [];
  await openAiServiceOrder({ enabled: true, provider: provider(), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(first), routes, now: SEG, correlationId: "c" }, { ...DENTRO, customerId: "21857", ticketId: "a" });
  await openAiServiceOrder({ enabled: true, provider: provider(), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(second), routes, now: SEG, correlationId: "c" }, { ...DENTRO, ticketId: "b" });
  assert.deepEqual([first[0].technicianId, second[0].technicianId], ["43", "49"]);
}));

test("login S: o endereço vem do cadastro do cliente, não do login", async () => withWrite(async () => {
  const sent = [];
  await openAiServiceOrder({ enabled: true, provider: provider({ loginFlag: "S" }), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), routes: ROTAS(), now: SEG, correlationId: "c" }, DENTRO);
  assert.equal(sent[0].address.text, "SE Campo do Brito 49500-000 Centro - Rua do Cliente, 1");
}));

test("cidade sem rota: a OS sai completa, mas sem técnico — o setor distribui", async () => withWrite(async () => {
  const sent = [];
  const result = await openAiServiceOrder({ enabled: true, provider: provider(), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), routes: new MemoryTechnicianRoutesRepository([]), now: SEG, correlationId: "c" }, DENTRO);
  assert.equal(result.status, "success");
  assert.equal(sent[0].technicianId, undefined);
  assert.match(sent[0].message, /sem técnico definido: o setor distribui/);
  assert.ok(sent[0].address.text, "endereço continua indo");
}));

test("reserva cliente+assunto: OS anterior fechada no IXC libera; aberta mantém o bloqueio", async () => withWrite(async () => {
  const ledger = new MemoryIxcWriteOperationsRepository();
  const sent = [];
  const first = await openAiServiceOrder({ enabled: true, provider: provider(), ledger, open: opener(sent), routes: ROTAS(), now: SEG, correlationId: "c" }, { ...DENTRO, ticketId: "antigo" });
  assert.equal(first.status, "success");
  // Mesma OS ainda aberta no IXC: o escopo não cai.
  const blocked = await openAiServiceOrder({ enabled: true, provider: provider(), ledger, open: opener(sent), routes: ROTAS(), now: SEG, correlationId: "c" }, { ...DENTRO, ticketId: "novo-1" });
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.detail, /Já existe tentativa reservada/);
  // A OS anterior foi fechada (F): a reserva é aposentada com rastro e a nova OS sai.
  const reopened = await openAiServiceOrder({ enabled: true, provider: provider({ closedOrders: ["301399"] }), ledger, open: opener(sent), routes: ROTAS(), now: SEG, correlationId: "c" }, { ...DENTRO, ticketId: "novo-2" });
  assert.equal(reopened.status, "success");
  const retired = ledger.rows.filter((row) => row.operation === "service_order.scope" && /:encerrada:/.test(row.idempotencyKey));
  assert.equal(retired.length, 1, "a reserva antiga continua no ledger, renomeada");
  assert.match(retired[0].detail, /o IXC confirmou a OS anterior fechada/);
}));

test("visita técnica e chamado técnico também viram OS, com o assunto tirado da ficha (conversa de 27/11)", () => {
  const ficha = "Assunto: falta de internet / visita técnica\nO cliente relatou que não tem internet mesmo após reiniciar os equipamentos.\nJá foi tentado: reinício da caixinha da internet e do roteador.\nDados coletados: período manhã; há adulto no local; precisa subir em poste ou telhado: não sei.";
  assert.equal(aiServiceOrderSubject("technical_visit", ficha), AI_OS_SUBJECTS.noConnection, "em 27/11 esta ficha não abriu OS nenhuma");
  assert.equal(aiServiceOrderSubject("technical_ticket", ficha), AI_OS_SUBJECTS.noConnection);
  assert.equal(aiServiceOrderSubject("technical_visit", "Pediu visita: internet muito lenta à noite"), AI_OS_SUBJECTS.slow);
  assert.equal(aiServiceOrderSubject("technical_ticket", "A internet cai toda hora"), AI_OS_SUBJECTS.drops);
  assert.equal(aiServiceOrderSubject("technical_visit", "Quer mudar o roteador de lugar"), AI_OS_SUBJECTS.equipment);
  assert.equal(aiServiceOrderSubject("technical_visit", "Pediu visita técnica, não soube explicar"), AI_OS_SUBJECTS.noConnection);
  assert.equal(aiServiceOrderSubject("technical_visit", "Internet parou depois que reiniciei o roteador"), AI_OS_SUBJECTS.noConnection, "\"parou\" é a internet, não troca de roteador");
});

test("pedido técnico sem OS automática deixa o motivo na ficha", async () => {
  const result = await openAiServiceOrder({ enabled: true, provider: provider(), ledger: new MemoryIxcWriteOperationsRepository(), open: async () => ({ raw: {} }), correlationId: "c" },
    { customerId: "21857", ticketId: "t", intent: "technical_visit", summary: "Mudança de endereço para a Rua B", protocol: null });
  assert.equal(result?.status, "skipped");
  assert.match(result.detail, /mudança de endereço/);
});

test("Meta: com dois contratos a visita exige endereço, e o pin aparece exclusivamente no corpo da OS", async () => withWrite(async () => {
  const { visitAddressCandidate } = await import("../lib/platform/visit-address-shared.ts");
  const sent = [];
  const contracts = ["36058", "48901"].map(id => ({ id, status: "A", internetStatus: "A", trustUnlockActive: false }));
  const p = provider({ contracts, loginsByContract: { "36058": [{ id: "500", online: true }], "48901": [{ id: "600", online: false }] } });
  p.reconcileServiceOrder = async (customerId, contractId, orderId) => ({
    id: orderId, customerId, contractId, status: "A", latitude: -10.7001, longitude: -37.4001,
  });
  const source = { customer: {}, contract: {}, login: { id: "600", id_contrato: "48901", endereco: "Rua Teste",
    numero: "80", latitude: "-10.7", longitude: "-37.4", cidade: "1771", bairro: "Centro", referencia: "Ao lado da escola" } };
  p.getServiceOrderAddressSources = async () => source;
  p.getServiceDiagnosis = async () => ({ logins: [{ id: "600", contractId: "48901", online: false }], contracts, openServiceOrders: [] });
  const deps = { enabled: true, requireVisitAddress: true, provider: p, ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" };
  const unconfirmed = await openAiServiceOrder(deps, INPUT);
  assert.equal(unconfirmed.status, "blocked");
  const proof = visitAddressCandidate("48901", "600", source);
  const pin = { latitude: -10.7001, longitude: -37.4001 };
  const qualified = { ...INPUT, contractId: "48901", verifiedNoConnection: true, visitAddressProof: { ...proof, pin, reference: "Perto da igreja" } };
  assert.equal((await openAiServiceOrder(deps, { ...qualified, visitAddressProof: { ...proof, addressKey: "old" } })).status, "blocked");
  assert.equal((await openAiServiceOrder(deps, { ...qualified, visitAddressProof: { ...proof, pin: { latitude: -12, longitude: -37 } } })).status, "blocked");
  assert.equal(sent.length, 0);
  const result = await openAiServiceOrder(deps, qualified);
  assert.equal(result.status, "success");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].contractId, "48901");
  assert.equal(sent[0].loginId, "600");
  assert.equal(sent[0].address.latitude, String(pin.latitude));
  assert.equal(sent[0].address.longitude, String(pin.longitude));
  assert.equal(sent[0].address.reference, "Perto da igreja | Cadastro: Ao lado da escola");
  assert.equal(source.login.referencia, "Ao lado da escola");
  assert.doesNotMatch(sent[0].message, /10.7001|37.4001/);
  p.reconcileServiceOrder = async (customerId, contractId, orderId) => ({
    id: orderId, customerId, contractId, status: "A", latitude: -10.7, longitude: -37.4,
  });
  const notSaved = await openAiServiceOrder({ ...deps, ledger: new MemoryIxcWriteOperationsRepository() }, qualified);
  assert.equal(notSaved.status, "unknown", "IXC criar a OS não prova que manteve o pin");
  assert.match(notSaved.detail, /não reabrir/);
  assert.equal(source.login.latitude, "-10.7", "o cadastro nunca foi modificado");
}));

// Vinícius (01/12): a localização que o cliente manda pelo WhatsApp vai SÓ para a OS — coordenadas e link do mapa.
test("localização do cliente: a OS sai com as coordenadas do pin e o link do mapa", async () => withWrite(async () => {
  const sent = [];
  const result = await openAiServiceOrder({ enabled: true, provider: provider(), ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c" },
    { ...INPUT, ticketId: "t-pin", location: { latitude: -10.6834, longitude: -37.4251 } });
  assert.equal(result.status, "success");
  assert.match(sent[0].message, /Localização enviada pelo cliente no WhatsApp: https:\/\/maps\.google\.com\/\?q=-10\.6834,-37\.4251/);
  if (sent[0].address) { assert.equal(sent[0].address.latitude, "-10.6834"); assert.equal(sent[0].address.longitude, "-37.4251"); }
}));

test("Meta: antes de gravar confere o login e a hora da leitura, não só o pedido do modelo", async () => withWrite(async () => {
  const now = new Date("2026-12-03T13:50:00Z");
  const sent = [];
  const p = provider();
  const original = await p.getServiceDiagnosis();
  original.logins[0].lastDisconnectedAt = "2026-12-03 10:46:00";
  let row = { loginId: "32844", rxDbm: null, txDbm: null, explicitNoSignal: true, readAt: "2026-12-03 10:45:00" };
  p.getServiceDiagnosis = async () => ({ ...original, fiber: [row] });
  const deps = { enabled: true, requireCurrentOpticalEvidence: true, provider: p, ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "qa", now: () => now };
  assert.equal((await openAiServiceOrder(deps, INPUT)).status, "blocked");
  row = { ...row, loginId: "44444", readAt: "2026-12-03 10:49:00" };
  assert.equal((await openAiServiceOrder(deps, INPUT)).status, "blocked");
  assert.equal(sent.length, 0);
  row = { ...row, loginId: "32844" };
  assert.equal((await openAiServiceOrder(deps, INPUT)).status, "success");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].loginId, "32844");
}));

test("Meta: reutiliza ordem vinculada, ignora a de outro contrato e segura vínculo desconhecido", async () => withWrite(async () => {
  const now = new Date("2026-12-03T13:50:00Z");
  const sent = [];
  const p = provider();
  const data = await p.getServiceDiagnosis();
  data.logins[0].lastDisconnectedAt = "2026-12-03 10:46:00";
  data.fiber = [{ loginId: "32844", rxDbm: null, txDbm: null, explicitNoSignal: true, readAt: "2026-12-03 10:49:00" }];
  p.getServiceDiagnosis = async () => data;
  p.reconcileServiceOrder = async (customerId, contractId, id) => {
    if (id === "77777" && !data.openServiceOrders[0]?.contractId) throw new Error("não confirmou");
    return { id, customerId, contractId, status: "A" };
  };
  const deps = { enabled: true, requireCurrentOpticalEvidence: true, provider: p, ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "qa", now: () => now };
  const order = { id: "77777", status: "A", subjectId: "14" };
  data.openServiceOrders = [{ ...order, contractId: "48882" }];
  assert.equal((await openAiServiceOrder(deps, INPUT)).status, "existing");
  data.openServiceOrders = [order];
  assert.equal((await openAiServiceOrder(deps, INPUT)).status, "blocked");
  assert.equal(sent.length, 0);
  data.openServiceOrders = [{ ...order, contractId: "77778" }];
  assert.equal((await openAiServiceOrder(deps, INPUT)).status, "success");
  assert.equal(sent.length, 1);
}));

test("a reserva antiga bloqueia outro endereço do mesmo assunto sem reaproveitar sua O.S.; só abre após baixa confirmada", async () => withWrite(async () => {
  const ledger = new MemoryIxcWriteOperationsRepository();
  const contracts = ["36058", "48901"].map(id => ({ id, status: "A" }));
  const loginsByContract = { "36058": [{ id: "500", online: false }], "48901": [{ id: "600", online: false }] };
  const closedOrders = [];
  const p = provider({ contracts, loginsByContract, closedOrders });
  const reconciled = [];
  const reconcile = p.reconcileServiceOrder;
  p.reconcileServiceOrder = async (...args) => {
    reconciled.push(args.slice(0, 3));
    return reconcile(...args);
  };
  const writes = [];
  const deps = { enabled: true, provider: p, ledger, correlationId: "qa", open: async order => {
    writes.push(order);
    return { raw: { id: writes.length === 1 ? "301399" : "301400" } };
  } };
  const a = { ...INPUT, ticketId: "primeiro", contractId: "36058" };
  const b = { ...INPUT, ticketId: "outro", contractId: "48901" };
  assert.equal((await openAiServiceOrder(deps, a)).orderId, "301399");
  assert.equal((await openAiServiceOrder(deps, a)).orderId, "301399");
  assert.equal((await openAiServiceOrder(deps, { ...a, ticketId: "mesmo-contrato" })).status, "blocked");
  const reservation = await openAiServiceOrder(deps, b);
  assert.equal(reservation.status, "blocked");
  assert.equal(reservation.orderId, undefined, "a ordem do endereço A não cobre B");
  assert.match(reservation.detail, /Já existe tentativa reservada/);
  assert.deepEqual(writes.map(order => [order.contractId, order.loginId]), [["36058", "500"]]);

  const scope = ledger.rows.find(row => row.operation === "service_order.scope");
  const saved = scope.detail;
  scope.detail = JSON.stringify({ serviceOrderId: "301399" }); // legado sem vínculo auditável
  closedOrders.push("301399");
  const readsBefore = reconciled.length;
  const legacy = await openAiServiceOrder(deps, { ...b, ticketId: "legado" });
  assert.equal(legacy.status, "blocked");
  assert.equal(legacy.orderId, undefined);
  assert.equal(reconciled.length, readsBefore, "não reconcilia assumindo o contrato do legado");
  assert.equal(writes.length, 1);
  scope.detail = saved;

  assert.equal((await openAiServiceOrder(deps, b)).status, "blocked", "replay não converte recusa em escrita");
  assert.equal((await openAiServiceOrder(deps, { ...b, ticketId: "novo-episodio" })).orderId, "301400");
  assert.deepEqual(writes.map(order => [order.contractId, order.loginId]), [["36058", "500"], ["48901", "600"]]);
  assert.deepEqual(reconciled.slice(-2), [["21857", "36058", "301399"], ["21857", "48901", "301400"]]);
}));

test("dois endereços: a escrita reconsulta apenas o login confirmado e exige login, endereço e período na releitura", async () => withWrite(async () => {
  const { visitAddressCandidate } = await import("../lib/platform/visit-address-shared.ts");
  const now = new Date("2026-12-03T13:50:00Z");
  const contracts = ["36058", "48901"].map(id => ({ id, status: "A", internetStatus: "A", trustUnlockActive: false }));
  const p = provider({ contracts, loginsByContract: { "36058": [{ id: "500", online: true }], "48901": [{ id: "600", online: false }] } });
  const sources = { customer: {}, contract: { endereco: "Rua Comercial", numero: "25", cidade: "1771" },
    login: { id: "600", id_contrato: "48901", endereco_padrao_cliente: "N", endereco: "Rua Exemplo",
      numero: "80", cidade: "1771", bairro: "Centro" } };
  p.getServiceOrderAddressSources = async () => sources;
  let mode = "stale", reads = [];
  p.getServiceDiagnosis = async (_customer, _corr, selectedLogin) => {
    reads.push(selectedLogin);
    return { contracts, logins: [{ id: "500", contractId: "36058", online: true }, { id: "600", contractId: "48901", online: false, lastDisconnectedAt: "2026-12-03 10:46:00" }],
      openServiceOrders: [{ id: "301111", contractId: "36058", status: "A", subjectId: "14" }],
      fiber: [
        { loginId: "500", rxDbm: -19, txDbm: null, readAt: "2026-12-03 10:49:00" },
        ...(mode === "wrong" ? [] : [{ loginId: "600", rxDbm: null, txDbm: null, explicitNoSignal: true,
          readAt: mode === "stale" ? "2026-12-03 10:39:00" : "2026-12-03 10:49:00" }]),
      ] };
  };
  const sent = [];
  p.reconcileServiceOrder = async (customerId, contractId, id) => {
    const order = sent.at(-1);
    return { id, customerId, contractId, status: "A", loginId: mode === "bad-login" ? "500" : "600",
      // Alguns assuntos podem recalcular o destino: o ID continua certo, mas o endereço escrito volta diferente.
      addressText: mode === "bad-address" ? "SE Campo do Brito - Rua Comercial, 25" : order.address.text,
      bestTime: mode === "bad-period" ? "M" : order.bestTime };
  };
  const input = { ...INPUT, contractId: "48901", verifiedNoConnection: true,
    visitAddressProof: visitAddressCandidate("48901", "600", sources) };
  for (const variant of ["stale", "wrong", "bad-login", "bad-address", "bad-period", "ok"]) {
    mode = variant;
    const result = await openAiServiceOrder({ enabled: true, requireVisitAddress: true, requireCurrentOpticalEvidence: true,
      provider: p, ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c", now: () => now }, input);
    assert.equal(result.status, ["stale", "wrong"].includes(variant) ? "blocked" : variant === "ok" ? "success" : "unknown", variant);
    if (["stale", "wrong"].includes(variant)) assert.equal(sent.length, 0);
    if (variant !== "ok") assert.equal(result.orderId, undefined, variant);
  }
  assert.deepEqual(reads, Array(6).fill("600"));
  assert.deepEqual(sent.map(o => [o.contractId, o.loginId, o.bestTime]), Array.from({length: 4}, () => ["48901","600","T"]));
  assert.ok(sent.every(o => /Rua Exemplo, 80/i.test(o.address.text)));
  mode = "bad-address";
  const deps = { enabled: true, requireVisitAddress: true, requireCurrentOpticalEvidence: true, provider: p,
    ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "c", now: () => now };
  assert.equal((await openAiServiceOrder(deps, input)).status, "unknown");
  const writes = sent.length;
  assert.notEqual((await openAiServiceOrder(deps, input)).status, "success");
  assert.equal(sent.length, writes, "a divergência após escrita nunca autoriza reentregar a ordem");
}));

// Bancada de 05/12: o login caiu por Lost-Carrier e o IXC não tinha leitura óptica dele. A OS era recusada com
// "Não confirmei leitura óptica atual"; a perda de portadora do login certo, ainda fora, é evidência suficiente — e só ela.
test("Meta: perda de portadora do login certo, sem leitura óptica, libera a OS; outro motivo, login errado ou queda antiga não", async () => withWrite(async () => {
  const now = new Date("2026-12-03T13:50:00Z");
  const sent = [];
  const p = provider();
  const original = await p.getServiceDiagnosis();
  let login = { ...original.logins[0], online: false, lastDisconnectedAt: "2026-12-03 10:46:00", disconnectReason: "Lost-Carrier" };
  let fiber = [];
  p.getServiceDiagnosis = async () => ({ ...original, logins: [login], fiber });
  const deps = { enabled: true, requireCurrentOpticalEvidence: true, provider: p, ledger: new MemoryIxcWriteOperationsRepository(), open: opener(sent), correlationId: "qa", now: () => now };

  for (const bad of [{ disconnectReason: "User-Request" }, { disconnectReason: "" }, { lastDisconnectedAt: "2026-12-01 10:46:00" }, { online: true }]) {
    login = { ...original.logins[0], online: false, lastDisconnectedAt: "2026-12-03 10:46:00", disconnectReason: "Lost-Carrier", ...bad };
    const refused = await openAiServiceOrder(deps, INPUT);
    assert.equal(refused.status, "blocked", JSON.stringify(bad));
    assert.match(refused.detail, /leitura óptica atual/);
  }
  assert.equal(sent.length, 0);

  login = { ...original.logins[0], online: false, lastDisconnectedAt: "2026-12-03 10:46:00", disconnectReason: "Lost-Carrier" };
  const ok = await openAiServiceOrder(deps, INPUT);
  assert.equal(ok.status, "success", ok.detail);
  assert.equal(sent.length, 1, "uma única OS");
  assert.equal(sent[0].loginId, "32844");
}));
