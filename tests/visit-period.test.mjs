import test from "node:test";
import assert from "node:assert/strict";
import { visitPeriodQuestion, asksVisitPeriod, visitPeriodChoice, withLocalVisitPeriod } from "../lib/platform/triage-shared.ts";

test("usa o horário de Sergipe e não promete agendamento", () => {
  const q = (stamp) => visitPeriodQuestion(new Date(stamp));
  assert.match(q("2026-12-04T14:59:59Z"), /manhã ou tarde/);
  assert.match(q("2026-12-04T15:00:00Z"), /à tarde ou de manhã em outro dia/);
  assert.match(q("2026-12-04T20:59:59Z"), /à tarde ou de manhã em outro dia/);
  assert.match(q("2026-12-04T21:00:00Z"), /em outro dia/);
  assert.match(q("2026-12-05T16:00:00Z"), /em outro dia/);
  for (const stamp of ["2026-12-04T14:00:00Z", "2026-12-04T16:00:00Z", "2026-12-05T16:00:00Z"])
    assert.equal(asksVisitPeriod(q(stamp)), true);
});
test("corrige a pergunta do modelo e mantém a mensagem anterior", () => {
  const afternoon = new Date("2026-12-04T15:06:00Z");
  const before = "Recebi sua localização, obrigado! 📍 Pra visita, qual o melhor período: manhã ou tarde?";
  assert.match(withLocalVisitPeriod(before, afternoon), /^Recebi sua localização, obrigado! A manhã de hoje já passou/);
  assert.equal(withLocalVisitPeriod("A equipe vai conferir por aqui.", afternoon), "A equipe vai conferir por aqui.");
});

test("período ambíguo não confirma a abertura", () => {
  assert.equal(visitPeriodChoice("Prefiro à tarde."), "tarde");
  assert.equal(visitPeriodChoice("Pode ser de manhã"), "manhã");
  assert.equal(visitPeriodChoice("tanto faz"), "qualquer");
  for (const [label, period] of [["depois do almoço", "tarde"], ["amanhã cedo", "manhã"], ["sem preferência", "qualquer"]])
    assert.equal(visitPeriodChoice(label), period);
  for (const label of ["não posso à tarde", "qual o horário?", "valeu", "manhã ou tarde", "amanhã cedo na Rua B, 18", "depois do almoço não"])
    assert.equal(visitPeriodChoice(label), undefined);
});
