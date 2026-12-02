import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStaffNotifyRepository, customerDisplayName, notifyOsOpened, osNoticeParams, recipientsFor, technicianMatches, validateRecipients } from "../lib/platform/staff-notify-service.ts";
import { MemoryOutboundRepository } from "../lib/platform/outbound-service.ts";
import { TEMPLATES } from "../lib/platform/outbound-shared.ts";

// Vinícius (02/12): quando a IA abre uma OS, os gerentes recebem aviso pelo WhatsApp (modelo aprovado). Duas equipes
// de gerentes; a OS vai para a equipe do técnico (nome no IXC) ou, sem ele, da cidade. Dados de exemplo, não os reais.
const EQUIPE_1 = { team: "Equipe 1", cities: ["Pinhão", "Nossa Senhora da Glória"], technicians: ["Ricarte", "Matheus Alemão", "Weverton Freitas Moura"] };
const EQUIPE_2 = { team: "Equipe 2", cities: ["Campo do Brito", "São Domingos"], technicians: ["Edivan Santos Teles", "Patricio da Cruz Santos"] };

const gerentes = async () => {
  const recipients = new MemoryStaffNotifyRepository();
  await recipients.replaceAll([
    { name: "Gerente A", phone: "5579999990001", ...EQUIPE_1 }, { name: "Gerente B", phone: "5579999990002", ...EQUIPE_1 },
    { name: "Gerente C", phone: "5579999990003", ...EQUIPE_2 }, { name: "Gerente D", phone: "5579999990004", ...EQUIPE_2 },
  ]);
  return recipients;
};

test("OS aberta pela IA: aviso aos dois gerentes da equipe do técnico, com OS, assunto, cliente, cidade, técnico e protocolo", async () => {
  const enviados = [];
  const report = await notifyOsOpened({
    recipients: await gerentes(), ledger: new MemoryOutboundRepository(),
    send: async (input) => { enviados.push(input); return { ok: true, messageId: `wamid.${enviados.length}` }; },
    contact: async () => ({ name: "MARIA DA SILVA", city: "Itabaiana" }),
  }, { orderId: "302134", intent: "technical_no_connection", customerId: "21857", protocol: "20261202000001", technicianName: "EDIVAN SANTOS TELES", cityName: "Campo do Brito" });
  assert.deepEqual(report, { sent: 2, failed: 0, skipped: 0 });
  assert.deepEqual(enviados.map((e) => e.to), ["5579999990003", "5579999990004"]);
  assert.equal(enviados[0].name, TEMPLATES.staffOsOpened.name);
  assert.deepEqual(enviados[0].bodyParams, ["302134", "sem internet", "Maria da Silva (código 21857)", "Campo do Brito", "EDIVAN SANTOS TELES", "20261202000001"]);
});

test("equipe pelo técnico; sem técnico, pela cidade; sem nenhum dos dois, todos", async () => {
  const rows = await (await gerentes()).list();
  assert.equal(recipientsFor(rows, { technicianName: "Ricarte Alves de Souza" }).by, "technician");
  assert.deepEqual(recipientsFor(rows, { technicianName: "Ricarte Alves de Souza" }).rows.map((r) => r.team), ["Equipe 1", "Equipe 1"]);
  const porCidade = recipientsFor(rows, { cityName: "NOSSA SENHORA DA GLORIA" });
  assert.equal(porCidade.by, "city");
  assert.deepEqual(porCidade.rows.map((r) => r.name), ["Gerente A", "Gerente B"]);
  const desconhecido = recipientsFor(rows, { technicianName: "Fulano de Tal", cityName: "Itabaiana" });
  assert.equal(desconhecido.by, "all");
  assert.equal(desconhecido.rows.length, 4, "melhor avisar todos do que ninguém");
  assert.equal(recipientsFor(rows, { technicianName: "Fulano de Tal", cityName: "São Domingos" }).by, "city", "técnico fora da lista cai na cidade");
});

test("nome da lista casa com o do IXC pelas palavras, sem acento nem caixa", () => {
  assert.equal(technicianMatches("Matheus Alemão", "MATHEUS ALEMAO DOS SANTOS"), true);
  assert.equal(technicianMatches("Patricio da Cruz santos", "Patrício da Cruz Santos"), true);
  assert.equal(technicianMatches("Ricarte", "Roniery Santos"), false);
});

test("a mesma OS não avisa duas vezes (webhook reentregue)", async () => {
  const deps = { recipients: await gerentes(), ledger: new MemoryOutboundRepository(), send: async () => ({ ok: true, messageId: "wamid.x" }) };
  const notice = { orderId: "302134", intent: "technical_slow", customerId: "21857", protocol: null, cityName: "Pinhão" };
  await notifyOsOpened(deps, notice);
  assert.deepEqual(await notifyOsOpened(deps, notice), { sent: 0, failed: 0, skipped: 2 });
});

test("sem gerente cadastrado, nada sai; falha da Meta fica registrada sem derrubar o outro", async () => {
  const ledger = new MemoryOutboundRepository();
  const vazio = await notifyOsOpened({ recipients: new MemoryStaffNotifyRepository(), ledger, send: async () => { throw new Error("não devia enviar"); } },
    { orderId: "1", intent: "technical_no_connection", customerId: "1", protocol: null });
  assert.deepEqual(vazio, { sent: 0, failed: 0, skipped: 0 });
  let n = 0;
  const parcial = await notifyOsOpened({ recipients: await gerentes(), ledger, send: async () => (++n === 1 ? { ok: false, reason: "131026" } : { ok: true, messageId: "wamid.ok" }) },
    { orderId: "2", intent: "technical_no_connection", customerId: "1", protocol: null, cityName: "Pinhão" });
  assert.deepEqual(parcial, { sent: 1, failed: 1, skipped: 0 });
});

test("o aviso não leva telefone, CPF nem endereço: sem cadastro, só o código; sem técnico, 'a definir'", () => {
  assert.deepEqual(osNoticeParams({ orderId: "9", intent: "technical_visit", customerId: "45", protocol: null }),
    ["9", "visita técnica", "código 45", "cidade não informada", "a definir pelo setor", "sem protocolo"]);
});

test("lista de gerentes: nome, WhatsApp com DDD, equipe, cidades e técnicos; sem repetir número", () => {
  const ok = validateRecipients([{ name: "Gerente", phone: "(79) 99999-0001", team: "Equipe 1", cities: ["Pinhão"], technicians: ["Ricarte"] }]);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.recipients[0], { name: "Gerente", phone: "5579999990001", team: "Equipe 1", cities: ["Pinhão"], technicians: ["Ricarte"] });
  assert.equal(validateRecipients([{ name: "X", phone: "123" }]).ok, false);
  assert.equal(validateRecipients([{ name: "A", phone: "79999990001" }, { name: "B", phone: "5579999990001" }]).ok, false);
});

test("o modelo do aviso não começa nem termina em variável (regra da Meta) e não tem rodapé de descadastro", () => {
  const body = TEMPLATES.staffOsOpened.body;
  assert.doesNotMatch(body, /^\{\{|\}\}[.!]?$/);
  assert.equal(TEMPLATES.staffOsOpened.example.length, (body.match(/\{\{\d\}\}/g) ?? []).length);
  assert.equal(TEMPLATES.staffOsOpened.optOutFooter, false);
});

test("nome do cliente como se escreve, numa linha só e curto (regra de parâmetro da Meta)", () => {
  assert.equal(customerDisplayName("MARIA DA SILVA DOS SANTOS"), "Maria da Silva dos Santos");
  assert.equal(customerDisplayName("  joão  d'ávila-souza\n"), "João D'Ávila-Souza");
  assert.equal(customerDisplayName("PREFEITURA MUNICIPAL DE CAMPO DO BRITO"), "Prefeitura Municipal de Campo do Brito");
  const longo = customerDisplayName("A".repeat(30) + " " + "B".repeat(40));
  assert.ok(longo.length <= 60 && longo.endsWith("…"));
});
