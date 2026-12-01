/**
 * Lista de inadimplentes do IXC para análise manual. **Só lê.** Faturas abertas e liberadas (`fn_areceber`
 * status A, liberado S) com vencimento antes de hoje, agrupadas por cliente, com o contato do cadastro.
 * Saída em `data/inadimplentes/` (fora do git: tem nome e telefone de cliente).
 *
 *   node --experimental-strip-types scripts/ixc-inadimplentes.mjs
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createIxcFetcher, resolveIxcHttpMethod } from "../lib/integrations/ixc/http.ts";
import { IxcReadonlyProvider } from "../lib/integrations/ixc/readonly-provider.ts";

function fromEnvFile(name) {
  if (!existsSync(".env.local")) return undefined;
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const t = line.trim(); if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("="); if (t.slice(0, i) === name) return t.slice(i + 1).trim();
  }
}
const baseUrl = process.env.IXC_BASE_URL || fromEnvFile("IXC_BASE_URL");
const token = process.env.IXC_API_TOKEN || fromEnvFile("IXC_API_TOKEN");
if (!baseUrl || !token || baseUrl.includes("localhost")) { console.error("Faltam IXC_BASE_URL e IXC_API_TOKEN reais no .env.local."); process.exit(1); }

// Cota do IXC é do processo inteiro e a produção divide com este script: 15/min aqui, com espera em vez de erro.
const provider = new IxcReadonlyProvider({ baseUrl, token, allowedCustomerIds: [], fullBase: true, timeoutMs: 30000, rateLimitPerMinute: 15, fetcher: createIxcFetcher(resolveIxcHttpMethod(process.env.IXC_HTTP_METHOD)) });
const corr = "inadimplentes-manual";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (error) {
      if (i >= 8) throw error;
      console.error(`  espera (${error?.message ?? error})`); await sleep(10000);
    }
  }
}
const today = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const invoices = [];
for (let page = 1; ; page++) {
  const { records, total } = await call(() => provider.readPage("listInvoices", "fn_areceber", "fn_areceber.data_vencimento", today, corr, 500, "",
    { oper: "<", page, sortname: "fn_areceber.id", sortorder: "asc", gridParam: [{ TB: "fn_areceber.status", OP: "=", P: "A" }, { TB: "fn_areceber.liberado", OP: "=", P: "S" }] }));
  for (const raw of records) invoices.push({ id: String(raw.id), customerId: String(raw.id_cliente ?? ""), dueAt: String(raw.data_vencimento ?? ""),
    value: Number(String(raw.valor_aberto ?? raw.valor ?? "0").replace(",", ".")) || 0, contract: String(raw.id_contrato || raw.id_contrato_avulso || "") });
  console.error(`faturas: página ${page}, ${invoices.length}/${total}`);
  if (!records.length || invoices.length >= Number(total)) break;
}
const byCustomer = new Map();
for (const inv of invoices) { const list = byCustomer.get(inv.customerId) ?? []; list.push(inv); byCustomer.set(inv.customerId, list); }
const ids = [...byCustomer.keys()].filter((id) => /^[1-9]\d*$/.test(id));
const contacts = new Map();
for (let i = 0; i < ids.length; i += 200) {
  for (const c of await call(() => provider.listCustomerContacts(ids.slice(i, i + 200), corr))) contacts.set(c.id, c);
  console.error(`clientes: ${Math.min(i + 200, ids.length)}/${ids.length}`);
}
const day = (d) => Math.floor((Date.parse(today) - Date.parse(d)) / 864e5);
const rows = ids.map((id) => {
  const list = byCustomer.get(id).sort((a, b) => a.dueAt.localeCompare(b.dueAt)); const c = contacts.get(id) ?? {};
  return { id, nome: c.name ?? "", ativo: c.active === undefined ? "" : c.active ? "S" : "N", cidade: c.city ?? "", bairro: c.neighborhood ?? "",
    celular: c.mobile ?? "", whatsapp: c.whatsapp ?? "", faturas: list.length, total: list.reduce((s, x) => s + x.value, 0).toFixed(2),
    venc_mais_antigo: list[0].dueAt, dias_atraso: day(list[0].dueAt), contratos: [...new Set(list.map((x) => x.contract).filter(Boolean))].join(" ") };
}).sort((a, b) => b.dias_atraso - a.dias_atraso);
mkdirSync("data/inadimplentes", { recursive: true });
const cols = Object.keys(rows[0] ?? { id: 1 });
const esc = (v) => { const s = String(v ?? ""); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const file = `data/inadimplentes/inadimplentes-${today}.csv`;
writeFileSync(file, "﻿" + [cols.join(";"), ...rows.map((r) => cols.map((k) => esc(String(r[k]).replace(".", k === "total" ? "," : "."))).join(";"))].join("\r\n"));
writeFileSync(`data/inadimplentes/faturas-${today}.json`, JSON.stringify(invoices));
console.log(`${invoices.length} faturas vencidas, ${rows.length} clientes → ${file}`);
