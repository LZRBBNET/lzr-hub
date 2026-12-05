import { createHash } from "node:crypto";
import { analyzeIntent } from "../agent/pipeline.ts";
import { trustScopeStage } from "./trust-unlock-stage.ts";
import { visitAddressForms, type VisitAddressProof } from "./visit-address-shared.ts";
import { multiContractOutageQuestion, type ConnectionDiagnosis } from "./connection-diagnosis-shared.ts";

type Incoming = { phone: string; kind: string; text?: string; canonicalSender?: boolean; phoneNumberId?: string; messageId: string; sentAt?: string };
export type PilotWindow = { from: number; until: number; senderHash: string; customer: string };

export function ownerSupportPilotCustomer(window: PilotWindow, env: Record<string, string | undefined>, message: Incoming, receiver?: string, now = Date.now()): string | undefined {
  if (env.FEATURE_META_TECHNICAL_REPLY_PAUSED !== "true" || env.FEATURE_BILLING_REMINDERS !== "false" ||
      window.until - window.from > 20 * 60_000 || !(window.from <= Date.parse(message.sentAt ?? "") && now < window.until) ||
      env.META_VISIT_ADDRESS_TEST_CUSTOMER_ID !== window.customer ||
      env.META_VISIT_ADDRESS_TEST_SENDER !== message.phone || !/^55[1-9]\d{9}$/.test(message.phone) ||
      createHash("sha256").update(message.phone).digest("hex") !== window.senderHash ||
      trustScopeStage({ kind: message.kind, transcribed: false, senderVerified: message.canonicalSender === true,
        receiver: message.phoneNumberId, expectedReceiver: receiver, id: message.messageId, sentAt: message.sentAt }, now) !== "eligible") return;
  return window.customer;
}

export function ownerSupportPilot(window: PilotWindow, env: Record<string, string | undefined>, message: Incoming, receiver?: string, now = Date.now()): string | undefined {
  const customer = ownerSupportPilotCustomer(window, env, message, receiver, now);
  if (!customer) return;
  const text = message.text?.trim() ?? "";
  if (!text || text.length > 250) return;
  if (/\b(?:bbtv|cdntv|zapping|televis[aã]o|tv)\b/i.test(text) && !/\b(?:todos|casa toda|celular|computador|roteador|ONU)\b/i.test(text)) return;
  const inferred = analyzeIntent(text);
  if (inferred.intent === "technical_no_connection" && inferred.confidence >= 0.9) return customer;
}

// Não interceptar CPF, cobrança, outra intenção ou mensagem anterior à pergunta.
export function isPilotAddressReply(text: string, sentAt: string | undefined, askedAt: number, now = Date.now()): boolean {
  const inbound = Date.parse(sentAt ?? "");
  if (!Number.isFinite(askedAt) || !(Math.floor(askedAt / 1000) * 1000 < inbound && inbound <= now && now - askedAt < 8 * 60_000)) return false;
  if (text.length > 250) return false;
  return visitAddressForms(text).some(({ address }) => {
    const main = address.trim();
    if (/\b(?:pix|cpf|fatura|boleto|paguei|desbloqueio|senha)\b|https?:|\d{7,}/i.test(main)) return false;
    return main.length >= 5 && main.length <= 110 && /\p{L}{2}/u.test(main) &&
      /^[\p{L}\p{M}0-9 ,.'’º°-]+(?:\/n[.!,]?)?$/iu.test(main) &&
      /(?:^|[\s,])(?:\d{1,6}[a-z]?|s\/n)[.!,]?$/i.test(main);
  });
}

export async function readonlyAddressDiagnosis(text: string, confirm: (text: string) => Promise<VisitAddressProof | undefined>,
    diagnose: (proof: VisitAddressProof) => Promise<ConnectionDiagnosis | undefined>, stillActive: () => boolean) {
  const mismatch = { code: "address_unconfirmed", text: "Não consegui localizar um único contrato com essa rua e número. Não consultei o sinal de outro endereço nem abri O.S." };
  if (!stillActive()) return mismatch;
  const proof = await confirm(text).catch(() => undefined);
  if (!proof || !stillActive()) return mismatch;
  const scoped = await diagnose(proof).catch(() => undefined);
  if (!scoped || scoped.visitContractId !== proof.contractId) return {
    code: "address_no_read", text: "Identifiquei o contrato pelo endereço, mas não consegui confirmar o sinal daquele login no IXC. Não abri O.S.",
  };
  const finding = readonlySupportResult(scoped);
  return { code: "address_" + finding.code, text: "Conferi só o contrato do endereço informado. " + finding.text };
}

export function readonlySupportResult(diagnosis: ConnectionDiagnosis | undefined) {
  const count = diagnosis?.visitActiveContracts ?? 0;
  if (count > 1) return { code: "multiple", text: multiContractOutageQuestion(diagnosis?.visitMultiConnectionFinding) };
  if (diagnosis?.visitContractId && diagnosis.visitEvidence?.contractId === diagnosis.visitContractId) {
    if (diagnosis.visitEvidence.signal === "missing" && diagnosis.signal?.afterDrop === true) return { code: "optical_loss", text: "O IXC registrou falta de sinal após a queda, no login desse contrato. Neste teste eu só consultei o sinal, não abri O.S." };
    if (diagnosis.verdict === "online") return { code: "connected", text: "O IXC mostra o login conectado agora. A falta de internet acontece em todos os aparelhos ou só em um?" };
  }
  return { code: "inconclusive", text: diagnosis?.verdict === "blocked" ? "O IXC indica um bloqueio, mas isso não confirma o estado do sinal. Nesta consulta não abri O.S." : "Não consegui confirmar o estado do sinal no IXC. Nesta consulta não abri O.S." };
}
