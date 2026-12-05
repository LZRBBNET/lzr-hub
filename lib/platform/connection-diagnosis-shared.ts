import type { VisitAddressProof } from "./visit-address-shared.ts";

/**
 * Diagnóstico de "sem internet / lenta": o que os bots de provedor fazem antes
 * de abrir chamado (SimplesDesk, Talqui, ConectaAI) — contrato bloqueado? login
 * online? massiva na região? já tem OS aberta?
 *
 * Regras puras, sem IXC nem banco: entram os dados já lidos e sai o veredito com
 * o próximo passo. Fica gravado no atendimento e aparece ao atendente; a IA
 * ainda não age por ele (fase de observação).
 *
 * Nenhum código do IXC é traduzido por palpite: o que não está na tabela abaixo
 * aparece como "código X".
 */

/** Nunca se infere um vínculo cruzando o melhor sinal com o login mais recente. */
export function scopeVisitDiagnosis(data: DiagnosisInput, confirmed: Pick<VisitAddressProof, "contractId" | "loginId">): DiagnosisInput {
  const activeLogins = data.logins.filter(row => row.contractId === confirmed.contractId && row.active !== false);
  const exact = activeLogins.length === 1 && activeLogins[0].id === confirmed.loginId ? activeLogins : [];
  return {
    ...data,
    contracts: data.contracts.filter(row => row.id === confirmed.contractId),
    logins: exact,
    fiber: exact.length ? data.fiber?.filter(row => row.loginId === confirmed.loginId) : [],
    openServiceOrders: data.openServiceOrders.filter(row => row.status !== "F" && row.status !== "C" &&
      (!row.contractId || row.contractId === "0" || row.contractId === confirmed.contractId)),
  };
}

export interface DiagnosisInput {
  logins: Array<{ id: string; contractId?: string; online: boolean | null; neverConnected?: boolean; active?: boolean; addressSource?: string; hasCoordinates?: boolean; lastConnectedAt?: string; lastDisconnectedAt?: string; disconnectReason?: string; neighborhood?: string }>;
  contracts: Array<{ id: string; status: string; internetStatus: string; trustUnlockActive: boolean; hasCoordinates?: boolean }>;
  /** O cadastro do cliente tem latitude e longitude (`undefined` = não deu para ler). */
  customerHasCoordinates?: boolean;
  openServiceOrders: Array<{ id: string; status: string; subjectId?: string; contractId?: string; openedAt?: string }>;
  /** Sinal óptico da ONU, em dBm. `null` = sem leitura. */
  fiber?: Array<{ loginId: string; rxDbm: number | null; txDbm: number | null; readAt?: string; explicitNoSignal?: boolean }>;
}

/**
 * Faixas do sinal recebido pela ONU (GPON). Referência de campo, não norma: cada
 * fabricante define o seu limite, mas acima de -25 dBm é bom, entre -25 e -27 é limite
 * e abaixo de -27 dá erro, lentidão e queda — é caso de técnico, não de reinício.
 * Medido na base da BBNET em 18/11/2026: a maioria entre -17 e -25; uma em -30,96.
 */
export const SIGNAL_BORDERLINE = -25;
export const SIGNAL_CRITICAL = -27;
export type SignalLevel = "good" | "borderline" | "critical" | "none";
/** `afterDrop`: com o login fora, se a leitura é posterior à queda (`undefined` quando não dá para comparar ou o login está no ar). */
export interface FiberSignal { rxDbm: number | null; level: SignalLevel; readAt: string | null; afterDrop?: boolean }
/** Até quanto tempo uma leitura da fibra conta como "agora" (o IXC lê a cada ~30 min). */
export const SIGNAL_FRESH_MS = 60 * 60_000;

export function signalLevel(rxDbm: number | null): SignalLevel {
  if (rxDbm === null) return "none";
  if (rxDbm < SIGNAL_CRITICAL) return "critical";
  if (rxDbm < SIGNAL_BORDERLINE) return "borderline";
  return "good";
}
const dbmText = (value: number) => `${value.toFixed(2).replace(".", ",")} dBm`;

export interface ActiveIncident { title: string; city: string; neighborhood: string; startedAt: string }

/** `not_active`: o contrato ainda não está ativo (pré-contrato, aguardando assinatura) — não é defeito, é ativação. */
export type DiagnosisVerdict = "blocked" | "not_active" | "offline" | "online" | "unknown";

export interface ConnectionDiagnosis {
  at: string;
  verdict: DiagnosisVerdict;
  /** O que foi constatado, em frases para quem atende. */
  facts: string[];
  /** O que a IA faria — ou o que o atendente deve fazer. */
  next: string;
  trustUnlockEligible: boolean;
  openServiceOrderId: string | null;
  /** Com vínculo conhecido ao contrato afetado; ausente se o endereço ainda não está confirmado. */
  visitExistingOrder?: { id: string; contractId: string };
  visitOrderLinkUnknown?: boolean;
  incident: ActiveIncident | null;
  /** Sinal da fibra na ONU; `null` quando o IXC não tem o dado (cliente sem fibra, leitura que falhou). */
  signal?: FiberSignal | null;
  /** Evidência para uma decisão automática no endereço certo; ausente se houver ambiguidade. */
  visitOpticalEvidence?: { contractId: string; loginId: string; readAt: string; signal: "missing" | "critical" | "reaching";
    /**
     * Ausente = leitura óptica da ONU. `carrier_loss` = não há leitura que prove nada, mas o concentrador registrou a queda
     * do login como perda de portadora (Lost-Carrier) e ele continua fora: o link físico caiu (fibra OU ONU sem energia).
     * `readAt` é o horário da queda; quem decide se vale agora é `currentOpticalEvidence`, não a idade da queda.
     */
    basis?: "carrier_loss" };
  visitEvidence?: { contractId: string; signal: "missing" | "critical" | "reaching" };
  visitTroubleshooting?: boolean;
  visitContractId?: string;
  visitActiveContracts?: number;
  /** Sinal agregado para acolher o relato, não seleciona endereço nem autoriza O.S. */
  visitMultiConnectionFinding?: "optical_loss" | "disconnected";
  visitAddressPromptAt?: string;
  visitAwaitingPeriod?: boolean;
  visitStoppedBeforeWriteAt?: string;
  visitAddressAttempts?: number;
  visitAddressProof?: Omit<VisitAddressProof, "pin">;
  visitPinWasProvided?: boolean;
  visitAwaitingFinalPin?: boolean;
  /**
   * O endereço que a OS vai usar (o que o login manda: S cliente, C contrato, senão o próprio login, como `addressSourceOf`)
   * não tem coordenadas no IXC: a IA pede a localização pelo WhatsApp antes da visita. Ausente = tem, ou não deu para saber.
   */
  needsLocation?: boolean;
}

/** Uma sessão desconectada ou sem amostra não é uma medição da fibra. */
export function signalAtHome(diagnosis: ConnectionDiagnosis | null | undefined, now = Date.now()): "missing" | "reaching" | undefined {
  if (!diagnosis || diagnosis.verdict === "blocked" || diagnosis.verdict === "not_active" || diagnosis.verdict === "unknown" || diagnosis.incident || diagnosis.openServiceOrderId) return undefined;
  const optical = diagnosis.visitOpticalEvidence;
  // Perda de portadora não é leitura da fibra: aqui ela não promete técnico sozinha (a ONU pode só estar sem energia).
  if (optical?.basis === "carrier_loss") return undefined;
  const stamp = ixcStamp(optical?.readAt);
  if (!optical || !Number.isFinite(stamp) || stamp > now || now - stamp > SIGNAL_FRESH_MS) return undefined;
  return optical.signal === "reaching" ? "reaching" : "missing";
}

/** Uma queda por perda de portadora vale como evidência por até 24 h, desde que a sessão tenha sido lida há pouco. */
export const CARRIER_LOSS_FRESH_MS = 24 * 60 * 60_000;

/**
 * A evidência do endereço ainda vale para decidir agora? Leitura óptica: 60 min (`SIGNAL_FRESH_MS`). Perda de portadora:
 * a queda é de horas atrás por natureza, então o que precisa ser recente é a leitura do estado do login (`diagnosis.at`).
 */
export function currentOpticalEvidence(diagnosis: ConnectionDiagnosis | null | undefined, now = Date.now()): ConnectionDiagnosis["visitOpticalEvidence"] | undefined {
  const optical = diagnosis?.visitOpticalEvidence;
  if (!diagnosis || !optical) return undefined;
  const readAt = ixcStamp(optical.readAt);
  if (!Number.isFinite(readAt) || readAt > now) return undefined;
  if (optical.basis !== "carrier_loss") return now - readAt <= SIGNAL_FRESH_MS ? optical : undefined;
  const observed = Date.parse(diagnosis.at);
  return Number.isFinite(observed) && observed <= now && now - observed <= SIGNAL_FRESH_MS && readAt <= observed && observed - readAt <= CARRIER_LOSS_FRESH_MS
    ? optical : undefined;
}

/** O que dizer ao cliente sobre a evidência: a perda de portadora nunca é descrita como "falta de sinal". */
export function opticalFindingText(evidence: { signal: "missing" | "critical" | "reaching"; readAt?: string; basis?: "carrier_loss" }): string {
  if (evidence.basis === "carrier_loss") return `O IXC registra que a conexão desse endereço caiu${evidence.readAt ? ` em ${when(evidence.readAt)}` : ""} por perda do link com a fibra e ainda não voltou.`;
  return evidence.signal === "missing" ? "O IXC mostrou que o sinal não está chegando ao seu endereço."
    : evidence.signal === "critical" ? "O IXC mostrou que o sinal da fibra está muito fraco." : "Entendi, não resolveu com os testes no aparelho.";
}

/** `status_internet` do contrato, como aparece no IXC. */
export const INTERNET_STATUS: Record<string, string> = {
  A: "ativo", D: "desativado", CM: "bloqueado manualmente", CA: "bloqueado automaticamente",
  FA: "financeiro em atraso", AA: "aguardando assinatura",
};
const BLOCKED = new Set(["CM", "CA", "FA"]);
/** Assuntos de OS técnica da BBNET (os mesmos que a IA abre: 9/14 sem internet, 116 lenta, 118 quedas, 49 roteador/ONU). */
export const TECHNICAL_OS_SUBJECTS: ReadonlySet<string> = new Set(["9", "14", "116", "118", "49"]);
/** `status` do contrato no IXC. */
export const CONTRACT_STATUS: Record<string, string> = { A: "ativo", P: "pré-contrato", I: "inativo", N: "negativado", D: "desistiu" };
/** Bloqueio por atraso: é o que o desbloqueio de confiança resolve. Bloqueio manual é decisão de alguém. */
const DEBT_BLOCK = new Set(["CA", "FA"]);

const normalize = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const statusLabel = (code: string) => INTERNET_STATUS[code] ?? `código ${code || "vazio"}`;
const when = (value?: string) => (value ? value.replace(/^(\d{4})-(\d{2})-(\d{2})\s?(\d{2}:\d{2})?.*$/, (_m, y, mo, d, hm) => `${d}/${mo}/${y}${hm ? ` ${hm}` : ""}`) : "sem data");

function ixcStamp(value?: string): number {
  const stamp = value?.trim().replace(" ", "T") ?? "";
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(stamp)
    ? Date.parse(stamp + "-03:00") : Date.parse(stamp);
}

export function diagnoseConnection(input: DiagnosisInput, incidents: ActiveIncident[], now = Date.now()): ConnectionDiagnosis {
  const facts: string[] = [];
  // Contrato: os ativos primeiro e, entre eles, o que tem a conexão fora (é o "sem internet"). Sem ativo, o pré-contrato
  // (o cliente ainda não tem internet: aguarda assinatura ou instalação), senão o mais novo.
  const loginsOf = (contractId: string) => input.logins.filter((l) => l.contractId === contractId && l.active !== false);
  const down = (contractId: string) => loginsOf(contractId).some((l) => l.online !== true);
  const activeContracts = input.contracts.filter((c) => c.status === "A");
  const contract = activeContracts.find((c) => down(c.id)) ?? activeContracts[0]
    ?? input.contracts.find((c) => c.status === "P") ?? input.contracts[0];
  // Login do contrato: o que está fora primeiro, depois o que nunca conectou, depois o conectado.
  const own = contract ? loginsOf(contract.id) : [];
  const login = own.find((l) => l.online === false && !l.neverConnected) ?? own.find((l) => l.online === false) ?? own[0]
    ?? (contract ? undefined : input.logins[0]);
  const notActive = !!contract && (contract.status !== "A" || contract.internetStatus === "AA" || contract.internetStatus === "D");
  // Só OS técnica é "o chamado do problema" (o 28206 tinha uma OS aberta de julho de outro assunto). Sem assunto
  // informado, conta: na dúvida, não abrir outra.
  const order = input.openServiceOrders.find((o) => !o.subjectId || TECHNICAL_OS_SUBJECTS.has(o.subjectId)) ?? null;
  const incident = login?.neighborhood ? incidents.find((i) => normalize(i.neighborhood) === normalize(login.neighborhood ?? "")) ?? null : null;

  if (contract) facts.push(`Contrato ${contract.id}: ${CONTRACT_STATUS[contract.status] ?? `situação ${contract.status || "vazia"}`}, internet ${statusLabel(contract.internetStatus)}${contract.trustUnlockActive ? " (em desbloqueio de confiança)" : ""}.`);
  else facts.push("Nenhum contrato encontrado no IXC.");
  if (activeContracts.length > 1) facts.push(`O cliente tem ${activeContracts.length} contratos ativos; este é o ${down(contract?.id ?? "") ? "que está com a conexão fora" : "primeiro"}.`);
  if (login) {
    if (login.online === true) facts.push(`Login conectado agora (desde ${when(login.lastConnectedAt)}).`);
    else if (login.online === false && login.neverConnected) facts.push("Login sem nenhuma sessão registrada no IXC: o equipamento nunca conectou (ou não conecta há muito tempo).");
    else if (login.online === false) facts.push(`Login desconectado desde ${when(login.lastDisconnectedAt)}${login.disconnectReason ? ` — motivo informado pelo concentrador: ${login.disconnectReason}` : ""}.`);
    else facts.push("O IXC não informou se o login está conectado.");
  } else facts.push("Nenhum login de conexão encontrado.");
  // Nunca atribuir a este endereço uma amostra de outro login. Havendo duas
  // leituras do mesmo login, use a mais recente com data válida e não futura.
  const matching = login ? (input.fiber ?? []).filter((item) => item.loginId === login.id) : [];
  const dated = matching.map((item) => ({ item, stamp: ixcStamp(item.readAt) }))
    .filter(({ stamp }) => Number.isFinite(stamp) && stamp <= now).sort((a, b) => b.stamp - a.stamp);
  const reading = dated[0]?.item ?? matching[0];
  const opticalStamp = ixcStamp(reading?.readAt);
  const dropStamp = ixcStamp(login?.lastDisconnectedAt);
  const afterDrop = login?.online === false && Number.isFinite(opticalStamp) && Number.isFinite(dropStamp)
    ? opticalStamp > dropStamp : undefined;
  const signal: FiberSignal | null = reading ? { rxDbm: reading.rxDbm, level: signalLevel(reading.rxDbm), readAt: reading.readAt ?? null, ...(afterDrop === undefined ? {} : { afterDrop }) } : null;
  if (signal) {
    const at = signal.readAt ? `, lido em ${when(signal.readAt)}` : "";
    if (signal.level === "none") facts.push(login?.online === true ? `Sinal da fibra: sem leitura recente no IXC${at} (a conexão está no ar).` : `Sinal da fibra: sem leitura${at} — a ONU pode estar desligada, sem energia ou sem fibra chegando.`);
    else facts.push(`Sinal da fibra na ONU: ${dbmText(signal.rxDbm as number)} (${signal.level === "good" ? "bom" : signal.level === "borderline" ? "no limite" : "fraco, crítico"})${at}.`);
    if (login?.online === false && signal.afterDrop === false) facts.push("Essa leitura da fibra é de antes da queda: não mostra como o sinal está agora.");
  }
  if (incident) facts.push(`Massiva registrada no bairro ${incident.neighborhood} (${incident.city}): "${incident.title}", desde ${when(incident.startedAt)}.`);
  if (order) facts.push(`Já existe OS aberta: nº ${order.id}, de ${when(order.openedAt)}.`);
  const blocked = !!contract && BLOCKED.has(contract.internetStatus);
  const trustUnlockEligible = !!contract && DEBT_BLOCK.has(contract.internetStatus) && !contract.trustUnlockActive;

  let verdict: DiagnosisVerdict;
  let next: string;
  if (notActive && !blocked) {
    verdict = "not_active";
    next = contract?.internetStatus === "AA" || contract?.status === "P"
      ? "Contrato ainda não ativo (aguardando assinatura/ativação): a internet só funciona depois de assinar e ativar — a equipe finaliza com o cliente, sem OS técnica."
      : "Contrato não está ativo: a equipe confere a situação com o cliente, sem OS técnica.";
  } else if (blocked) {
    verdict = "blocked";
    next = trustUnlockEligible
      ? "Bloqueio por atraso: encaminhar ao financeiro — o contrato pode receber desbloqueio de confiança."
      : contract?.internetStatus === "CM" ? "Bloqueio manual: só quem bloqueou decide liberar." : "Contrato bloqueado e já em desbloqueio de confiança: encaminhar ao financeiro.";
  } else if (login?.online === false) {
    verdict = "offline";
    next = incident ? "Avisar o cliente da massiva em andamento; não abrir OS individual."
      : order ? `Acompanhar a OS ${order.id} já aberta, em vez de abrir outra.`
      : signal?.level === "critical" ? "A leitura indicou sinal crítico; confira se é atual e posterior à queda antes de concluir a causa."
      : signal?.level === "none" ? "Sem medição óptica conclusiva: peça a indicação da luz LOS se isso ajudar, sem afirmar falta de sinal."
      : "Orientar o reinício do equipamento; se não voltar, abrir OS técnica.";
  } else if (login?.online === true) {
    verdict = "online";
    next = order ? `Conexão ativa e OS ${order.id} aberta: acompanhar a OS.`
      : signal && (signal.level === "critical" || signal.level === "borderline") ? "A sessão aparece ativa. Confira a atualidade da leitura de sinal fraco antes de atribuir a causa."
      : "A sessão aparece conectada, mas isso não confirma que a internet funciona nos aparelhos.";
  } else {
    verdict = "unknown";
    next = "O IXC não deu dado suficiente: o atendente precisa verificar.";
  }
  const active = input.contracts.filter((item) => item.status === "A");
  const addressed = active.length === 1 && contract?.id === active[0].id && !!login?.id &&
    login.contractId === contract.id && login.active !== false && input.logins.filter((item) => item.contractId === contract.id && item.active !== false).length === 1;

  // O IXC lê a fibra a cada ~30 min (medido em 02/12): o limite de 30 min virava cara ou coroa (metade das leituras com
  // 31–32 min). E com o login fora, só vale leitura DEPOIS da queda — a de antes não diz nada do que houve depois.
  const freshOptical = reading?.loginId === login?.id && Number.isFinite(opticalStamp) &&
    opticalStamp <= now && now - opticalStamp <= SIGNAL_FRESH_MS && (login?.online !== false || signal?.afterDrop !== false);
  const observed = freshOptical && signal?.level === "critical" ? "critical"
    : freshOptical && reading?.explicitNoSignal && signal?.level === "none" && login?.online === false && !login.neverConnected ? "missing"
    : login?.online === true || (freshOptical && (signal?.level === "good" || signal?.level === "borderline")) ? "reaching"
    : undefined;
  const visitEvidence = addressed && contract?.internetStatus === "A" && observed
    ? { contractId: contract.id, signal: observed } as const : undefined;
  // Sessão PPP ativa não é medição óptica; ausência de amostra não é perda de
  // fibra. Amostras simultâneas divergentes também não permitem afirmar nada.
  const ties = dated.filter(({ stamp }) => stamp === opticalStamp);
  const consistent = ties.every(({ item }) => item.rxDbm === reading?.rxDbm &&
    !!item.explicitNoSignal === !!reading?.explicitNoSignal);
  const opticalObserved = freshOptical && consistent && (login?.online === true || afterDrop === true)
    ? signal?.level === "critical" ? "critical"
      : signal?.level === "good" || signal?.level === "borderline" ? "reaching"
        : login?.online === false && !login.neverConnected && reading?.explicitNoSignal ? "missing" : undefined
    : undefined;
  // Sem leitura óptica que prove algo, o concentrador ainda registra POR QUE o login caiu. "Lost-Carrier" é o link físico
  // perdido (fibra, conector ou ONU sem energia) — evidência de que o problema é no local, não no Wi-Fi nem na cobrança.
  // Nunca vale contra uma leitura que mostra a fibra chegando, nem com leituras simultâneas divergentes, e só para um login
  // que já conectou e segue fora. No teste de bancada de 05/12 o login caiu por Lost-Carrier e o IXC não tinha leitura óptica
  // dele: sem isto a OS era recusada por "falta de evidência" mesmo com o cliente dizendo "luz vermelha, mande o técnico".
  const carrierLost = login?.online === false && !login.neverConnected && /\blost[-_ ]?carrier\b/i.test(login.disconnectReason ?? "") &&
    Number.isFinite(dropStamp) && dropStamp <= now && now - dropStamp <= CARRIER_LOSS_FRESH_MS &&
    !(freshOptical && !consistent);
  const visitOpticalEvidence = addressed && contract?.internetStatus === "A" && login
    ? opticalObserved && reading?.readAt
      ? { contractId: contract.id, loginId: login.id, readAt: reading.readAt, signal: opticalObserved } as const
      : !opticalObserved && carrierLost && login.lastDisconnectedAt
        ? { contractId: contract.id, loginId: login.id, readAt: login.lastDisconnectedAt, signal: "missing", basis: "carrier_loss" } as const : undefined
    : undefined;
  const candidates = input.openServiceOrders.filter((item) => !item.subjectId || TECHNICAL_OS_SUBJECTS.has(item.subjectId));
  const visitOrder = addressed ? candidates.find((item) => item.contractId === contract?.id) : undefined;
  const visitOrderLinkUnknown = addressed && candidates.some((item) => !item.contractId || item.contractId === "0");
  let visitMultiConnectionFinding: ConnectionDiagnosis["visitMultiConnectionFinding"];
  if (active.length > 1) {
    // Use only distinct, legitimate contract/login pairs. The scoped result
    // has one contract and cannot produce another aggregate finding.
    for (const account of active) {
      const [linked, another] = loginsOf(account.id);
      if (account.internetStatus !== "A" || !account.id || !linked?.id || another || linked.online !== false || linked.neverConnected ||
          input.logins.filter(item => item.id === linked.id).length !== 1 ||
          input.contracts.filter(item => item.id === account.id).length !== 1) continue;
      const isolated = diagnoseConnection(scopeVisitDiagnosis(input, { contractId: account.id, loginId: linked.id }), incidents, now);
      if (isolated.visitOpticalEvidence?.signal === "missing" && isolated.visitOpticalEvidence.basis !== "carrier_loss") {
        visitMultiConnectionFinding = "optical_loss";
        break;
      }
      visitMultiConnectionFinding = "disconnected";
    }
  }
  const flag = String(login?.addressSource ?? "").trim().toUpperCase();
  const located = flag === "S" ? input.customerHasCoordinates : flag === "C" ? contract?.hasCoordinates : login?.hasCoordinates;
  return { at: new Date(now).toISOString(), visitActiveContracts: active.length, ...(visitMultiConnectionFinding ? {visitMultiConnectionFinding} : {}), verdict, facts, next, trustUnlockEligible, openServiceOrderId: order?.id ?? null, incident, signal, ...(located === false ? { needsLocation: true } : {}), ...(addressed ? { visitContractId: contract.id } : {}), ...(visitEvidence ? { visitEvidence } : {}), ...(visitOpticalEvidence ? { visitOpticalEvidence } : {}), ...(visitOrder?.contractId ? { visitExistingOrder: { id: visitOrder.id, contractId: visitOrder.contractId } } : {}), ...(visitOrderLinkUnknown ? { visitOrderLinkUnknown: true } : {}) };
}

/** Acolhe o relato sem identificar por palpite a unidade que o cliente usa. */
export function multiContractOutageQuestion(finding?: ConnectionDiagnosis["visitMultiConnectionFinding"], forSupport = false): string {
  const observed = finding === "optical_loss"
    ? "Consultei o IXC e ele confirmou falta de sinal em uma das suas conexões."
    : finding === "disconnected"
      ? "Uma das suas conexões aparece desconectada, mas ainda não consegui confirmar o sinal."
      : "Consultei o IXC e ainda não consegui confirmar o sinal do endereço afetado.";
  return `Sinto muito que você esteja sem internet. ${observed} Pra ${forSupport ? "o suporte conferir" : "eu confirmar"} o contrato certo, pode me dizer a rua e o número do local que está sem internet? Se tiver um ponto de referência, também ajuda. 💚`;
}

export const VERDICT_LABELS: Record<DiagnosisVerdict, string> = {
  blocked: "Contrato bloqueado", not_active: "Contrato não ativo", offline: "Sem conexão", online: "Conexão ativa", unknown: "Inconclusivo",
};
