import test from "node:test";
import assert from "node:assert/strict";
import { IxcReadonlyProvider, narrowDocumentCandidates } from "../lib/integrations/ixc/readonly-provider.ts";

/**
 * O IXC aceita o mesmo CPF em mais de um cadastro (04/12/2026: 63 de 3.933 documentos numa amostra; em 27 o mais antigo
 * era o inativo). Pegar o primeiro por id mandava a OS para o cadastro velho, sem contrato ativo, e ela não saía.
 */
const CPF = "529.982.247-25";
const PHONE = "5579998307232";

function ixc(clientes, contratos = {}) {
  const pedidos = [];
  const fetcher = async (url, init) => {
    const resource = String(url).split("/").at(-1);
    const body = JSON.parse(init?.body ?? "{}");
    pedidos.push(resource);
    if (resource === "cliente") return Response.json({ registros: clientes.filter((row) => row.cnpj_cpf === body.query), total: String(clientes.length) });
    if (resource === "cliente_contrato") {
      const rows = (contratos[body.query] ?? []).map((id) => ({ id, id_cliente: body.query, status: "A" }));
      return Response.json({ registros: rows, total: String(rows.length) });
    }
    return Response.json({ registros: [] });
  };
  return { provider: new IxcReadonlyProvider({ baseUrl: "https://ixc.invalid", token: "secret", allowedCustomerIds: [], fullBase: true, fetcher }), pedidos };
}
const cadastro = (id, ativo, phone = "(79) 99830-7232") => ({ id, cnpj_cpf: CPF, ativo, telefone_celular: phone, razao: "Fulano" });

test("regra: ativo antes do inativo, e entre eles o que tem o telefone; critério que zera não filtra", () => {
  const ids = (list) => narrowDocumentCandidates(list).map((row) => row.id);
  assert.deepEqual(ids([{ id: "1", active: false, phoneMatches: true }, { id: "2", active: true, phoneMatches: false }]), ["2"]);
  assert.deepEqual(ids([{ id: "1", active: true, phoneMatches: false }, { id: "2", active: true, phoneMatches: true }]), ["2"]);
  assert.deepEqual(ids([{ id: "1", active: false, phoneMatches: false }, { id: "2", active: false, phoneMatches: true }]), ["2"]);
  assert.deepEqual(ids([{ id: "1", active: true, phoneMatches: true }, { id: "2", active: true, phoneMatches: true }]), ["1", "2"]);
});

test("cadastro velho inativo e novo ativo com o mesmo CPF: fica o novo, sem consultar contrato", async () => {
  const { provider, pedidos } = ixc([cadastro("100", "N"), cadastro("200", "S")]);
  assert.deepEqual(await provider.customerByDocumentWithPhone("52998224725", PHONE, "c"), { id: "200", phoneMatches: true });
  assert.ok(!pedidos.includes("cliente_contrato"));
});

test("o novo ativo sem o telefone da conversa: fica o novo, mas o telefone não confere (a 2ª via continua exigindo os dois)", async () => {
  const { provider } = ixc([cadastro("100", "N"), cadastro("200", "S", "(79) 3211-0000")]);
  assert.deepEqual(await provider.customerByDocumentWithPhone("52998224725", PHONE, "c"), { id: "200", phoneMatches: false });
});

test("dois ativos com o telefone: desempata pelo contrato ativo; os dois com contrato é ambíguo", async () => {
  const um = ixc([cadastro("300", "S"), cadastro("301", "S")], { 300: ["9001"] });
  assert.deepEqual(await um.provider.customerByDocumentWithPhone("52998224725", PHONE, "c"), { id: "300", phoneMatches: true });
  const dois = ixc([cadastro("300", "S"), cadastro("301", "S")], { 300: ["9001"], 301: ["9002"] });
  assert.deepEqual(await dois.provider.customerByDocumentWithPhone("52998224725", PHONE, "c"), { ambiguous: true });
});

test("um cadastro só segue como antes; nenhum é undefined", async () => {
  const { provider } = ixc([cadastro("21857", "S")]);
  assert.deepEqual(await provider.customerByDocumentWithPhone("52998224725", PHONE, "c"), { id: "21857", phoneMatches: true });
  assert.equal(await ixc([]).provider.customerByDocumentWithPhone("52998224725", PHONE, "c"), undefined);
});
