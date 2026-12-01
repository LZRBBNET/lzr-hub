import test from "node:test";
import assert from "node:assert/strict";
import { apologyText, validateAttendants } from "../lib/platform/billing-apology-shared.ts";
import { MemoryBillingApologyRepository, notifyRedirect } from "../lib/platform/billing-apology-service.ts";
import { sendContactCard } from "../lib/integrations/meta/cloud-client.ts";

const ATENDENTE = { cityName: "Campo do Brito", attendantName: "BB NET Campo do Brito", phone: "5579981324955" };

test("texto aprovado: teste da empresa, desculpas e a atendente da cidade", () => {
  const text = apologyText({ firstName: "Maria", cityName: "Campo do Brito", attendant: ATENDENTE, paid: false });
  assert.equal(text, "Oi, Maria! Aqui é da BB NET 😊 A mensagem que você recebeu sobre a fatura foi enviada durante um teste da nossa empresa com a assistente virtual, e pedimos desculpas pelo incômodo. Para qualquer assunto, fale direto com a nossa loja de Campo do Brito pelo WhatsApp: o contato vai logo abaixo 💚");
});

test("'já foi validado' só para quem pagou", () => {
  assert.match(apologyText({ firstName: "Maria", attendant: ATENDENTE, cityName: "Campo do Brito", paid: true }), /já fez o pagamento, pode ficar tranquilo\(a\): ele já foi validado/);
  assert.doesNotMatch(apologyText({ firstName: "Maria", attendant: ATENDENTE, cityName: "Campo do Brito", paid: false }), /validado/);
});

test("cidade sem loja: a equipe continua por aqui, sem cartão", () => {
  assert.match(apologyText({ firstName: null, cityName: "Itabaiana", paid: false }), /nossa equipe continua te atendendo por aqui/);
});

test("lista de atendentes: WhatsApp com DDD, cidade sem repetir", () => {
  const ok = validateAttendants([{ cityName: "Campo do Brito", attendantName: "Fulana", phone: "(79) 99999-0001" }]);
  assert.equal(ok.ok, true);
  assert.equal(ok.attendants[0].phone, "5579999990001");
  assert.equal(validateAttendants([{ cityName: "X", attendantName: "Y", phone: "123" }]).ok, false);
  assert.equal(validateAttendants([{ cityName: "Capela", attendantName: "A", phone: "79999990001" }, { cityName: "capela", attendantName: "B", phone: "79999990002" }]).ok, false);
});

test("cartão de contato no formato da Meta", async () => {
  let body;
  const config = { accessToken: "T", phoneNumberId: "999", graphVersion: "v26.0", fetcher: async (_url, init) => { body = JSON.parse(init.body); return { status: 200, json: async () => ({ messages: [{ id: "wamid.C1" }] }) }; } };
  const result = await sendContactCard(config, { to: "5579988887777", name: "Fulana Souza", phone: "5579999990001", company: "BB NET Campo do Brito" });
  assert.equal(result.ok, true);
  assert.equal(body.type, "contacts");
  assert.deepEqual(body.contacts[0].phones[0], { phone: "+5579999990001", type: "WORK", wa_id: "5579999990001" });
  assert.equal(body.contacts[0].org.company, "BB NET Campo do Brito");
});

test("o aviso sai uma vez: texto, cartão, conversa gravada, e o número fica sem IA por 7 dias", async () => {
  const repository = new MemoryBillingApologyRepository();
  await repository.replaceAttendants([ATENDENTE]);
  repository.rows.push({ phone: "5579988887777", customerId: "21857", invoiceIds: ["77"], until: "2026-12-08T00:00:00Z", notifiedAt: null });
  const textos = []; const cartoes = []; const gravados = [];
  const result = await notifyRedirect({
    repository, correlationId: "c", now: () => Date.parse("2026-12-01T20:00:00Z"),
    provider: { listCustomerContacts: async () => [{ id: "21857", name: "MARIA DA SILVA", city: "Campo do Brito" }], listOpenInvoicesOf: async () => [] },
    sendText: async (to, text) => { textos.push(text); return { ok: true, messageId: "wamid.T" }; },
    sendCard: async (to, attendant) => { cartoes.push(attendant); return { ok: true, messageId: "wamid.K" }; },
    record: async (to, messages) => { gravados.push(...messages); },
  }, repository.rows[0], "557988887777");
  assert.deepEqual(result, { sent: true, card: true });
  assert.match(textos[0], /Oi, Maria!/);
  assert.match(textos[0], /já foi validado/, "a fatura 77 não está mais em aberto");
  assert.equal(cartoes[0].cityName, "Campo do Brito");
  assert.equal(gravados.length, 2);
  assert.ok(repository.rows[0].notifiedAt);
  assert.equal(repository.rows[0].until, "2026-12-08T20:00:00.000Z");
  assert.ok(await repository.active("557988887777", "2026-12-05T00:00:00Z"), "o número sem o nono dígito também é achado");
});

test("IXC fora: não afirma que o pagamento foi validado", async () => {
  const repository = new MemoryBillingApologyRepository();
  repository.rows.push({ phone: "5579988887777", customerId: "21857", invoiceIds: ["77"], until: "2026-12-08T00:00:00Z", notifiedAt: null });
  const textos = [];
  await notifyRedirect({
    repository, correlationId: "c",
    provider: { listCustomerContacts: async () => { throw new Error("fora"); }, listOpenInvoicesOf: async () => { throw new Error("fora"); } },
    sendText: async (_to, text) => { textos.push(text); return { ok: true, messageId: "wamid.T" }; },
    sendCard: async () => ({ ok: true, messageId: "x" }), record: async () => {},
  }, repository.rows[0], "5579988887777");
  assert.doesNotMatch(textos[0], /validado/);
  assert.match(textos[0], /continua te atendendo por aqui/);
});
