import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStaffNotifyRepository, notifyOsOpened, osNoticeParams, validateRecipients } from "../lib/platform/staff-notify-service.ts";
import { MemoryOutboundRepository } from "../lib/platform/outbound-service.ts";
import { TEMPLATES } from "../lib/platform/outbound-shared.ts";

// Vinícius (02/12): quando a IA abre uma OS, os gerentes recebem aviso pelo WhatsApp (modelo aprovado).

const gerentes = async () => {
  const recipients = new MemoryStaffNotifyRepository();
  await recipients.replaceAll([{ name: "Gerente A", phone: "5579999990001" }, { name: "Gerente B", phone: "5579999990002" }]);
  return recipients;
};

test("OS aberta pela IA: um aviso por gerente, pelo modelo, com OS, assunto, cliente, cidade e protocolo", async () => {
  const enviados = [];
  const ledger = new MemoryOutboundRepository();
  const report = await notifyOsOpened({
    recipients: await gerentes(), ledger,
    send: async (input) => { enviados.push(input); return { ok: true, messageId: `wamid.${enviados.length}` }; },
    contact: async () => ({ name: "MARIA DA SILVA", city: "Campo do Brito" }),
  }, { orderId: "302134", intent: "technical_no_connection", customerId: "21857", protocol: "20261202000001" });
  assert.deepEqual(report, { sent: 2, failed: 0, skipped: 0 });
  assert.deepEqual(enviados.map((e) => e.to), ["5579999990001", "5579999990002"]);
  assert.equal(enviados[0].name, TEMPLATES.staffOsOpened.name);
  assert.deepEqual(enviados[0].bodyParams, ["302134", "sem internet", "Maria (código 21857)", "Campo do Brito", "20261202000001"]);
});

test("a mesma OS não avisa duas vezes (webhook reentregue)", async () => {
  const ledger = new MemoryOutboundRepository();
  const recipients = await gerentes();
  const deps = { recipients, ledger, send: async () => ({ ok: true, messageId: "wamid.x" }) };
  const notice = { orderId: "302134", intent: "technical_slow", customerId: "21857", protocol: null };
  await notifyOsOpened(deps, notice);
  const again = await notifyOsOpened(deps, notice);
  assert.deepEqual(again, { sent: 0, failed: 0, skipped: 2 });
});

test("sem gerente cadastrado, nada sai; falha da Meta fica registrada sem derrubar os outros", async () => {
  const ledger = new MemoryOutboundRepository();
  const vazio = await notifyOsOpened({ recipients: new MemoryStaffNotifyRepository(), ledger, send: async () => { throw new Error("não devia enviar"); } },
    { orderId: "1", intent: "technical_no_connection", customerId: "1", protocol: null });
  assert.deepEqual(vazio, { sent: 0, failed: 0, skipped: 0 });
  let n = 0;
  const parcial = await notifyOsOpened({ recipients: await gerentes(), ledger, send: async () => (++n === 1 ? { ok: false, reason: "131026" } : { ok: true, messageId: "wamid.ok" }) },
    { orderId: "2", intent: "technical_no_connection", customerId: "1", protocol: null });
  assert.deepEqual(parcial, { sent: 1, failed: 1, skipped: 0 });
});

test("o aviso não leva dado pessoal do cliente: sem cadastro, só o código", () => {
  assert.deepEqual(osNoticeParams({ orderId: "9", intent: "technical_visit", customerId: "45", protocol: null }),
    ["9", "visita técnica", "código 45", "cidade não informada", "sem protocolo"]);
});

test("lista de gerentes: nome e WhatsApp com DDD, sem repetir", () => {
  const ok = validateRecipients([{ name: "Gerente", phone: "(79) 99999-0001" }]);
  assert.equal(ok.ok, true);
  assert.equal(ok.recipients[0].phone, "5579999990001");
  assert.equal(validateRecipients([{ name: "X", phone: "123" }]).ok, false);
  assert.equal(validateRecipients([{ name: "A", phone: "79999990001" }, { name: "B", phone: "5579999990001" }]).ok, false);
});

test("o modelo do aviso não começa nem termina em variável (regra da Meta) e não tem rodapé de descadastro", () => {
  const body = TEMPLATES.staffOsOpened.body;
  assert.doesNotMatch(body, /^\{\{|\}\}[.!]?$/);
  assert.equal(TEMPLATES.staffOsOpened.example.length, (body.match(/\{\{\d\}\}/g) ?? []).length);
  assert.equal(TEMPLATES.staffOsOpened.optOutFooter, false);
});
