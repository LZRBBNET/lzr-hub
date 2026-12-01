import { isAiSender } from "./conversation-state-shared.ts";

/**
 * Teto de respostas da IA por número. Cada resposta custa uma chamada ao modelo; sem teto, quem manda mensagem sem parar
 * (robô, teste, brincadeira, as "50 mil por mês") gasta o crédito de todo mundo. Uma conversa de suporte real usa ~10
 * respostas: 30 por hora e 150 por dia ficam muito acima disso e ainda cortam o abuso em minutos.
 *
 * Passou do teto, a IA avisa **uma vez** que a equipe continua e deixa as falas seguintes guardadas, sem resposta, até a
 * janela esvaziar. A conversa fica na fila (o cliente falou por último): no horário, alguém vê.
 */
export const AI_REPLIES_PER_HOUR = 30;
export const AI_REPLIES_PER_DAY = 150;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const AI_LIMIT_TEXT = "Recebi muitas mensagens em pouco tempo, então vou dar uma pausa nas respostas automáticas. Fica tranquilo: a equipe da BBNET vê a sua conversa e continua com você por aqui 💚";

export type AiLimit = { window: "hour" | "day"; count: number; noticeSent: boolean };

/** Quantas respostas da IA saíram na última hora e no último dia; `undefined` = dentro do teto. */
export function aiReplyLimit(rows: Array<{ role: string; sentBy?: string | null; createdAt?: string; content: string }>, now: number): AiLimit | undefined {
  let hour = 0, day = 0, hourNotice = false, dayNotice = false;
  for (const row of rows) {
    if (row.role !== "agent" || !isAiSender(row.sentBy ?? undefined)) continue;
    const at = Date.parse(row.createdAt ?? "");
    if (!Number.isFinite(at) || at > now) continue;
    const age = now - at;
    if (age > DAY) continue;
    const notice = row.content.startsWith(AI_LIMIT_TEXT);
    day++; if (notice) dayNotice = true;
    if (age <= HOUR) { hour++; if (notice) hourNotice = true; }
  }
  if (day >= AI_REPLIES_PER_DAY) return { window: "day", count: day, noticeSent: dayNotice };
  if (hour >= AI_REPLIES_PER_HOUR) return { window: "hour", count: hour, noticeSent: hourNotice };
  return undefined;
}
