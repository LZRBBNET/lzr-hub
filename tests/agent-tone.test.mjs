import test from "node:test";
import assert from "node:assert/strict";
import { agentTask } from "../lib/platform/agent-playbook-shared.ts";
import { askDoubtBot, checkBotAnswer } from "../lib/platform/doubt-bot-service.ts";

test("instrução da conversa do WhatsApp chega ao modelo e pede resposta natural, contextual e honesta", async () => {
  const seen = [];
  const result = await askDoubtBot({
    url: "https://example.test/whatsapp", secret: "teste-local-apenas-fixture",
    fetcher: async (_url, init) => {
      seen.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ reply: "não usado", answer: "Entendi. Você conseguiu pagar pelo Pix ou foi no boleto?", state: "ongoing" }) };
    },
  }, {
    question: "Eu paguei, mas continuo sem internet.",
    intent: "financial_payment",
    history: [{ role: "customer", content: "A luz vermelha acendeu." }],
    task: agentTask("financial_payment"),
  }, []);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mode, "agent");
  assert.match(seen[0].task, /português do Brasil.*conversa de WhatsApp/i);
  assert.match(seen[0].task, /Responda ao ponto principal primeiro/);
  assert.match(seen[0].task, /uma pergunta por vez/i);
  assert.match(seen[0].task, /sem fingir que é uma pessoa/);
  assert.match(seen[0].task, /Não invente pagamento recebido.*visita, O\.S\./);
  assert.match(seen[0].task, /pessoa diz que pagou, acolha o relato sem confirmar/);
  assert.equal(seen[0].history[0].text, "A luz vermelha acendeu.");
  assert.equal(result.kind, "answer");
});

test("roteiro de desbloqueio não promete rapidez nem exige frase exata", () => {
  const task = agentTask("financial_unlock");
  assert.match(task, /Só atribua o bloqueio a fatura em atraso se os dados do sistema confirmarem/);
  assert.match(task, /sem exigir uma frase específica e sem prometer hora de liberação/);
  assert.doesNotMatch(task, /a internet volta na hora|cliente deve escrever/);
});

test("validação do texto rejeita falsa identidade humana e mantém respostas honestas", () => {
  for (const claim of ["Sim, sou uma pessoa de verdade.", "Eu sou humana.", "Olá! Sou uma atendente humana da BBNET."]) {
    assert.equal(checkBotAnswer(claim).ok, false, claim);
  }
  for (const answer of ["Sou a assistente virtual da BBNET.", "Não sou humana. Sou a assistente virtual da BBNET.", "Se precisar, a equipe da BBNET confere com você."]) {
    assert.deepEqual(checkBotAnswer(answer), { ok: true, text: answer });
  }
  assert.equal(checkBotAnswer("Já abri uma ordem de serviço.").ok, false);
});
