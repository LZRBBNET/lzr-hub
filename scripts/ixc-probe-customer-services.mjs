/**
 * Tudo o que o IXC tem dos serviços de um cliente, para conferir o diagnóstico de "sem internet". **Só lê.**
 * Contratos (todos), logins (todos), sinal da fibra de cada login e OS abertas. Sem nome, documento, telefone nem
 * endereço na saída: só códigos e situação.
 *
 *   node --experimental-strip-types scripts/ixc-probe-customer-services.mjs <id_cliente>
 */
import { existsSync, readFileSync } from "node:fs";
import { createIxcFetcher, resolveIxcHttpMethod } from "../lib/integrations/ixc/http.ts";
import { IxcReadonlyProvider } from "../lib/integrations/ixc/readonly-provider.ts";

function fromEnvFile(name) {
  if (!existsSync(".env.local")) return undefined;
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) { const t = line.trim(); if (!t || t.startsWith("#")) continue; const i = t.indexOf("="); if (t.slice(0, i) === name) return t.slice(i + 1).trim(); }
}
const customerId = process.argv[2];
if (!/^\d+$/.test(customerId ?? "")) { console.error("Informe o código do cliente."); process.exit(1); }
const baseUrl = process.env.IXC_BASE_URL || fromEnvFile("IXC_BASE_URL");
const token = process.env.IXC_API_TOKEN || fromEnvFile("IXC_API_TOKEN");
const provider = new IxcReadonlyProvider({ baseUrl, token, allowedCustomerIds: [customerId], fullBase: true, timeoutMs: 15000, fetcher: createIxcFetcher(resolveIxcHttpMethod(process.env.IXC_HTTP_METHOD)) });
const corr = "probe-customer-services";
const page = (op, resource, qtype, query, rp = 100, opts = {}) => provider.readPage(op, resource, qtype, query, corr, rp, customerId, { oper: "=", page: 1, ...opts });

const contracts = await page("listContracts", "cliente_contrato", "cliente_contrato.id_cliente", customerId, 100, { sortname: "cliente_contrato.id", sortorder: "desc" });
console.log(`CONTRATOS (${contracts.records.length} de ${contracts.total})`);
for (const c of contracts.records) console.log(`  ${c.id} status=${c.status} internet=${c.status_internet} plano=${c.id_vd_contrato ?? "-"} ativacao=${c.data_ativacao ?? "-"} cancel=${c.data_cancelamento ?? "-"}`);
const logins = await page("getConnection", "radusuarios", "radusuarios.id_cliente", customerId, 100, { sortname: "radusuarios.id", sortorder: "desc" });
console.log(`LOGINS (${logins.records.length} de ${logins.total})`);
for (const l of logins.records) {
  const fiber = await provider.readPage("getFiberSignal", "radpop_radio_cliente_fibra", "radpop_radio_cliente_fibra.id_login", String(l.id), corr, 2, customerId, { oper: "=", page: 1 }).catch((e) => ({ records: [], error: String(e?.message ?? e) }));
  const f = fiber.records[0];
  console.log(`  login ${l.id} contrato=${l.id_contrato} ativo=${l.ativo} online=${l.online} ultima_ini=${l.ultima_conexao_inicial} ultima_fim=${l.ultima_conexao_final} motivo=${l.motivo_desconexao ?? "-"} | fibra: ${f ? `rx=${f.sinal_rx} tx=${f.sinal_tx} lido=${f.data_sinal}` : fiber.error ?? "sem registro"}`);
}
const orders = await page("listServiceOrders", "su_oss_chamado", "su_oss_chamado.id_cliente", customerId, 20, { sortname: "su_oss_chamado.data_abertura", sortorder: "desc" });
console.log(`OS (${orders.records.length} de ${orders.total})`);
for (const o of orders.records.slice(0, 8)) console.log(`  ${o.id} status=${o.status} assunto=${o.id_assunto} aberta=${o.data_abertura} contrato=${o.id_contrato_kit ?? o.id_contrato ?? "-"}`);
