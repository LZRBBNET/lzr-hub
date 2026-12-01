import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { channelMessages } from "@/db/schema";
import { maskDocuments } from "@/lib/platform/invoice-self-service-shared";
import { logUnauthenticatedAction } from "@/lib/platform/audit-log";
import { authorize } from "@/lib/platform/session-guard";

/**
 * Limpeza de CPF/CNPJ que ficou gravado em conversas antes de 01/12/2026, quando o canal passou a gravar
 * "[documento omitido]" (`maskDocuments`). Mesma regra: só some documento que fecha os dígitos verificadores, e nunca
 * número com cara de protocolo. `dryRun: true` conta sem mudar nada. Só quem administra; a auditoria guarda só contagens.
 */
export async function POST(request: Request) {
  const guard = await authorize(request, "users.manage");
  if (!guard.allowed) return NextResponse.json({ error: guard.error }, { status: guard.status });
  const body = await request.json().catch(() => ({})) as { dryRun?: unknown };
  const dryRun = body.dryRun === true;
  const db = await getDb();
  // O banco só filtra quem tem uma sequência com tamanho de CPF/CNPJ; a regra (dígitos verificadores) roda aqui.
  const rows: Array<{ id: string; content: string }> = await db.select({ id: channelMessages.id, content: channelMessages.content }).from(channelMessages)
    .where(sql`${channelMessages.content} ~ '[0-9]{3}[.[:space:]]?[0-9]{3}[.[:space:]]?[0-9]{3}[-[:space:]]?[0-9]{2}|[0-9]{2}[.[:space:]]?[0-9]{3}[.[:space:]]?[0-9]{3}[/[:space:]]?[0-9]{4}[-[:space:]]?[0-9]{2}'`);
  const changed = rows.map((row) => ({ id: row.id, masked: maskDocuments(row.content) })).filter((row, index) => row.masked !== rows[index].content);
  if (!dryRun) {
    for (const row of changed) await db.update(channelMessages).set({ content: row.masked }).where(eq(channelMessages.id, row.id));
    await logUnauthenticatedAction({
      action: "privacy.mask_documents", entity: "channel_messages", result: "ok", correlationId: randomUUID(), actor: guard.user,
      reason: `Documento (CPF/CNPJ) trocado por "[documento omitido]" em ${changed.length} mensagem(ns) gravada(s); ${rows.length} conferida(s).`,
    }).catch(() => undefined);
  }
  return NextResponse.json({ dryRun, checked: rows.length, masked: changed.length });
}
