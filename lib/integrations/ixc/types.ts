export type IxcReadOperation =
  | "testConnection"
  | "findCustomer"
  | "getCustomer"
  | "listCustomers"
  | "listContracts"
  | "getPlan"
  | "listInvoices"
  | "listPayments"
  | "listServiceOrders"
  | "getConnection"
  | "getCity"
  /** Assuntos e setores de OS: configuração do provedor, não dado de cliente. */
  | "listOsCatalog"
  /** Carteiras de cobrança e condições de pagamento: definem juro, multa e parcelamento. */
  | "listFinanceCatalog"
  /** Log de alterações do IXC (`ixc_logs`): quem inseriu ou editou cada registro, e quando. */
  | "getRecordHistory"
  /** Sinal óptico da ONU (`radpop_radio_cliente_fibra`): o que o suporte de fibra olha primeiro. */
  | "getFiberSignal"
  /** Quantas OS abertas cada técnico tem: é o "disponível" na hora de a IA escolher quem recebe a OS. */
  | "getTechnicianWorkload";

/** Assunto de ordem de serviço (`su_oss_assunto`) — é o `id_assunto` que a OS exige. */
export interface IxcOsSubjectDto { id:string; name:string }
/** Setor (`empresa_setor`) — é o campo `setor` da OS, a fila que vai receber o chamado. */
export interface IxcSectorDto { id:string; name:string }
/** Carteira de cobrança (`fn_carteira_cobranca`) — é ela que define juro e multa da renegociação. */
export interface IxcCollectionWalletDto { id:string; name:string }
/** Condição de pagamento (`condicoes_pagamento`) — define em quantas parcelas a dívida é dividida. */
export interface IxcPaymentTermDto { id:string; name:string; installments?:number }
/** Cidade (`cidade`) — o cadastro guarda o **código interno do IXC**, não o nome nem o IBGE. */
export interface IxcCityDto { id:string; name:string }
/** Unidade federativa (`uf`) — o id do IXC não é o código do IBGE (Sergipe é 28 aqui, 28 no IBGE por coincidência). */
export interface IxcUfDto { id:string; name:string; initials:string }

export interface IxcCustomerDto { id:string; name:string; document:string; phone:string; email:string; city:string; neighborhood:string; address:string; status:string; customerSince?:string; updatedAt?:string; /** `filial_id` do cadastro. A BBNET tem 21 filiais — abrir OS numa constante mandaria o chamado para a empresa errada. */ branchId?:string; /** `id_conta` do cadastro, exigido pelo wizard de renegociação. É por cliente, não do provedor. */ accountId?:string }
export interface IxcContractDto { id:string; customerId:string; planId?:string; planName:string; status:string; dueDay?:number; monthlyValue?:number; activatedAt?:string }
export interface IxcPlanDto { id:string; name:string; speed?:string; value?:number }
export interface IxcInvoiceDto { id:string; customerId:string; contractId?:string; status:string; dueAt?:string; value?:number; valueSource?:"open-balance"|"face-value"|"unavailable"; paymentCode?:string }
export interface IxcPaymentDto { id:string; customerId:string; invoiceId?:string; paidAt?:string; value?:number; method:string }
export interface IxcServiceOrderDto { id:string; customerId:string; contractId?:string; status:string; subject:string; openedAt?:string; closedAt?:string; address?:string }
/**
 * O que o diagnóstico de conexão lê do IXC, já reduzido ao que importa: nada de
 * senha, IP ou MAC do login — só se está online, desde quando e por quê caiu.
 * `online` nulo = o IXC não disse.
 */
export interface IxcServiceDiagnosisData {
  logins: Array<{ id:string; contractId?:string; online:boolean|null; neverConnected?:boolean; active?:boolean; addressSource?:string; hasCoordinates?:boolean; lastConnectedAt?:string; lastDisconnectedAt?:string; disconnectReason?:string; neighborhood?:string }>;
  contracts: Array<{ id:string; status:string; internetStatus:string; trustUnlockActive:boolean; hasCoordinates?:boolean }>;
  customerHasCoordinates?: boolean;
  openServiceOrders: Array<{ id:string; status:string; subjectId?:string; contractId?:string; openedAt?:string }>;
  /** Sinal recebido/enviado pela ONU, em dBm; `null` = o IXC não tem leitura (ONU desligada ou sem fibra). */
  fiber?: Array<{ loginId:string; rxDbm:number|null; txDbm:number|null; readAt?:string; explicitNoSignal?:boolean }>;
}
/** Fatura em aberto da base inteira, para a cobrança proativa: só o que o aviso precisa. */
export interface IxcDueInvoiceDto { id:string; customerId:string; dueAt:string; value:number }
/** Contato do cliente para aviso: nome (para o "Olá, Fulano"), celular, WhatsApp, bairro e cidade. Nada além. */
export interface IxcCustomerContactDto { id:string; name:string; mobile:string; whatsapp:string; active:boolean; neighborhood:string; city:string }
/** O que a regra do desbloqueio de confiança precisa do contrato e das faturas pagas depois do último uso. */
export interface IxcTrustUnlockFacts { contractId:string; internetStatus:string; trustUnlockActive:boolean; lastUnlockAt:string|null; overdueCount:number; paidAfterUnlock:Array<{ dueAt:string; paidAt:string }> }
export interface IxcConnectionDto { id:string; customerId:string; login:string; status:string; lastAccessAt?:string; address?:string; equipmentDescriptor?:string; connectionType?:string }
/** Página da listagem de clientes. `total` é o tamanho do resultado no IXC, não o da página. */
export interface IxcCustomerPage { items:IxcCustomerDto[]; total:number; page:number; pageSize:number }
export interface IxcSnapshotCoverage { read:number; total:number|null; complete:boolean; limit:number }
export interface IxcPaymentScope { invoicesRead:number; invoiceTotal:number|null; invoicesRequested:number; invoicesConfirmed:number; invoiceLimit:number }
export interface IxcCustomerSnapshot { paymentScope?:IxcPaymentScope; customer:IxcCustomerDto; contracts:IxcContractDto[]; plan:IxcPlanDto|null; invoices:IxcInvoiceDto[]; payments:IxcPaymentDto[]; serviceOrders:IxcServiceOrderDto[]; connection:IxcConnectionDto|null; partialSources:string[]; coverage?:Partial<Record<"contracts"|"invoices"|"payments"|"serviceOrders"|"connection",IxcSnapshotCoverage>>; metrics:{totalLatencyMs:number;blockLatencies:Record<string,number>}; fetchedAt:string; mode:"staging-readonly"; cache:"hit"|"miss" }
export interface IxcListResponse { registros?:unknown[]; total?:number|string; page?:number|string; [key:string]:unknown }
