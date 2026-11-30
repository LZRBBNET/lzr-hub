import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { knowledgeFromMigrations } from "../scripts/knowledge-from-migrations.mjs";

test("eval: a base lida das migrações é a que a produção tem (inserções e trocas condicionais)", () => {
  const docs = new Map(knowledgeFromMigrations().map((doc) => [doc.id, doc]));
  assert.ok(docs.size >= 22, `${docs.size} documentos`);
  assert.match(docs.get("kb-padrao-planos").content, /R\$ 69,90/, "0031 aplicada sobre a 0022");
  assert.match(docs.get("kb-lojas-por-cidade").content, /^Itabaiana: não tem loja/m, "0028 → 0029 → 0030");
  assert.match(docs.get("kb-padrao-senha-wifi").content, /traga o roteador e a fonte/, "0027");
});

test("eval: todo caso tem assunto válido, falas e alguma regra, e as regras compilam", () => {
  const { cases } = JSON.parse(readFileSync(new URL("../evals/agent-cases.json", import.meta.url), "utf8"));
  const ids = new Set();
  for (const item of cases) {
    assert.ok(!ids.has(item.id), `id repetido ${item.id}`); ids.add(item.id);
    assert.ok(Array.isArray(item.turns) && item.turns.length > 0, item.id);
    assert.ok(item.expect || item.forbid || item.state || item.stateAny, `${item.id} sem regra`);
    for (const pattern of [...(item.expect ?? []), ...(item.forbid ?? []), ...(item.summary ?? [])]) new RegExp(pattern, "i");
  }
});
