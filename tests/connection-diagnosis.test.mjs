import test from "node:test";
import assert from "node:assert/strict";
import { diagnoseConnection, signalLevel } from "../lib/platform/connection-diagnosis-shared.ts";
import { MemoryTicketRepository, diagnoseTicket, ixcDiagnose, openOrContinueTicket } from "../lib/platform/triage-service.ts";
import { IxcReadonlyProvider } from "../lib/integrations/ixc/readonly-provider.ts";

/**
 * O diagnóstico de "sem internet" que os bots de provedor fazem antes de abrir
 * chamado. Os dados de entrada imitam o cadastro de teste real (login offline,
 * contrato ativo, sem OS) e as variações que mudam o próximo passo.
 */

const contrato = (over = {}) => ({ id: "104", status: "A", internetStatus: "A", trustUnlockActive: false, ...over });
const login = (over = {}) => ({ id: "103", contractId: "104", online: false, lastConnectedAt: "2026-10-12 11:45:21", lastDisconnectedAt: "2026-10-13 10:48:39", neighborhood: "Centro", ...over });
const entrada = (over = {}) => ({ logins: [login()], contracts: [contrato()], openServiceOrders: [], ...over });

/* ---------------------------------------------------------- regras --- */

test("offline com contrato ativo: reinício guiado e, se não voltar, OS", () => {
  const d = diagnoseConnection(entrada(), []);
  assert.equal(d.verdict, "offline");
  assert.match(d.facts.join(" "), /desconectado desde 13\/10\/2026 10:48/);
  assert.match(d.next, /reinício/);
  assert.equal(d.trustUnlockEligible, false);
});

test("bloqueio por atraso vai para o financeiro e pode receber desbloqueio de confiança", () => {
  for (const code of ["CA", "FA"]) {
    const d = diagnoseConnection(entrada({ contracts: [contrato({ internetStatus: code })] }), []);
    assert.equal(d.verdict, "blocked", code);
    assert.equal(d.trustUnlockEligible, true, code);
    assert.match(d.next, /desbloqueio de confiança/);
  }
});

test("bloqueio manual não é desbloqueio de confiança, nem quem já está em desbloqueio", () => {
  assert.equal(diagnoseConnection(entrada({ contracts: [contrato({ internetStatus: "CM" })] }), []).trustUnlockEligible, false);
  const emDesbloqueio = diagnoseConnection(entrada({ contracts: [contrato({ internetStatus: "CA", trustUnlockActive: true })] }), []);
  assert.equal(emDesbloqueio.trustUnlockEligible, false);
  assert.match(emDesbloqueio.facts.join(" "), /em desbloqueio de confiança/);
});

test("massiva registrada no bairro do login: avisar, não abrir OS individual", () => {
  const massiva = { title: "Rompimento de fibra", city: "Itabaiana", neighborhood: "CENTRO", startedAt: "2026-10-13T09:00:00Z" };
  const d = diagnoseConnection(entrada(), [massiva]);
  assert.deepEqual(d.incident, massiva);
  assert.match(d.next, /massiva/);
  assert.equal(diagnoseConnection(entrada(), [{ ...massiva, neighborhood: "Bairro Novo" }]).incident, null, "massiva de outro bairro não conta");
});

test("já existe OS aberta: acompanhar, não abrir outra", () => {
  const d = diagnoseConnection(entrada({ openServiceOrders: [{ id: "102", status: "A", openedAt: "2026-10-12 08:00:00" }] }), []);
  assert.equal(d.openServiceOrderId, "102");
  assert.match(d.next, /OS 102 já aberta/);
});

test("online: sessão conectada não comprova internet funcionando nos aparelhos", () => {
  const d = diagnoseConnection(entrada({ logins: [login({ online: true })] }), []);
  assert.equal(d.verdict, "online");
  assert.match(d.next, /sessão aparece conectada.*não confirma que a internet funciona/);
});

test("código desconhecido aparece como código, não como palpite; sem dado, inconclusivo", () => {
  assert.match(diagnoseConnection(entrada({ contracts: [contrato({ internetStatus: "ZZ" })] }), []).facts[0], /código ZZ/);
  const vazio = diagnoseConnection({ logins: [], contracts: [], openServiceOrders: [] }, []);
  assert.equal(vazio.verdict, "unknown");
  assert.match(vazio.next, /atendente precisa verificar/);
});

/* ------------------------------------------------- no atendimento --- */

async function atendimento(over = {}) {
  const tickets = new MemoryTicketRepository();
  const { ticket } = await openOrContinueTicket(tickets, { channel: "n8n-whatsapp", conversationId: "105" });
  const pronto = { ...ticket, identification: "identified", ixcCustomerId: "101", ...over };
  await tickets.update(ticket.id, pronto);
  return { tickets, ticket: pronto };
}

test("o diagnóstico roda uma vez, só em assunto técnico e só com o cliente identificado", async () => {
  let chamadas = 0;
  const diagnose = async () => { chamadas++; return diagnoseConnection(entrada(), []); };

  const { tickets, ticket } = await atendimento();
  assert.equal(await diagnoseTicket(tickets, ticket, "financial_invoice", diagnose), undefined, "fatura não pede diagnóstico de conexão");
  const feito = await diagnoseTicket(tickets, ticket, "technical_no_connection", diagnose);
  assert.equal(feito.verdict, "offline");
  assert.equal(tickets.tickets[0].diagnosis.verdict, "offline", "fica gravado no atendimento");
  assert.equal(await diagnoseTicket(tickets, tickets.tickets[0], "technical_slow", diagnose), undefined, "não refaz: o IXC tem limite por minuto");

  const anonimo = await atendimento({ identification: "not_found", ixcCustomerId: null });
  assert.equal(await diagnoseTicket(anonimo.tickets, anonimo.ticket, "technical_no_connection", diagnose), undefined, "sem saber quem é, não há contrato para olhar");
  assert.equal(chamadas, 1);
});

test("IXC lento ou fora do ar deixa o atendimento sem diagnóstico, sem prender o webhook", async () => {
  const { tickets, ticket } = await atendimento();
  const lento = () => new Promise(() => {});
  assert.equal(await diagnoseTicket(tickets, ticket, "technical_no_connection", lento, 20), undefined);
  assert.equal(await diagnoseTicket(tickets, ticket, "technical_no_connection", async () => { throw new Error("IXC fora"); }), undefined);
  assert.equal(tickets.tickets[0].diagnosis, null);
});

test("a leitura do IXC usa cinco consultas (com o sinal da fibra e o cadastro, só para saber se tem coordenadas) e não expõe senha, IP nem MAC", async () => {
  const pedidos = [];
  const registros = {
    radusuarios: [{ id: "103", id_cliente: "101", id_contrato: "104", online: "N", ultima_conexao_inicial: "2026-10-12 11:45:21", ultima_conexao_final: "2026-10-13 10:48:39", bairro: "Centro", senha: "REDACTION-SENTINEL-A", ip: "FICTITIOUS-NETWORK-MARKER", mac: "FICTITIOUS-SESSION-MARKER" }],
    cliente_contrato: [{ id: "104", id_cliente: "101", status: "A", status_internet: "A", desbloqueio_confianca_ativo: "N" }],
    su_oss_chamado: [{ id: "1", id_cliente: "101", status: "F", data_abertura: "2026-01-01 08:00:00" }, { id: "2", id_cliente: "101", status: "A", id_assunto: "15", data_abertura: "0000-00-00 00:00:00" }],
    radpop_radio_cliente_fibra: [{ id: "77", id_login: "103", sinal_rx: "-30.96", sinal_tx: "2.10", data_sinal: "2026-11-18 08:54:03", mac: "FICTITIOUS-DEVICE-MARKER", ip_gerencia: "FICTITIOUS-MANAGEMENT-MARKER", senha_onu_cliente: "REDACTION-SENTINEL-B" }],
  };
  const fetcher = async (url) => { const resource = String(url).split("/").at(-1); pedidos.push(resource); return Response.json({ registros: registros[resource] ?? [] }); };
  const provider = new IxcReadonlyProvider({ baseUrl: "https://ixc.invalid", token: "fixture-only", allowedCustomerIds: ["101"], fetcher });
  const dados = await provider.getServiceDiagnosis("101", "corr-1");
  assert.deepEqual(pedidos.sort(), ["cliente", "cliente_contrato", "radpop_radio_cliente_fibra", "radusuarios", "su_oss_chamado"]);
  assert.deepEqual(dados.fiber, [{ loginId: "103", rxDbm: -30.96, txDbm: 2.1, readAt: "2026-11-18 08:54:03" }]);
  assert.equal(dados.logins[0].online, false);
  assert.equal(dados.logins[0].neighborhood, "Centro");
  assert.doesNotMatch(JSON.stringify(dados), /REDACTION-SENTINEL|FICTITIOUS-/);
  assert.deepEqual(dados.openServiceOrders.map((o) => o.id), ["2"], "OS finalizada não é OS aberta");
  assert.equal(dados.openServiceOrders[0].openedAt, undefined, "data zerada do IXC é ausência de data");

  const massivas = { list: async () => [{ title: "Queda", city: "Itabaiana", neighborhood: "Centro", startedAt: "2026-10-13T09:00:00Z", status: "investigating" }, { title: "Antiga", city: "X", neighborhood: "Centro", startedAt: "2026-01-01T00:00:00Z", status: "resolved" }] };
  const diagnostico = await ixcDiagnose(provider, massivas, "corr-1")("101");
  assert.equal(diagnostico.incident.title, "Queda", "massiva encerrada não conta");
});

test("sinal da fibra: bom, no limite, crítico e sem leitura mudam o próximo passo", () => {
  const base = (online, rxDbm) => diagnoseConnection({ logins: [{ id: "1", contractId: "9", online }], contracts: [{ id: "9", status: "A", internetStatus: "A", trustUnlockActive: false }], openServiceOrders: [], fiber: [{ loginId: "1", rxDbm, txDbm: null, readAt: "2026-11-18 08:54:03" }] }, []);
  assert.equal(signalLevel(-21.4), "good");
  assert.equal(signalLevel(-25.5), "borderline");
  assert.equal(signalLevel(-30.96), "critical");
  assert.equal(signalLevel(null), "none");
  assert.match(base(true, -21.4).next, /sessão aparece conectada.*não confirma/);
  assert.match(base(true, -30.96).next, /Confira a atualidade da leitura de sinal fraco/);
  assert.match(base(true, -30.96).facts.join(" "), /-30,96 dBm \(fraco, crítico\), lido em 18\/11\/2026 08:54/);
  assert.match(base(false, -30.96).next, /posterior à queda antes de concluir a causa/);
  assert.match(base(false, null).next, /luz LOS/);
  assert.match(base(false, null).facts.join(" "), /sem leitura/);
  assert.equal(base(true, -21.4).signal.level, "good");
});

test("sem a leitura da fibra (outro tipo de conexão, falha), o diagnóstico segue como antes", () => {
  const sem = diagnoseConnection({ logins: [{ id: "1", contractId: "9", online: false }], contracts: [{ id: "9", status: "A", internetStatus: "A", trustUnlockActive: false }], openServiceOrders: [] }, []);
  assert.equal(sem.signal, null);
  assert.match(sem.next, /reinício do equipamento/);
});

test("vários contratos: constata sinal apenas com leitura válida do mesmo login após a queda", async () => {
  const { multiContractOutageQuestion } = await import("../lib/platform/connection-diagnosis-shared.ts");
  const now = Date.parse("2026-12-04T14:25:00Z");
  const contracts = [
    {id:"11",status:"A",internetStatus:"A",trustUnlockActive:false},
    {id:"12",status:"A",internetStatus:"A",trustUnlockActive:false},
  ];
  const logins = [
    {id:"101",contractId:"11",online:false,lastDisconnectedAt:"2026-12-04 11:12:00"},
    {id:"102",contractId:"12",online:true},
  ];
  const fiber = {loginId:"101",rxDbm:null,txDbm:null,readAt:"2026-12-04 11:15:00",explicitNoSignal:true};
  const read = (samples, connections=logins, accounts=contracts) => diagnoseConnection({contracts:accounts,logins:connections,fiber:samples,openServiceOrders:[]},[],now);
  const proof = read([fiber]);
  assert.equal(proof.visitMultiConnectionFinding,"optical_loss");
  assert.equal(proof.visitOpticalEvidence,undefined);
  assert.equal(proof.visitContractId,undefined);
  assert.match(multiContractOutageQuestion(proof.visitMultiConnectionFinding),/Sinto muito.*confirmou falta de sinal.*rua e o número/);
  for (const samples of [[],[{...fiber,readAt:"2026-12-04 09:00:00"}],[{...fiber,readAt:"2026-12-04 11:12:00"}],
    [{...fiber,loginId:"102"}],[{...fiber,explicitNoSignal:false}],[fiber,{...fiber,rxDbm:-18,explicitNoSignal:false}],
    [{...fiber,readAt:"2026-12-04 11:27:00"}]]) {
    const outcome = read(samples);
    assert.equal(outcome.visitMultiConnectionFinding,"disconnected");
    const text = multiContractOutageQuestion(outcome.visitMultiConnectionFinding, true);
    assert.match(text,/aparece desconectada.*suporte conferir.*rua e o número/);
    assert.doesNotMatch(text,/confirmou falta de sinal|abri a|o técnico vai/i);
  }
  assert.equal(read([fiber],[...logins,{id:"103",contractId:"11",online:true}]).visitMultiConnectionFinding,undefined);
  assert.equal(read([fiber],logins,[{...contracts[0],internetStatus:"FA"},contracts[1]]).visitMultiConnectionFinding,undefined);
});

// Teste de bancada de 05/12: o login caiu por Lost-Carrier e o IXC não tinha leitura óptica dele. Sem leitura, a OS era
// recusada por "falta de evidência" mesmo com contrato e login confirmados. A perda de portadora é evidência do link
// físico — mas não é leitura da fibra, e por isso nunca vira "falta de sinal" nem promete técnico sozinha.
test("perda de portadora sem leitura óptica: evidência do endereço, marcada como tal, e nunca 'falta de sinal'", async () => {
  const { currentOpticalEvidence, opticalFindingText, signalAtHome, CARRIER_LOSS_FRESH_MS } = await import("../lib/platform/connection-diagnosis-shared.ts");
  // 15:13Z = 12:13 em Brasília; o IXC grava hora local, sem fuso.
  const now = Date.parse("2026-12-05T15:13:00Z");
  const contracts = [{ id: "11", status: "A", internetStatus: "A", trustUnlockActive: false }];
  const login = (extra = {}) => ({ id: "101", contractId: "11", online: false, lastDisconnectedAt: "2026-12-05 09:01:49", disconnectReason: "Lost-Carrier", ...extra });
  const read = (logins, fiber = [], at = now) => diagnoseConnection({ contracts, logins, fiber, openServiceOrders: [] }, [], at);

  const found = read([login()]);
  assert.deepEqual(found.visitOpticalEvidence, { contractId: "11", loginId: "101", readAt: "2026-12-05 09:01:49", signal: "missing", basis: "carrier_loss" });
  assert.equal(signalAtHome(found, now), undefined, "perda de portadora não promete técnico sozinha");
  assert.ok(currentOpticalEvidence(found, now), "vale para decidir agora");
  assert.equal(currentOpticalEvidence(found, now + 61 * 60_000), undefined, "o diagnóstico guardado envelhece em 60 min, como a leitura óptica");
  const text = opticalFindingText(found.visitOpticalEvidence);
  assert.match(text, /caiu em 05\/12\/2026 09:01 por perda do link com a fibra e ainda não voltou/);
  assert.doesNotMatch(text, /sinal não está chegando|falta de sinal/i);

  // O mesmo vale com "Lost_Carrier" e com leitura zero sem marca de ausência (inconclusiva por si).
  assert.equal(read([login({ disconnectReason: "NAS lost_carrier" })]).visitOpticalEvidence?.basis, "carrier_loss");
  assert.equal(read([login()], [{ loginId: "101", rxDbm: null, txDbm: null, readAt: "2026-12-05 12:05:00" }]).visitOpticalEvidence?.basis, "carrier_loss");

  // Nada de evidência: outro motivo, conexão ativa, nunca conectou, queda antiga ou sem data.
  for (const other of [login({ disconnectReason: "User-Request" }), login({ disconnectReason: "" }), login({ disconnectReason: undefined }),
    login({ online: true }), login({ neverConnected: true }), login({ lastDisconnectedAt: "2026-12-04 08:00:00" }), login({ lastDisconnectedAt: undefined }),
    login({ lastDisconnectedAt: "2026-12-06 09:00:00" })])
    assert.equal(read([other]).visitOpticalEvidence?.basis, undefined, JSON.stringify(other));
  assert.equal(CARRIER_LOSS_FRESH_MS, 24 * 60 * 60_000);

  // A leitura óptica, quando existe, manda: sinal chegando desmente a queda; ausência marcada é leitura de verdade.
  const reaching = read([login()], [{ loginId: "101", rxDbm: -19, txDbm: null, readAt: "2026-12-05 12:05:00" }]);
  assert.equal(reaching.visitOpticalEvidence?.signal, "reaching");
  assert.equal(reaching.visitOpticalEvidence?.basis, undefined);
  const explicit = read([login()], [{ loginId: "101", rxDbm: null, txDbm: null, readAt: "2026-12-05 12:05:00", explicitNoSignal: true }]);
  assert.equal(explicit.visitOpticalEvidence?.signal, "missing");
  assert.equal(explicit.visitOpticalEvidence?.basis, undefined);
  // Leituras simultâneas divergentes não permitem afirmar nada — nem pela portadora.
  const tie = [{ loginId: "101", rxDbm: null, txDbm: null, readAt: "2026-12-05 12:05:00", explicitNoSignal: true },
    { loginId: "101", rxDbm: -18, txDbm: null, readAt: "2026-12-05 12:05:00" }];
  assert.equal(read([login()], tie).visitOpticalEvidence, undefined);
  // Leitura de antes da queda não diz nada do que houve depois: a portadora segue valendo.
  assert.equal(read([login()], [{ loginId: "101", rxDbm: -19, txDbm: null, readAt: "2026-12-05 08:30:00" }]).visitOpticalEvidence?.basis, "carrier_loss");
});

test("perda de portadora em um de dois contratos não vira 'falta de sinal confirmada' na pergunta do endereço", async () => {
  const { multiContractOutageQuestion } = await import("../lib/platform/connection-diagnosis-shared.ts");
  const now = Date.parse("2026-12-05T15:13:00Z");
  const contracts = [{ id: "11", status: "A", internetStatus: "A", trustUnlockActive: false }, { id: "12", status: "A", internetStatus: "A", trustUnlockActive: false }];
  const logins = [{ id: "101", contractId: "11", online: false, lastDisconnectedAt: "2026-12-05 09:01:49", disconnectReason: "Lost-Carrier" }, { id: "102", contractId: "12", online: true }];
  const outcome = diagnoseConnection({ contracts, logins, fiber: [], openServiceOrders: [] }, [], now);
  assert.equal(outcome.visitMultiConnectionFinding, "disconnected");
  assert.doesNotMatch(multiContractOutageQuestion(outcome.visitMultiConnectionFinding), /confirmou falta de sinal/);
});
