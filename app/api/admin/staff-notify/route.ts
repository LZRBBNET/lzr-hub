import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getDb } from "@/db";
import { logUnauthenticatedAction } from "@/lib/platform/audit-log";
import { authorize } from "@/lib/platform/session-guard";
import { metaSendConfigFromEnv, sendTemplateMessage } from "@/lib/integrations/meta/cloud-client";
import { DbOutboundRepository } from "@/lib/platform/outbound-service";
import { DbStaffNotifyRepository, notifyOsOpened, osNoticeParams, recipientsFor, validateRecipients, type StaffRecipient } from "@/lib/platform/staff-notify-service";
import { TEMPLATES } from "@/lib/platform/outbound-shared";

/**
 * Gerentes que recebem o aviso de OS aberta pela IA. GET lista; PUT `{recipients: [{name, phone}]}` troca a lista
 * inteira (vazia desliga); POST `{action: "test", dryRun?}` manda um aviso de teste (OS "TESTE") a todos — só depois
 * de o modelo `lzr_os_aberta_pela_ia_v1` estar aprovado na Meta. Tudo exige `users.manage` e vai para a auditoria.
 * Os números ficam no banco, não no código: o repositório é público.
 */
export async function GET(request: Request) {
  const guard = await authorize(request, "users.manage");
  if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
  try {
    const recipients = await new DbStaffNotifyRepository(await getDb()).list();
    return NextResponse.json({ recipients, template: TEMPLATES.staffOsOpened.name });
  } catch {
    return NextResponse.json({ error: "Banco indisponível" }, { status: 503 });
  }
}

export async function PUT(request: Request) {
  const guard = await authorize(request, "users.manage");
  if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
  const body = await request.json().catch(() => null) as { recipients?: unknown } | null;
  const checked = validateRecipients(body?.recipients);
  if (!checked.ok) return NextResponse.json({ error: checked.reason }, { status: 400 });
  try {
    await new DbStaffNotifyRepository(await getDb()).replaceAll(checked.recipients, guard.user?.email ?? "desconhecido");
  } catch {
    return NextResponse.json({ error: "Banco indisponível" }, { status: 503 });
  }
  await logUnauthenticatedAction({
    action: "staff_notify.replace", entity: "staff_notify_recipients", result: "ok", actor: guard.user,
    reason: `Gerentes que recebem o aviso de OS aberta pela IA: ${checked.recipients.length}.`,
  }).catch(() => undefined);
  return NextResponse.json({ saved: checked.recipients.length });
}

export async function POST(request: Request) {
  const guard = await authorize(request, "users.manage");
  if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
  const body = await request.json().catch(() => null) as { action?: string; dryRun?: boolean; city?: string; technician?: string } | null;
  if (body?.action !== "test") return NextResponse.json({ error: "Informe action: test" }, { status: 400 });
  // `city`/`technician` simulam a OS, para conferir qual equipe recebe (com dryRun, nada é enviado).
  const notice = { orderId: String(Date.now()).slice(-6), intent: "technical_no_connection", customerId: "0", protocol: "TESTE",
    cityName: typeof body.city === "string" ? body.city.slice(0, 80) : undefined, technicianName: typeof body.technician === "string" ? body.technician.slice(0, 120) : undefined };
  if (body.dryRun) {
    const route = recipientsFor((await new DbStaffNotifyRepository(await getDb()).list()).filter((row: StaffRecipient) => row.active), notice);
    return NextResponse.json({ dryRun: true, template: TEMPLATES.staffOsOpened.name, params: osNoticeParams(notice, { name: "Teste", city: "Cidade de teste" }),
      by: route.by, to: route.rows.map((row) => `${row.name} (${row.team || "sem equipe"})`) });
  }
  const sendConfig = metaSendConfigFromEnv();
  if (!sendConfig) return NextResponse.json({ error: "Envio pela Meta não configurado" }, { status: 503 });
  const db = await getDb();
  const report = await notifyOsOpened({
    recipients: new DbStaffNotifyRepository(db), ledger: new DbOutboundRepository(db),
    send: (input) => sendTemplateMessage(sendConfig, input), contact: async () => ({ name: "Teste", city: "Cidade de teste" }),
  }, notice);
  await logUnauthenticatedAction({ action: "staff_notify.test", entity: "staff_notify_recipients", result: report.failed ? "partial" : "ok", actor: guard.user, correlationId: randomUUID(),
    reason: `Aviso de teste de OS aos gerentes: ${report.sent} enviado(s), ${report.failed} falha(s).` }).catch(() => undefined);
  return NextResponse.json(report);
}
