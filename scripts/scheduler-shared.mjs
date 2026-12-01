/**
 * A agenda das rodadas que o LZR dispara sozinho, em horário de Brasília. Função pura: recebe o instante e devolve o
 * que vence naquele minuto — testável sem relógio (`tests/scheduler.test.mjs`).
 *
 * Por que existe: o agendador do GitHub Actions (`.github/workflows/*.yml`), que era o relógio, rodou de 2 a 3 vezes
 * por dia em novembro/2026, quando a agenda pedia a cada 15 minutos. Boas-vindas chegavam horas depois e a pesquisa
 * pós-atendimento (janela de 45 min a 6 h) se perdia. O relógio agora roda junto do servidor, no Railway; o GitHub
 * fica como reserva — repetir uma rodada não repete mensagem (o ledger reserva antes de enviar).
 *
 * Nada aqui liga envio: cada rota confere a própria flag (`FEATURE_*`) e responde "desligada" quando ela está off.
 */

const BRASILIA = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour12: false, weekday: "short", hour: "2-digit", minute: "2-digit" });

/** Dia da semana (0 = domingo), hora e minuto em Brasília. */
export function brasiliaClock(at) {
  const parts = Object.fromEntries(BRASILIA.formatToParts(at).map((part) => [part.type, part.value]));
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  return { weekday, hour: Number(parts.hour) % 24, minute: Number(parts.minute) };
}

/**
 * O que vence neste minuto. Mesma agenda que os workflows tinham:
 * - avisos de rede: a cada 15 min, 08h–20h, todo dia;
 * - boas-vindas e pesquisa: a cada 15 min (deslocado em 7 min), 08h–20h, todo dia;
 * - cobrança: de hora em hora, 09h–17h, segunda a sábado;
 * - auditoria de contratos: de hora em hora (aos 30 min), 07h–20h;
 * - aniversário: 09h10, com reserva às 14h10, todo dia.
 */
export function dueJobs(at) {
  const { weekday, hour, minute } = brasiliaClock(at);
  const jobs = [];
  const day = hour >= 8 && hour <= 20;
  if (day && minute % 15 === 0) jobs.push({ route: "outbound", job: "network" });
  if (day && minute % 15 === 7) jobs.push({ route: "outbound", job: "welcome" }, { route: "outbound", job: "survey" });
  if (minute === 0 && hour >= 9 && hour <= 17 && weekday >= 1 && weekday <= 6) jobs.push({ route: "outbound", job: "billing" });
  if (minute === 30 && hour >= 7 && hour <= 20) jobs.push({ route: "contracts" });
  // Aniversário: às 09h10 e, de reserva, às 14h10 (o ledger não repete quem já recebeu no ano).
  if (minute === 10 && (hour === 9 || hour === 14)) jobs.push({ route: "outbound", job: "birthday" });
  return jobs;
}
