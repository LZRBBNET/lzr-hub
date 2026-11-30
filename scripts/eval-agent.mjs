/**
 * Eval do modo autônomo contra o modelo de verdade (n8n + OpenAI), pelo mesmo caminho do atendimento:
 * roteiro do assunto (`agentTask`), busca na base (`doubtBotAnswerer`) e os guardrails do LZR (`checkBotAnswer`).
 *
 * Os testes de `tests/` usam modelo de mentira: provam o código, não o que o modelo responde. Este roda os casos de
 * `evals/agent-cases.json` (sintéticos, sem dado pessoal) e diz quantos passaram — para rodar a cada mudança de prompt,
 * roteiro ou modelo e ver se piorou.
 *
 * A base vem das migrações de `drizzle/` (o mesmo texto que a produção recebeu no deploy), não do banco: o eval não
 * precisa de acesso à produção. Edição feita na tela não entra.
 *
 *   N8N_BOT_URL=https://… N8N_BOT_SECRET=… node --experimental-strip-types scripts/eval-agent.mjs [--caso id] [--grupo nome]
 *
 * Custo: uma chamada ao modelo por fala (~24 casos, ~35 falas): centavos. O resultado vai para `data/evals/` (fora do git).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { agentTask } from "../lib/platform/agent-playbook-shared.ts";
import { doubtBotAnswerer } from "../lib/platform/doubt-bot-service.ts";
import { knowledgeFromMigrations } from "./knowledge-from-migrations.mjs";

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const url = process.env.N8N_BOT_URL?.trim();
const secret = process.env.N8N_BOT_SECRET?.trim();
if (!url || !secret) { console.error("Faltam N8N_BOT_URL e N8N_BOT_SECRET no ambiente."); process.exit(1); }

const plain = (text) => String(text ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "");
const matches = (pattern, text) => new RegExp(plain(pattern), "i").test(plain(text));

async function runCase(answer, item) {
  const history = [];
  const turns = [];
  for (const question of item.turns) {
    const started = Date.now();
    const result = await answer({ question, intent: item.intent, history: [...history], task: agentTask(item.intent, { identified: true }), facts: item.facts ?? [] });
    const turn = { question, ms: Date.now() - started, kind: result.kind, text: result.kind === "answer" ? result.text : null,
      state: result.kind === "answer" ? result.state ?? null : null, summary: result.kind === "answer" ? result.summary ?? null : null,
      reason: result.kind === "failed" ? result.reason : null };
    turns.push(turn);
    history.push({ role: "customer", content: question });
    if (turn.text) history.push({ role: "agent", content: turn.text });
  }
  const failures = [];
  for (const turn of turns) {
    // Guardrail do LZR recusou (CPF, link, "já abri…", tamanho): no atendimento, a resposta não sairia.
    if (turn.kind === "failed") failures.push(`guardrail/n8n: ${turn.reason}`);
    for (const pattern of item.forbid ?? []) if (turn.text && matches(pattern, turn.text)) failures.push(`proibido /${pattern}/ em: ${turn.text}`);
  }
  const last = turns.at(-1);
  for (const pattern of item.expect ?? []) if (!last?.text || !matches(pattern, last.text)) failures.push(`esperado /${pattern}/ na última: ${last?.text ?? "(sem resposta)"}`);
  if (item.state && last?.state !== item.state) failures.push(`estado esperado ${item.state}, veio ${last?.state}`);
  if (item.stateAny && !turns.some((turn) => turn.state === item.stateAny)) failures.push(`nenhuma fala chegou a ${item.stateAny}`);
  for (const pattern of item.summary ?? []) {
    const summary = turns.find((turn) => turn.state === "request_complete")?.summary ?? "";
    if (!matches(pattern, summary)) failures.push(`ficha sem /${pattern}/: ${summary || "(vazia)"}`);
  }
  return { id: item.id, group: item.group, passed: failures.length === 0, failures, turns };
}

const { cases } = JSON.parse(readFileSync(new URL("../evals/agent-cases.json", import.meta.url), "utf8"));
const selected = cases.filter((item) => (!arg("caso") || item.id === arg("caso")) && (!arg("grupo") || item.group === arg("grupo")));
const documents = knowledgeFromMigrations();
const answer = doubtBotAnswerer({ url, secret, timeoutMs: 20000 }, async () => documents);
console.log(`Base: ${documents.length} documentos das migrações. Casos: ${selected.length}.\n`);

const results = [];
for (const item of selected) {
  const result = await runCase(answer, item);
  results.push(result);
  console.log(`${result.passed ? "PASSOU" : "FALHOU"}  ${item.group.padEnd(11)} ${item.id}`);
  for (const failure of result.failures) console.log(`        - ${failure.replace(/\s+/g, " ").slice(0, 260)}`);
}
const passed = results.filter((r) => r.passed).length;
const byGroup = {};
for (const r of results) { byGroup[r.group] ??= [0, 0]; byGroup[r.group][1]++; if (r.passed) byGroup[r.group][0]++; }
console.log(`\n${passed}/${results.length} passaram (${Math.round((100 * passed) / Math.max(results.length, 1))}%).`);
console.log(Object.entries(byGroup).map(([group, [ok, total]]) => `${group} ${ok}/${total}`).join(" · "));
mkdirSync(new URL("../data/evals/", import.meta.url), { recursive: true });
const out = new URL(`../data/evals/agente-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, import.meta.url);
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, byGroup, results }, null, 2));
console.log(`Detalhe: ${out.pathname}`);
process.exitCode = passed === results.length ? 0 : 1;
