import test from "node:test";
import assert from "node:assert/strict";
import { confirmVisitAddress, visitAddressCandidate, visitPin } from "../lib/platform/visit-address-shared.ts";
import { parseMetaMessages } from "../lib/integrations/meta/webhook-parser.ts";

function candidate(contractId, number, latitude, longitude) {
  const loginId = contractId + "0";
  return visitAddressCandidate(contractId, loginId, {
    customer: {}, contract: {}, login: { id: loginId, id_contrato: contractId, endereco: "Rua São João",
      numero: number, latitude, longitude, cidade: "42" },
  });
}

test("logradouro e número exatos: 12 não é 120, e rua sem número não autoriza", () => {
  const a = candidate("1", "12", -10.7, -37.4);
  const b = candidate("2", "120", -10.71, -37.4);
  assert.equal(confirmVisitAddress([a,b], "É na Rua São João, nº 120")?.contractId, "2");
  assert.equal(confirmVisitAddress([a,b], "Rua Sao Joao, 12")?.contractId, "1");
  assert.equal(confirmVisitAddress([a,b], "Rua Sao Joao"), undefined);
  assert.equal(confirmVisitAddress([a,b], "Rua Sao Joao 12 A"), undefined);
  assert.equal(confirmVisitAddress([a,candidate("3", "12")], "Rua Sao Joao 12"), undefined);
});

test("pin distingue longe, mas não escolhe entre imóveis próximos ou com localização ausente", () => {
  const a = candidate("1", "12", -10.7, -37.4);
  const b = candidate("2", "120", -10.71, -37.4);
  const pin = visitPin(-10.7001, -37.4001);
  assert.deepEqual(confirmVisitAddress([a,b], "", pin)?.pin, pin);
  assert.equal(confirmVisitAddress([a,candidate("3","13",-10.7005,-37.4)], "", pin), undefined);
  assert.equal(confirmVisitAddress([a,candidate("3","13")], "", pin), undefined);
  assert.equal(confirmVisitAddress([a,b], "", visitPin(-10.72,-37.4)), undefined);
});

test("coordenadas nativas da Meta ficam separadas do texto; entradas inválidas não viram pin", () => {
  const payload = location => ({ object: "whatsapp_business_account", entry: [{ changes: [
    { field: "messages", value: { metadata: { phone_number_id: "1" }, messages: [{
      from: "5579990000000", id: "wamid.example", type: "location", timestamp: "1796130000", location,
    }] } },
  ] }] });
  const [msg] = parseMetaMessages(payload({ latitude: -10.7001, longitude: -37.4001, name: "Não enviar ao modelo" }));
  assert.equal(msg.kind, "location");
  assert.equal(msg.text, "");
  assert.deepEqual(msg.visitPin, { latitude: -10.7001, longitude: -37.4001 });
  for (const invalid of [{ latitude: 92, longitude: 3 }, { latitude: "-10", longitude: -37 }, { latitude: 0, longitude: 0 }]) {
    assert.equal(parseMetaMessages(payload(invalid))[0].visitPin, undefined);
  }
});

test("referência é opcional e nunca resolve número ou rua ambíguos", () => {
  const a = candidate("1", "12", -10.7, -37.4);
  const b = candidate("2", "120", -10.71, -37.4);
  assert.equal(confirmVisitAddress([a,b], "Rua São João, 120")?.reference, undefined);
  assert.equal(confirmVisitAddress([a,b], "Rua São João, 120, perto da igreja")?.reference, "perto da igreja");
  assert.equal(confirmVisitAddress([a,b], "Rua São João, 12\nReferência: Em frente à escola")?.reference, "Em frente à escola");
  assert.equal(confirmVisitAddress([a,b], "Rua São João, 12, referência: não sei")?.reference, undefined);
  assert.equal(confirmVisitAddress([a,b], "Rua São João, 12, referência: perto da praça. Telefone (79) 98888-7777; link https://exemplo.test")?.reference.includes("98888"), false);
  assert.doesNotMatch(confirmVisitAddress([a,b], "Rua São João, 12; referência: Escola https://exemplo.test")?.reference, /https|exemplo/);
  assert.equal(confirmVisitAddress([a,b], "120, perto do mercado"), undefined);
  assert.equal(confirmVisitAddress([a,candidate("3","12")], "Rua São João, 12, perto do mercado"), undefined);
});

test("referência sem vírgula só é aceita depois de rua e número exatos", () => {
  const a = candidate("1", "12");
  const b = candidate("2", "120");
  for (const answer of ["Rua São João, 12 perto da igreja", "É na Rua São João 12 ao lado do mercado"]) {
    const proof = confirmVisitAddress([a, b], answer);
    assert.equal(proof?.contractId, "1");
    assert.equal(proof?.loginId, "10");
    assert.match(proof?.reference ?? "", /^(?:perto|ao lado) /);
  }
  assert.equal(confirmVisitAddress([a, b], "Rua São João, 120 perto da igreja")?.contractId, "2");
  for (const answer of ["Rua São João perto da igreja", "Rua São João 123 perto da igreja", "12 perto do mercado", "Rua São João 12A perto do mercado"]) {
    assert.equal(confirmVisitAddress([a, b], answer), undefined);
  }
});

test("referência não desempata endereços S/N ou rua com nome parecido", () => {
  const a = candidate("1", "S/N");
  const b = candidate("2", "S/N");
  const numbered = candidate("3", "12");
  assert.equal(confirmVisitAddress([a, b], "Rua São João, S/N perto da igreja"), undefined);
  assert.equal(confirmVisitAddress([a, b], "Rua São João, S/N, perto da igreja"), undefined);
  assert.equal(confirmVisitAddress([a, numbered], "Rua São João, S/N perto da igreja")?.contractId, "1");

  const similarStreet = { ...candidate("4", "21"), street: "Rua São João 12 Perto da Igreja" };
  assert.equal(confirmVisitAddress([numbered, similarStreet], "Rua São João 12 Perto da Igreja 21"), undefined);
  assert.equal(confirmVisitAddress([a, similarStreet], "Rua São João 12 Perto da Igreja 21")?.contractId, "4");
});
