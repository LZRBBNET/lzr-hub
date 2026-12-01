import test from "node:test";
import assert from "node:assert/strict";
import { brasiliaClock, dueJobs } from "../scripts/scheduler-shared.mjs";

// Horário de Brasília = UTC-3 (sem horário de verão).
const at = (iso) => new Date(iso);
const names = (date) => dueJobs(at(date)).map((task) => task.job ?? task.route);

test("relógio: hora de Brasília, não UTC", () => {
  assert.deepEqual(brasiliaClock(at("2026-12-01T11:07:00Z")), { weekday: 2, hour: 8, minute: 7 });
});

test("relógio: boas-vindas e pesquisa a cada 15 min (7, 22, 37, 52), avisos de rede em 0/15/30/45, das 8h às 20h", () => {
  assert.deepEqual(names("2026-12-01T11:07:00Z"), ["welcome", "survey"]);
  assert.deepEqual(names("2026-12-01T11:52:00Z"), ["welcome", "survey"]);
  assert.deepEqual(names("2026-12-01T11:15:00Z"), ["network"]);
  assert.deepEqual(names("2026-12-01T10:52:00Z"), [], "07h52: ainda não");
  assert.deepEqual(names("2026-12-02T00:07:00Z"), [], "21h07: já não");
  assert.deepEqual(names("2026-12-01T11:08:00Z"), []);
});

test("relógio: cobrança de hora em hora 9h–17h, segunda a sábado; auditoria de contratos aos 30 min, 7h–20h", () => {
  assert.deepEqual(names("2026-12-01T12:00:00Z"), ["network"], "terça 9h: cobrança suspensa");
  assert.deepEqual(names("2026-12-05T20:00:00Z"), ["network"], "sábado 17h: cobrança suspensa");
  assert.deepEqual(names("2026-12-05T21:00:00Z"), ["network"], "sábado 18h: sem cobrança");
  assert.deepEqual(names("2026-12-05T12:00:00Z").includes("billing"), false);
  assert.deepEqual(names("2026-12-06T12:00:00Z"), ["network"], "domingo: sem cobrança");
  assert.deepEqual(names("2026-12-01T10:30:00Z"), ["contracts"], "07h30");
  assert.deepEqual(names("2026-12-01T23:30:00Z"), ["network", "contracts"], "20h30");
});

test("relógio: aniversário às 09h10 e reserva às 14h10", () => {
  assert.deepEqual(names("2026-12-01T12:10:00Z"), ["birthday"]);
  assert.deepEqual(names("2026-12-01T17:10:00Z"), ["birthday"]);
});
