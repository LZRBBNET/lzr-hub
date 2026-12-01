/**
 * O que o Railway roda (`npm start`, depois das migrações): sobe o servidor (`vinext start`) e, no mesmo processo,
 * o relógio das rodadas agendadas (`scheduler-shared.mjs`). Feito em Node, e não com `&` no package.json, porque no
 * Windows o `npm start` usa o cmd, onde `&` não põe nada em segundo plano.
 *
 * O relógio chama as rotas do próprio servidor (127.0.0.1) com os mesmos segredos que o agendamento do GitHub usa
 * (`OUTBOUND_JOB_SECRET`, `CONTRACT_AUDIT_JOB_SECRET`). Sem o segredo, aquela rodada não é chamada. `SCHEDULER_DISABLED=true`
 * desliga o relógio inteiro. Do retorno, o log guarda só contagens — as rotas não devolvem dado de cliente.
 */
import { spawn } from "node:child_process";
import { dueJobs } from "./scheduler-shared.mjs";

const port = process.env.PORT || "3000";
// Sem shell no Linux (Railway): o SIGTERM do deploy chega direto ao servidor. No Windows o npx é um .cmd e precisa de shell.
const windows = process.platform === "win32";
const server = spawn(windows ? "npx.cmd" : "npx", ["vinext", "start"], {
  stdio: "inherit", shell: windows,
  env: { ...process.env, WRANGLER_LOG_PATH: ".wrangler/wrangler.log" },
});
server.on("exit", (code, signal) => { process.exit(code ?? (signal ? 1 : 0)); });
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { server.kill(signal); });

const secrets = { outbound: process.env.OUTBOUND_JOB_SECRET?.trim(), contracts: process.env.CONTRACT_AUDIT_JOB_SECRET?.trim() };
const enabled = process.env.SCHEDULER_DISABLED !== "true" && (secrets.outbound || secrets.contracts);

async function fire(task) {
  const secret = secrets[task.route];
  if (!secret) return;
  const path = task.route === "outbound" ? "/api/jobs/outbound" : "/api/audit/contracts";
  const body = task.route === "outbound" ? { job: task.job } : { action: "run" };
  const label = task.route === "outbound" ? task.job : "contract-audit";
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST", headers: { "content-type": "application/json", "x-job-secret": secret },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5 * 60_000),
    });
    const text = (await response.text()).slice(0, 400);
    console.log(`[relógio] ${label}: HTTP ${response.status} ${text}`);
  } catch (error) {
    console.log(`[relógio] ${label}: falhou (${error?.name ?? "erro"}) — a próxima rodada tenta de novo`);
  }
}

if (enabled) {
  console.log("[relógio] rodadas agendadas ligadas (boas-vindas, pesquisa, avisos, cobrança, auditoria de contratos)");
  let lastMinute = -1;
  // Confere a cada 20 s e dispara uma vez por minuto: um tique atrasado não pula o minuto, e nenhum minuto roda duas vezes.
  setInterval(() => {
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60_000);
    if (minute === lastMinute) return;
    lastMinute = minute;
    // As rodadas da mesma hora vão uma depois da outra: dividem o limite por minuto do IXC.
    const tasks = dueJobs(now);
    if (tasks.length) void tasks.reduce((chain, task) => chain.then(() => fire(task)), Promise.resolve());
  }, 20_000).unref();
} else {
  console.log("[relógio] desligado (sem segredo de rodada ou SCHEDULER_DISABLED=true)");
}
