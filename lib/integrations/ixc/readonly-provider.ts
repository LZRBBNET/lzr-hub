import { IxcConnectionMapper, IxcContractMapper, IxcCustomerMapper, IxcInvoiceMapper, IxcPaymentMapper, IxcPlanMapper, IxcServiceOrderMapper } from "./mappers.ts";
import { sanitizeTelemetry } from "./masking.ts";
import { ReadonlyIxcGuard } from "./guard.ts";
import { CircuitBreaker, SlidingWindowRateLimiter, TtlCache } from "./resilience.ts";
import type { IxcCityDto, IxcCollectionWalletDto, IxcCustomerDto, IxcCustomerPage, IxcCustomerSnapshot, IxcInvoiceDto, IxcSnapshotCoverage, IxcListResponse, IxcOsSubjectDto, IxcPaymentTermDto, IxcReadOperation, IxcSectorDto, IxcServiceDiagnosisData, IxcUfDto, IxcDueInvoiceDto, IxcCustomerContactDto, IxcTrustUnlockFacts } from "./types.ts";

// `listOsCatalog` fica de fora porque não tem um endpoint só: a mesma operação
// lê `su_oss_assunto` e `empresa_setor`, e o recurso vai explícito na chamada.
const endpoints:Record<Exclude<IxcReadOperation,"testConnection"|"findCustomer"|"getCustomer"|"listCustomers"|"listOsCatalog"|"listFinanceCatalog">,string>={listContracts:"cliente_contrato",getPlan:"vd_contratos",listInvoices:"fn_areceber",listPayments:"fn_movim_finan",listServiceOrders:"su_oss_chamado",getConnection:"radusuarios",getCity:"cidade",getRecordHistory:"ixc_logs",getFiberSignal:"radpop_radio_cliente_fibra",getTechnicianWorkload:"su_oss_chamado"};
export interface IxcTrace { event:string; correlationId:string; durationMs:number; status:"success"|"failed"|"cache-hit"|"blocked"; attributes:Record<string,unknown> }
export interface IxcReadonlyOptions { baseUrl:string; token:string; allowedCustomerIds:string[]; fullBase?:boolean; timeoutMs?:number; retryLimit?:0|1; cacheTtlMs?:number; cityCacheTtlMs?:number; rateLimitPerMinute?:number; fetcher?:typeof fetch; trace?:(event:IxcTrace)=>void; now?:()=>number }
interface ReadOptions { oper?:string; page?:number; sortname?:string; sortorder?:"asc"|"desc"; gridParam?:GridFilter[] }
/**
 * Filtro composto do IXC. O trio qtype/query/oper só aceita uma condição; para
 * combinar (ex.: em aberto **e** vencida) o webservice usa `grid_param`.
 * Validado em homologação: `status=A` sozinho dá 73.870 faturas, com o
 * vencimento combinado cai para 3.541 — e um valor inválido zera, o que prova
 * que o filtro é realmente aplicado, e não ignorado.
 */
export interface GridFilter { TB:string; OP:string; P:string }
/**
 * Operações que não são de um cliente específico — não passam pela checagem de
 * allowlist. `getCity` está aqui porque cidade e UF são **tabela de consulta**,
 * não dado de ninguém: a allowlist protege cadastro de cliente, e checá-la
 * contra um código de cidade nunca fez sentido.
 */
const GLOBAL_SCOPE_OPERATIONS = new Set<IxcReadOperation>(["testConnection","listCustomers","listOsCatalog","listFinanceCatalog","getCity","getTechnicianWorkload"]);

/**
 * Traduz o que a pessoa digitou na busca para o filtro do IXC.
 *
 * Termo vazio lista a base (`id > 0`, que é como o IXC devolve tudo). Só dígitos
 * com 11 ou 14 posições é CPF/CNPJ; dígitos curtos são id; o resto é nome.
 * A busca por nome usa o operador `L` (LIKE) — confirmado por
 * `scripts/ixc-probe-listing.mjs` antes de a base inteira ser liberada.
 */
export function customerQuery(term:string){
  const value=term.trim();
  if(!value)return{qtype:"cliente.id",query:"0",oper:">"};
  const digits=value.replace(/\D/g,"");
  if(digits.length===11||digits.length===14)return{qtype:"cliente.cnpj_cpf",query:digits,oper:"="};
  if(/^\d+$/.test(value))return{qtype:"cliente.id",query:value,oper:"="};
  return{qtype:"cliente.razao",query:value,oper:"L"};
}

/**
 * Formata um número do WhatsApp como o IXC o guarda.
 *
 * O canal entrega `5579998307232`; o IXC grava `(79) 99830-7232`. Buscar por
 * dígitos puros devolve **zero em silêncio** — foi o que fez isso parecer
 * impossível por muito tempo (`scripts/ixc-probe-phone-lookup.mjs`).
 *
 * O 55 do país é descartado quando presente. Sem 10 ou 11 dígitos úteis não há
 * formato conhecido, e devolver `undefined` é melhor que tentar um palpite.
 */
export function ixcPhoneFormat(raw:string):string|undefined{
  let digits=raw.replace(/\D/g,"");
  if(digits.length>11&&digits.startsWith("55"))digits=digits.slice(2);
  if(digits.length===11)return `(${digits.slice(0,2)}) ${digits.slice(2,7)}-${digits.slice(7)}`;
  if(digits.length===10)return `(${digits.slice(0,2)}) ${digits.slice(2,6)}-${digits.slice(6)}`;
  return undefined;
}

/**
 * Os formatos em que o mesmo celular pode estar gravado, por causa do **nono
 * dígito**.
 *
 * Medido no canal real: o WhatsApp entregou `557999151289` — DDD mais **oito**
 * dígitos — para um celular. O próprio log da Evolution mostra os dois convivendo:
 * `Register exists for [5579999151289, 557999151289]?`. Se o cliente escrever
 * pelo formato curto e o IXC tiver o longo, a busca não acha e um cliente antigo
 * vira lead — o erro que a regra de "exatamente um ou nada" existe para evitar,
 * entrando por outra porta.
 *
 * Fixo não ganha nono dígito: só celular, que começa com 6 a 9 depois do DDD.
 */
/**
 * Onde procurar o telefone, em ordem de aposta.
 *
 * Medido em 800 cadastros reais: `telefone_celular` está preenchido em **100%**
 * deles e `whatsapp` em 99%; `fone` e `telefone_comercial` aparecem em ~3%. Por
 * isso os dois primeiros formam a primeira tentativa, e os raros só são
 * consultados quando ela não achou nada — cada campo a mais é uma consulta ao
 * ERP por mensagem recebida.
 *
 * ⚠️ Todos os 800 estavam **mascarados**, sem exceção. Procurar por dígitos
 * puros seria consulta jogada fora, e é por isso que só o formato com máscara é
 * usado aqui — diferente do documento, onde os dois aparecem.
 */
const PHONE_FIELD_TIERS = [["telefone_celular","whatsapp"],["fone","telefone_comercial"]] as const;
/** Acima disto, desempatar pelos contratos custaria uma consulta por cadastro: a equipe decide. */
const MAX_DOCUMENT_CANDIDATES = 3;

/**
 * Entre os cadastros com o mesmo CPF/CNPJ: o ativo antes do inativo (o cadastro velho de quem se mudou), e entre eles o
 * que tem o telefone da conversa. Cada critério só filtra se sobrar alguém — sem nenhum ativo, valem todos.
 */
export function narrowDocumentCandidates<T extends {active:boolean;phoneMatches:boolean}>(candidates:T[]):T[]{
  let pool=candidates;
  const active=pool.filter((candidate)=>candidate.active);
  if(active.length)pool=active;
  const withPhone=pool.filter((candidate)=>candidate.phoneMatches);
  if(withPhone.length)pool=withPhone;
  return pool;
}

export function phoneCandidates(raw:string):string[]{
  let digits=raw.replace(/\D/g,"");
  if(digits.length>11&&digits.startsWith("55"))digits=digits.slice(2);
  const variants=new Set<string>([digits]);
  if(digits.length===10&&/^[6-9]/.test(digits.slice(2))){
    variants.add(`${digits.slice(0,2)}9${digits.slice(2)}`);
  }
  if(digits.length===11&&digits[2]==="9"){
    variants.add(`${digits.slice(0,2)}${digits.slice(3)}`);
  }
  return [...variants].map(ixcPhoneFormat).filter((value):value is string=>!!value);
}

export class IxcReadonlyError extends Error {
  readonly code:string;
  constructor(code:string){super(code);this.name="IxcReadonlyError";this.code=code;}
}

function classifyError(error:unknown){
  if(error instanceof IxcReadonlyError)return error;
  if(error instanceof DOMException&&error.name==="AbortError")return new IxcReadonlyError("IXC_TIMEOUT");
  const message=error instanceof Error?error.message:"";
  if(/^IXC_HTTP_\d{3}$/.test(message))return new IxcReadonlyError(message);
  return new IxcReadonlyError("IXC_NETWORK_ERROR");
}

function apiError(body:IxcListResponse){
  const value=body as IxcListResponse&{type?:unknown;message?:unknown};
  if(value.type!=="error")return undefined;
  const message=String(value.message??"").toLocaleLowerCase("pt-BR");
  if(message.includes("ip")&&(message.includes("liberad")||message.includes("permitid")))return new IxcReadonlyError("IXC_IP_NOT_ALLOWED");
  if(message.includes("token")||message.includes("autentica")||message.includes("login"))return new IxcReadonlyError("IXC_AUTHENTICATION_FAILED");
  if(message.includes("permiss"))return new IxcReadonlyError("IXC_PERMISSION_DENIED");
  return new IxcReadonlyError("IXC_API_ERROR");
}

export function basicCredential(token:string){
  const value=token.trim();
  return /^\d+:[A-Fa-f0-9]{32,}$/.test(value)?btoa(value):value;
}

/** Match the mapper's nonempty aliases, but never ignore contradictory references. */
function paymentInvoiceReference(row:Record<string,unknown>){
  const values=[row.id_receber,row.id_fatura];
  if(values.some(value=>value!==undefined&&value!==null&&typeof value!=="string"&&!(typeof value==="number"&&Number.isSafeInteger(value)&&value>0)))return {state:"invalid" as const,id:""};
  const ids=values.map(value=>String(value??"").trim()).filter(Boolean);
  if(ids.length===0)return {state:"missing" as const,id:""};
  if(new Set(ids).size!==1)return {state:"conflict" as const,id:""};
  return {state:"confirmed" as const,id:ids[0]};
}
function paymentMatchesInvoice(row:Record<string,unknown>,invoiceId:string){
  const reference=paymentInvoiceReference(row);return reference.state==="confirmed"&&reference.id===invoiceId.trim();
}

export class IxcReadonlyProvider {
  readonly mode="staging-readonly" as const;
  private readonly guard:ReadonlyIxcGuard; private readonly fetcher:typeof fetch; private readonly timeoutMs:number; private readonly cache:TtlCache<IxcCustomerSnapshot>; private readonly cityCache:TtlCache<string>; private readonly planCache:TtlCache<{name:string;value?:number}>; private readonly breaker:CircuitBreaker; private readonly limiter:SlidingWindowRateLimiter; private readonly now:()=>number; private readonly options:IxcReadonlyOptions;private readonly durations=new Map<string,Record<string,number>>();
  constructor(options:IxcReadonlyOptions){this.options=options;this.guard=new ReadonlyIxcGuard(options.allowedCustomerIds,options.fullBase??false);this.fetcher=options.fetcher??fetch;this.timeoutMs=options.timeoutMs??3500;this.now=options.now??(()=>Date.now());this.cache=new TtlCache<IxcCustomerSnapshot>(options.cacheTtlMs??300000,this.now);this.cityCache=new TtlCache<string>(options.cityCacheTtlMs??86400000,this.now);this.planCache=new TtlCache<{name:string;value?:number}>(options.cityCacheTtlMs??86400000,this.now);this.breaker=new CircuitBreaker(3,30000,this.now);this.limiter=new SlidingWindowRateLimiter(options.rateLimitPerMinute??30,60000,this.now);}
  async testConnection(correlationId:string){await this.read("testConnection","cliente","id","0",correlationId,1);return true;}
  /**
   * Página da base de clientes. Existe para a lista de Clientes não precisar do
   * snapshot completo (7 consultas por cadastro) só para montar uma linha da
   * tabela — o snapshot continua sendo buscado quando alguém abre o cliente.
   *
   * Só funciona com a base liberada (`FEATURE_IXC_FULL_BASE`); com allowlist a
   * lista continua sendo os cadastros autorizados.
   */
  async listCustomers(term:string,page:number,pageSize:number,correlationId:string):Promise<IxcCustomerPage>{
    const filter=customerQuery(term);
    const size=Math.min(Math.max(pageSize,1),100);
    const {records,total}=await this.readPage("listCustomers","cliente",filter.qtype,filter.query,correlationId,size,"",{oper:filter.oper,page:Math.max(page,1),sortname:"cliente.id"});
    const items=records.map(IxcCustomerMapper.map);
    // A cidade vem como código numérico; resolve os códigos distintos da página
    // (cache de 24h) em vez de uma consulta por linha.
    const codes=[...new Set(records.map((raw)=>String(raw.cidade??"").trim()).filter(Boolean))];
    const names=new Map<string,string>();
    await Promise.all(codes.map(async(code)=>{const name=await this.resolveCityName(code,correlationId,"");if(name)names.set(code,name);}));
    return{items:items.map((item,index)=>{const code=String(records[index].cidade??"").trim();const name=names.get(code);return name?{...item,city:name}:item;}),total,page:Math.max(page,1),pageSize:size};
  }
  /**
   * Faturas em aberto e já vencidas de toda a base, para a Cobrança.
   *
   * O IXC não soma nada por nós: `total` diz quantas faturas existem, mas o
   * valor só sai varrendo os registros. Em homologação são ~3.500 vencidas,
   * o que cabe em poucas páginas de 500. As 73 mil "em aberto" (a maioria ainda
   * não vencida) não caberiam, por isso essa varredura é só das vencidas — e
   * quem chama recebe `truncated` se bater no teto, em vez de um total menor
   * apresentado como se fosse completo.
   */
  async listOverdueInvoices(todayIso:string,correlationId:string,maxPages=12,pageSize=500){
    const filters:GridFilter[]=[{TB:"fn_areceber.status",OP:"=",P:"A"},{TB:"fn_areceber.data_vencimento",OP:"<",P:todayIso.slice(0,10)}];
    const rows:Record<string,unknown>[]=[];let total=0;let page=1;
    for(;page<=maxPages;page+=1){
      const result=await this.readPage("listInvoices",endpoints.listInvoices,"fn_areceber.status","A",correlationId,pageSize,"",{oper:"=",page,sortname:"fn_areceber.data_vencimento",gridParam:filters});
      total=result.total;rows.push(...result.records);
      if(result.records.length<pageSize||rows.length>=total)break;
    }
    return{rows,total,truncated:rows.length<total};
  }
  /**
   * Fila de ordens de serviço ainda não fechadas, da base inteira.
   *
   * Diferente da Cobrança, aqui não é preciso varrer nada: a fila é paginada, e
   * cada página é uma consulta só. O `total` do IXC dá a contagem exata
   * (~4.700 em homologação, contra 195 mil já fechadas).
   *
   * A OS traz `id_cliente` e o endereço, mas **não** o nome do cliente — buscar
   * o nome linha a linha seria uma consulta por item da página. Quem chama
   * mostra o id e o endereço em vez de disparar essa rajada.
   */
  async listOpenServiceOrders(page:number,pageSize:number,correlationId:string){
    const size=Math.min(Math.max(pageSize,1),100);
    const {records,total}=await this.readPage("listServiceOrders",endpoints.listServiceOrders,"su_oss_chamado.status","F",correlationId,size,"",{oper:"!=",page:Math.max(page,1),sortname:"su_oss_chamado.data_abertura",sortorder:"desc"});
    return{items:records.map(IxcServiceOrderMapper.map),total,page:Math.max(page,1),pageSize:size};
  }
  /**
   * Assuntos e setores de OS, direto do IXC.
   *
   * Existe porque abrir uma ordem de serviço exige `id_assunto` e `setor`, e
   * esses números são **configuração deste provedor**, não constante universal:
   * na base da BBNET são 159 assuntos e 12 setores, com ids salteados. Fixar um
   * número no código abriria chamado real na fila errada, e alguém iria atendê-lo.
   *
   * Cache longo (o mesmo das cidades): catálogo muda raramente e é lido a cada
   * abertura de tela.
   */
  async listOsSubjects(correlationId:string):Promise<IxcOsSubjectDto[]>{
    const {records}=await this.readPage("listOsCatalog","su_oss_assunto","su_oss_assunto.id","0",correlationId,200,"",{oper:">",sortname:"su_oss_assunto.id"});
    return records.map((raw)=>({id:String(raw.id??"").trim(),name:String(raw.assunto??"").trim()})).filter((item)=>item.id&&item.name);
  }
  async listSectors(correlationId:string):Promise<IxcSectorDto[]>{
    const {records}=await this.readPage("listOsCatalog","empresa_setor","empresa_setor.id","0",correlationId,100,"",{oper:">",sortname:"empresa_setor.id"});
    return records.map((raw)=>({id:String(raw.id??"").trim(),name:String(raw.setor??"").trim()})).filter((item)=>item.id&&item.name);
  }
  /**
   * Descobre se um número de telefone pertence a algum cadastro.
   *
   * É o que separa "cliente escrevendo" de "gente nova querendo comprar" — sem
   * isso, todo contato do WhatsApp viraria lead, inclusive o de quem já é
   * cliente há cinco anos.
   *
   * ⚠️ **Exatamente um resultado, ou nada.** Buscar pelo final do número
   * (`%7232%`) trouxe 4 clientes diferentes na base real. Com zero ou vários, a
   * resposta é "não identificado" — identificar o cliente errado é pior que não
   * identificar, porque a partir daí tudo que o sistema fizer será sobre outra
   * pessoa.
   *
   * A busca é pelo formato **mascarado**, e por dois campos: o celular e o
   * WhatsApp do cadastro.
   */
  async findCustomerByPhone(phone:string,correlationId:string):Promise<IxcCustomerDto|undefined>{
    const match=await this.matchCustomerByPhone(phone,correlationId);
    return match.kind==="one"?match.customer:undefined;
  }
  /**
   * O mesmo que `findCustomerByPhone`, dizendo **por que** não identificou: nenhum cadastro ou mais de um.
   * Em 27/11 o celular de uma cliente estava em 7 cadastros (o dela e órgãos municipais de que ela é contato):
   * "não encontrado" na tela escondia isso, e a IA não tinha como pedir o CPF para desempatar.
   */
  async matchCustomerByPhone(phone:string,correlationId:string):Promise<{kind:"one";customer:IxcCustomerDto}|{kind:"many"|"none"}>{
    const candidates=phoneCandidates(phone);
    if(candidates.length===0)return {kind:"none"};
    for(const fields of PHONE_FIELD_TIERS){
      // Junta o que cada formato achou antes de decidir. Devolver o primeiro
      // acerto faria a resposta depender da ordem da busca — e se dois formatos
      // do mesmo número apontarem para cadastros diferentes, alguém digitou
      // errado num deles, e escolher um seria escolher no escuro.
      const found=new Map<string,IxcCustomerDto>();
      for(const masked of candidates){
        for(const field of fields){
          // Operação `listCustomers` porque é o que isto é: uma listagem da base
          // filtrada por telefone. Buscar por número não tem cadastro conhecido de
          // antemão para checar contra a allowlist — depende da base liberada.
          // rp=2 de propósito: só precisamos saber se é um ou mais de um.
          const {records}=await this.readPage("listCustomers","cliente",`cliente.${field}`,masked,correlationId,2,"",{oper:"=",sortname:"cliente.id"});
          if(records.length>1)return {kind:"many"};
          if(records.length===1){
            const customer=IxcCustomerMapper.map(records[0]);
            found.set(customer.id,customer);
          }
        }
      }
      if(found.size===1)return {kind:"one",customer:[...found.values()][0]};
      // Achou mais de um cadastro distinto: é ambíguo, e o próximo campo não
      // desempata — só acrescentaria mais um palpite.
      if(found.size>1)return {kind:"many"};
    }
    return {kind:"none"};
  }
  /**
   * O cadastro deste CPF/CNPJ tem este telefone em algum dos campos de telefone? É o desempate do número que está em
   * mais de um cadastro: o CPF diz qual, o telefone prova que é do mesmo cadastro. Devolve `undefined` sem cadastro
   * com o documento.
   *
   * ⚠️ O IXC aceita o mesmo documento em mais de um cadastro (medido em 04/12/2026: 63 de 3.933 documentos numa amostra
   * de 4.000 cadastros; em 27 deles o mais antigo estava inativo e o novo, ativo). Pegar o primeiro por `id` dava o
   * cadastro velho, e a OS era recusada por "nenhum contrato ativo". Escolhe pela regra de `narrowDocumentCandidates`;
   * sobrando mais de um, o que tem contrato ativo; sem como decidir, `{ ambiguous: true }` — escolher no escuro abriria
   * OS ou mostraria fatura no cadastro de outra unidade.
   */
  async customerByDocumentWithPhone(document:string,phone:string,correlationId:string):Promise<{id:string;phoneMatches:boolean}|{ambiguous:true}|undefined>{
    const records=await this.customerRecordsByDocument(document,correlationId);
    if(!records.length)return undefined;
    const wanted=new Set(phoneCandidates(phone).map((value)=>value.replace(/\D/g,"")));
    const candidates=records.map((raw)=>({
      id:String(raw.id??"").trim(),
      active:String(raw.ativo??"").trim().toUpperCase()!=="N",
      phoneMatches:PHONE_FIELD_TIERS.flat().some((field)=>{const value=String(raw[field]??"").replace(/\D/g,"");return !!value&&wanted.has(value);}),
    })).filter((candidate)=>candidate.id);
    let pool=narrowDocumentCandidates(candidates);
    if(pool.length>1&&pool.length<=MAX_DOCUMENT_CANDIDATES){
      const withContract=[];
      for(const candidate of pool)if((await this.listActiveContracts(candidate.id,correlationId)).ids.length)withContract.push(candidate);
      if(withContract.length)pool=withContract;
    }
    return pool.length===1?{id:pool[0].id,phoneMatches:pool[0].phoneMatches}:{ambiguous:true};
  }
  /** Todos os cadastros com o documento (até 10), no formato em que o IXC guardou: com máscara ou só dígitos. */
  private async customerRecordsByDocument(document:string,correlationId:string):Promise<Record<string,unknown>[]>{
    const digits=document.replace(/\D/g,"");
    if(digits.length!==11&&digits.length!==14)return [];
    const masked=digits.length===11
      ? `${digits.slice(0,3)}.${digits.slice(3,6)}.${digits.slice(6,9)}-${digits.slice(9)}`
      : `${digits.slice(0,2)}.${digits.slice(2,5)}.${digits.slice(5,8)}/${digits.slice(8,12)}-${digits.slice(12)}`;
    for(const value of [masked,digits]){
      const {records}=await this.readPage("listCustomers","cliente","cliente.cnpj_cpf",value,correlationId,10,"",{oper:"=",sortname:"cliente.id"});
      const own=records.filter((raw)=>String(raw.cnpj_cpf??"").replace(/\D/g,"")===digits);
      if(own.length)return own;
    }
    return [];
  }
  /**
   * UFs e cidades do IXC, para cadastrar cliente.
   *
   * ⚠️ O cadastro guarda o **código interno do IXC** em `cidade` e `uf`, não o
   * nome nem o código do IBGE — o cadastro real 21857 tem `cidade: "1759"` e
   * `uf: "28"`. Digitar "Aracaju" num desses campos cria cliente sem cidade
   * válida, e ninguém percebe até a primeira cobrança.
   */
  async listUfs(correlationId:string):Promise<IxcUfDto[]>{
    const {records}=await this.readPage("getCity","uf","uf.id","0",correlationId,40,"",{oper:">",sortname:"uf.nome"});
    return records.map((raw)=>({id:String(raw.id??"").trim(),name:String(raw.nome??"").trim(),initials:String(raw.sigla??"").trim()})).filter((item)=>item.id&&item.name);
  }
  async listCities(ufId:string,correlationId:string):Promise<IxcCityDto[]>{
    const {records}=await this.readPage("getCity","cidade","cidade.uf",ufId,correlationId,600,"",{oper:"=",sortname:"cidade.nome"});
    return records.map((raw)=>({id:String(raw.id??"").trim(),name:String(raw.nome??"").trim()})).filter((item)=>item.id&&item.name);
  }
  /**
   * Existe cadastro com este CPF/CNPJ? É a checagem que impede duplicata.
   *
   * Duplicar cliente no ERP não é um registro a mais: é dois fluxos de fatura,
   * duas cobranças e um contrato órfão que ninguém sabe qual é o bom.
   */
  async findCustomerByDocument(document:string,correlationId:string):Promise<IxcCustomerDto|undefined>{
    const digits=document.replace(/\D/g,"");
    if(digits.length!==11&&digits.length!==14)return undefined;
    // O IXC guarda o documento **com máscara**, como o telefone. Consultar os
    // dois formatos evita o falso "não existe" que autorizaria a duplicata.
    const masked=digits.length===11
      ? `${digits.slice(0,3)}.${digits.slice(3,6)}.${digits.slice(6,9)}-${digits.slice(9)}`
      : `${digits.slice(0,2)}.${digits.slice(2,5)}.${digits.slice(5,8)}/${digits.slice(8,12)}-${digits.slice(12)}`;
    for(const value of [masked,digits]){
      const {records}=await this.readPage("listCustomers","cliente","cliente.cnpj_cpf",value,correlationId,1,"",{oper:"=",sortname:"cliente.id"});
      if(records[0])return IxcCustomerMapper.map(records[0]);
    }
    return undefined;
  }
  /**
   * Carteiras de cobrança e condições de pagamento, para a renegociação de dívida.
   *
   * Na base da BBNET são 27 carteiras (Banco do Brasil, CAIXA, BANESE, carnês,
   * PIX) e 87 condições ("A vista", "30,60 dias", "Entrada + 1 vez"…). A
   * carteira define **juro e multa**; a condição define **em quantas parcelas**.
   * Os dois decidem quanto o cliente vai pagar — fixar qualquer um no código
   * seria arbitrar dinheiro alheio.
   */
  async listCollectionWallets(correlationId:string):Promise<IxcCollectionWalletDto[]>{
    const {records}=await this.readPage("listFinanceCatalog","fn_carteira_cobranca","fn_carteira_cobranca.id","0",correlationId,100,"",{oper:">",sortname:"fn_carteira_cobranca.id"});
    return records.map((raw)=>({id:String(raw.id??"").trim(),name:String(raw.descricao??raw.titulo??"").trim()})).filter((item)=>item.id&&item.name);
  }
  async listPaymentTerms(correlationId:string):Promise<IxcPaymentTermDto[]>{
    const {records}=await this.readPage("listFinanceCatalog","condicoes_pagamento","condicoes_pagamento.id","0",correlationId,200,"",{oper:">",sortname:"condicoes_pagamento.id"});
    return records
      // Condição desativada no IXC não deve aparecer para escolha: ela foi
      // desligada por alguém, e oferecer de volta desfaz essa decisão.
      .filter((raw)=>String(raw.ativo??"S").trim().toUpperCase()!=="N")
      .map((raw)=>{const installments=Number(String(raw.n_parcelas??"").trim());return{id:String(raw.id??"").trim(),name:String(raw.nome??"").trim(),installments:Number.isFinite(installments)&&installments>0?installments:undefined}})
      .filter((item)=>item.id&&item.name);
  }
  /**
   * Contratos ativados no período: é o que a BBNET vendeu.
   *
   * **Não filtra por situação do contrato, de propósito.** Antes filtrava
   * `status = A`, e isso escondia toda venda que já tinha cancelado depois —
   * medido em homologação na competência 06/2026: 248 contratos ativados no mês,
   * dos quais 14 já cancelaram. O filtro antigo respondia 234, subestimando a
   * venda em 5,6%. Venda cancelada continua sendo venda: quem vendeu bate a meta
   * do mês mesmo que o cliente saia depois, e o cancelamento é medido à parte,
   * no churn.
   *
   * Varre de verdade (algumas centenas por mês cabem numa página de 500) porque
   * ticket médio e mix de planos só saem lendo o plano linha a linha — o IXC
   * devolve contagem, nunca soma.
   */
  async listActivations(sinceIso:string,correlationId:string,maxPages=4,pageSize=500,untilIso?:string){
    const filters:GridFilter[]=[{TB:"cliente_contrato.data_ativacao",OP:">=",P:sinceIso.slice(0,10)}];
    if(untilIso)filters.push({TB:"cliente_contrato.data_ativacao",OP:"<=",P:untilIso.slice(0,10)});
    const rows:Record<string,unknown>[]=[];let total=0;
    for(let page=1;page<=maxPages;page+=1){
      const result=await this.readPage("listContracts",endpoints.listContracts,"cliente_contrato.data_ativacao",sinceIso.slice(0,10),correlationId,pageSize,"",{oper:">=",page,sortname:"cliente_contrato.data_ativacao",sortorder:"desc",gridParam:filters});
      total=result.total;rows.push(...result.records);
      if(result.records.length<pageSize||rows.length>=total)break;
    }
    return{rows,total,truncated:rows.length<total};
  }
  /**
   * Resolve nome e mensalidade dos planos informados.
   *
   * Existe porque o contrato não carrega valor nenhum: sem isto, toda soma de
   * receita sai zerada. Custa pouco na prática — 262 ativações de um mês usam
   * só 14 planos distintos — e o resultado fica em cache junto com as cidades.
   */
  async resolvePlanValues(planIds:string[],correlationId:string):Promise<Map<string,{name:string;value?:number}>>{
    const resolved=new Map<string,{name:string;value?:number}>();
    const missing:string[]=[];
    for(const id of [...new Set(planIds.filter(Boolean))]){
      const cached=this.planCache.get(id);
      if(cached)resolved.set(id,cached);else missing.push(id);
    }
    await Promise.all(missing.map(async(id)=>{
      try{
        const rows=await this.read("getPlan",endpoints.getPlan,"id",id,correlationId,1,"");
        if(!rows[0])return;
        const plan=IxcPlanMapper.map(rows[0]);
        const entry={name:plan.name,value:plan.value};
        this.planCache.set(id,entry);resolved.set(id,entry);
      }catch{/* plano indisponível: quem chama trata como valor ausente, não como zero */}
    }));
    return resolved;
  }
  /** Quantos contratos ativos existem hoje. Uma consulta, sem varrer registro. */
  async countActiveContracts(correlationId:string){
    return this.countContractsByStatus("A",correlationId);
  }
  /**
   * Contagem por situação do contrato. Confirmado em homologação: o IXC usa
   * **"I"** para contrato encerrado, não "C" — que simplesmente não existe e
   * devolveria zero em silêncio, parecendo "nenhum cancelamento".
   */
  async countContractsByStatus(status:string,correlationId:string){
    return (await this.readPage("listContracts",endpoints.listContracts,"cliente_contrato.status",status,correlationId,1,"",{oper:"=",sortname:"cliente_contrato.id"})).total;
  }
  /**
   * Contratos cancelados a partir de uma data. Filtra por `data_cancelamento`,
   * sem prender o status: combinar `status = A` com data de cancelamento é
   * contraditório e devolve zero — erro que já foi cometido aqui uma vez.
   */
  async listCancellations(sinceIso:string,correlationId:string,maxPages=4,pageSize=500){
    const filters:GridFilter[]=[{TB:"cliente_contrato.data_cancelamento",OP:">=",P:sinceIso.slice(0,10)}];
    const rows:Record<string,unknown>[]=[];let total=0;
    for(let page=1;page<=maxPages;page+=1){
      const result=await this.readPage("listContracts",endpoints.listContracts,"cliente_contrato.data_cancelamento",sinceIso.slice(0,10),correlationId,pageSize,"",{oper:">=",page,sortname:"cliente_contrato.data_cancelamento",sortorder:"desc",gridParam:filters});
      total=result.total;rows.push(...result.records);
      if(result.records.length<pageSize||rows.length>=total)break;
    }
    return{rows,total,truncated:rows.length<total};
  }
  /**
   * Contratos criados depois do `id` informado, do mais antigo para o mais novo.
   *
   * O `id` do contrato cresce com a criação — conferido nos 200 mais recentes de
   * 37 mil —, por isso ele é o ponto de parada da auditoria: ler "acima do último
   * visto" não deixa nenhum contrato novo de fora, mesmo que a auditoria fique
   * dias sem rodar. Data de criação não serviria: tem resolução de dia.
   */
  async listContractsAfter(afterId:number,limit:number,correlationId:string){
    return (await this.readPage("listContracts",endpoints.listContracts,"cliente_contrato.id",String(afterId),correlationId,limit,"",{oper:">",sortname:"cliente_contrato.id",sortorder:"asc"})).records;
  }
  /** Os contratos mais recentes, do mais novo para o mais antigo: a linha de partida da primeira auditoria. */
  async listLatestContracts(limit:number,correlationId:string){
    return (await this.readPage("listContracts",endpoints.listContracts,"cliente_contrato.id","0",correlationId,limit,"",{oper:">",sortname:"cliente_contrato.id",sortorder:"desc"})).records;
  }
  /**
   * O cadastro **cru** de um cliente. Cru porque a auditoria precisa de cada campo
   * separado — o mapper junta os quatro telefones num só, e aí "tem celular" e
   * "só tem fixo" ficariam iguais.
   */
  async getCustomerRecord(customerId:string,correlationId:string):Promise<Record<string,unknown>|undefined>{
    return (await this.read("getCustomer","cliente","id",customerId,correlationId,1))[0];
  }
  /**
   * Quantas consultas ao IXC ainda cabem no minuto, para **todo** o app. O limite
   * é um só por processo: painel, atendimento e auditoria disputam a mesma janela,
   * e quem roda em segundo plano precisa saber quando parar para não tirar a vez
   * de quem está atendendo.
   */
  rateLimitRemaining(){return this.limiter.remaining();}
  /**
   * Quem criou um registro, pelo log de alterações do IXC (`ixc_logs`).
   *
   * O contrato não tem campo de "criado por": `id_vendedor` é o vendedor
   * creditado, e medido nos 200 contratos mais recentes ele **não** é quem
   * digitou — 16% estão com o "Vendedor padrão", e há contrato de um vendedor
   * inserido por outra atendente. O log guarda a operação `inseriu` com o
   * `operador`, que já vem como o nome do usuário. Uma consulta, ~150 ms
   * (`scripts/ixc-probe-contract-creator.mjs`).
   *
   * Só lê `tipo`, `operador` e `data`: `campos` e `executou` trazem os valores
   * alterados, que podem ser dado de cliente, e nada aqui precisa deles.
   */
  async getRecordCreator(table:string,recordId:string,authorizedCustomerId:string,correlationId:string):Promise<{operator:string;at:string|null}|undefined>{
    const {records}=await this.readPage("getRecordHistory",endpoints.getRecordHistory,"ixc_logs.id_tabela",recordId,correlationId,1,authorizedCustomerId,{oper:"=",sortname:"ixc_logs.id",sortorder:"asc",gridParam:[{TB:"ixc_logs.tabela",OP:"=",P:table},{TB:"ixc_logs.tipo",OP:"=",P:"inseriu"}]});
    const log=records[0];
    const operator=String(log?.operador??"").trim();
    if(!log||!operator)return undefined;
    const at=String(log.data??"").trim();
    return{operator,at:at&&!at.startsWith("0000")?at:null};
  }
  /**
   * O que o diagnóstico de "sem internet" precisa: o login (online? desde quando
   * caiu?), o contrato (bloqueado?) e as OS ainda abertas. Três consultas em
   * paralelo, contra as ~15 do `getSnapshot` — que traz pagamentos e plano que o
   * diagnóstico não usa, e o limite por minuto do IXC é de todo o processo.
   */
  /**
   * Tudo do serviço do cliente para o "sem internet" (Vinícius, 01/12: "analise por completo tudo sobre o cliente no
   * IXC"). Antes lia 5 contratos e 5 logins: cadastro com mais pontos pegava o errado. Agora lê todos (até 50), e o
   * sinal da fibra de cada login de contrato ativo (até 3). `online` do IXC tem TRÊS valores — S, N e **SS**, que é
   * login sem sessão nenhuma registrada (sem data de conexão, sem IP; medido em 01/12: 2.591 logins). SS conta como
   * desconectado e nunca conectado — antes virava "o IXC não informou", e a IA ficava sem diagnóstico.
   */
  async getServiceDiagnosis(customerId:string,correlationId:string,confirmedLoginId?:string):Promise<IxcServiceDiagnosisData>{
    this.guard.assertCustomer(customerId);
    const [logins,contracts,orders,customer]=await Promise.all([
      this.read("getConnection",endpoints.getConnection,"id_cliente",customerId,correlationId,50,customerId,{sortname:"radusuarios.id",sortorder:"desc"}),
      this.read("listContracts",endpoints.listContracts,"id_cliente",customerId,correlationId,50,customerId,{sortname:"cliente_contrato.id",sortorder:"desc"}),
      this.read("listServiceOrders",endpoints.listServiceOrders,"id_cliente",customerId,correlationId,20,customerId,{sortname:"su_oss_chamado.data_abertura",sortorder:"desc"}),
      // Só para saber se o endereço do cadastro tem coordenadas (a OS usa): sem elas, a IA pede a localização ao cliente.
      this.getCustomerRecord(customerId,correlationId).catch(()=>undefined),
    ]);
    const text=(raw:Record<string,unknown>,key:string)=>{const value=String(raw[key]??"").trim();return value&&!value.startsWith("0000-00-00")?value:undefined;};
    const coords=(raw:Record<string,unknown>|undefined)=>{if(!raw)return undefined;const lat=Number(String(raw.latitude??"").replace(",",".")),lng=Number(String(raw.longitude??"").replace(",","."));return Number.isFinite(lat)&&Number.isFinite(lng)&&lat!==0&&lng!==0;};
    const own=(raw:Record<string,unknown>)=>String(raw.id_cliente??customerId)===customerId;
    const activeContracts=new Set(contracts.filter((raw)=>own(raw)&&raw.status==="A").map((raw)=>String(raw.id??"")));
    // Sinal óptico da ONU: é o que separa "problema na casa" de "problema na rede". Dos logins dos contratos ativos
    // (os que podem estar sem internet), até 3; sem contrato ativo, o login mais novo. Falha aqui não derruba o diagnóstico.
    const ownActive=logins.filter((raw)=>own(raw)&&activeContracts.has(String(raw.id_contrato??"")));
    const candidates=confirmedLoginId ? ownActive.filter((raw)=>String(raw.id??"")===confirmedLoginId).slice(0,1) : ownActive.slice(0,3);
    const fiberLogins=(candidates.length||confirmedLoginId?candidates:logins.slice(0,1)).map((raw)=>String(raw.id??"")).filter(Boolean);
    const fiber=(await Promise.all(fiberLogins.map((loginId)=>this.read("getFiberSignal",endpoints.getFiberSignal,"radpop_radio_cliente_fibra.id_login",loginId,correlationId,2,customerId)
      .then((rows)=>rows.map((raw)=>({...raw,id_login:raw.id_login??loginId}))).catch(()=>[])))).flat();
    // "0.00" é o IXC sem leitura (ONU desligada ou sem fibra), não um sinal perfeito.
    const dbm=(raw:Record<string,unknown>,key:string)=>{const value=Number(String(raw[key]??"").replace(",","."));return Number.isFinite(value)&&value!==0?value:null;};
    return {
      fiber:fiber.map((raw)=>({loginId:String(raw.id_login),rxDbm:dbm(raw,"sinal_rx"),txDbm:dbm(raw,"sinal_tx"),readAt:text(raw,"data_sinal"),...(/^0+(?:[.,]0+)?$/.test(String((raw as Record<string, unknown>).sinal_rx??"").trim()) ? {explicitNoSignal:true} : {})})),
      logins:logins.filter(own).map((raw)=>({id:String(raw.id??""),contractId:text(raw,"id_contrato"),online:raw.online==="S"?true:raw.online==="N"||raw.online==="SS"?false:null,neverConnected:raw.online==="SS"||(!text(raw,"ultima_conexao_inicial")&&raw.online!=="S"),active:raw.ativo!=="N",addressSource:text(raw,"endereco_padrao_cliente"),hasCoordinates:coords(raw),lastConnectedAt:text(raw,"ultima_conexao_inicial"),lastDisconnectedAt:text(raw,"ultima_conexao_final"),disconnectReason:text(raw,"motivo_desconexao"),neighborhood:text(raw,"bairro")})),
      contracts:contracts.filter(own).map((raw)=>({id:String(raw.id??""),status:String(raw.status??""),internetStatus:String(raw.status_internet??""),trustUnlockActive:raw.desbloqueio_confianca_ativo==="S",hasCoordinates:coords(raw)})),
      customerHasCoordinates:coords(customer as Record<string,unknown>|undefined),
      // "F" é finalizada; o resto ainda está na fila de alguém.
      openServiceOrders:orders.filter((raw)=>String(raw.status??"")!=="F").map((raw)=>({id:String(raw.id??""),status:String(raw.status??""),subjectId:text(raw,"id_assunto"),contractId:text(raw,"id_contrato_kit"),openedAt:text(raw,"data_abertura")})),
    };
  }
  /**
   * Faturas em aberto de um cliente, da que vence primeiro. Mesmo filtro do
   * "Financeiro do cliente" da coleção Postman da IXC: liberada (a não liberada
   * fica oculta até para o próprio IXC) e nem recebida nem cancelada. Uma consulta.
   */
  async listOpenInvoicesOf(customerId:string,correlationId:string,limit=10,requireComplete=false){
    const filters:GridFilter[]=[{TB:"fn_areceber.liberado",OP:"=",P:"S"},{TB:"fn_areceber.status",OP:"=",P:"A"}];
    const {records,coverage}=await this.readPage("listInvoices",endpoints.listInvoices,"fn_areceber.id_cliente",customerId,correlationId,limit,customerId,{oper:"=",sortname:"fn_areceber.data_vencimento",sortorder:"asc",gridParam:filters});
    if (requireComplete && !coverage.complete) throw new IxcReadonlyError("IXC_INVOICE_LIST_INCOMPLETE");
    return records.map(IxcInvoiceMapper.map);
  }
  /**
   * Faturas abertas e liberadas que vencem numa data, na base inteira — a cobrança proativa
   * (lembrete, vence hoje, atraso, véspera do bloqueio). Uma consulta por página de até 500.
   * Sem base inteira a trava recusa: lembrete a cliente fora da allowlist não sai por engano.
   */
  async listOpenInvoicesDue(date:string,page:number,pageSize:number,correlationId:string):Promise<{items:IxcDueInvoiceDto[];total:number}>{
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date))throw new IxcReadonlyError("IXC_INVALID_DATE");
    const {records,total}=await this.readPage("listInvoices",endpoints.listInvoices,"fn_areceber.data_vencimento",date,correlationId,Math.min(Math.max(pageSize,1),500),"",
      {oper:"=",page:Math.max(page,1),sortname:"fn_areceber.id",sortorder:"asc",gridParam:[{TB:"fn_areceber.status",OP:"=",P:"A"},{TB:"fn_areceber.liberado",OP:"=",P:"S"}]});
    return {total,items:records.map((raw)=>({id:String(raw.id),customerId:String(raw.id_cliente??""),dueAt:String(raw.data_vencimento??""),value:Number(String(raw.valor_aberto??raw.valor??"0").replace(",","."))||0}))};
  }
  /** Contato de vários clientes numa consulta só (`IN`, até 200): o aviso não lê cliente por cliente. */
  async listCustomerContacts(ids:string[],correlationId:string):Promise<IxcCustomerContactDto[]>{
    const clean=[...new Set(ids.filter((id)=>/^[1-9]\d{0,31}$/.test(id)))].slice(0,200);
    if(!clean.length)return [];
    const {records}=await this.readPage("listCustomers","cliente","cliente.id",clean.join(","),correlationId,clean.length,"",{oper:"IN",sortname:"cliente.id"});
    return this.toContacts(records,correlationId);
  }
  /** Clientes ativos de um bairro (aviso de massiva e manutenção), paginado. A cidade é conferida por quem chama. */
  async listCustomersInNeighborhood(neighborhood:string,page:number,pageSize:number,correlationId:string):Promise<{items:IxcCustomerContactDto[];total:number}>{
    const value=neighborhood.trim();
    if(!value)return {items:[],total:0};
    const {records,total}=await this.readPage("listCustomers","cliente","cliente.bairro",value,correlationId,Math.min(Math.max(pageSize,1),500),"",
      {oper:"=",page:Math.max(page,1),sortname:"cliente.id",gridParam:[{TB:"cliente.ativo",OP:"=",P:"S"}]});
    return {total,items:await this.toContacts(records,correlationId)};
  }
  /**
   * Cadastros criados depois de `lastId` (o `id` do cliente cresce com a criação, como o do contrato), do mais antigo
   * ao mais novo, com a data de cadastro. É o gatilho das boas-vindas: pega também o cadastro feito direto no IXC, sem
   * passar pelo funil do LZR.
   */
  async listCustomersCreatedAfter(lastId:number,pageSize:number,correlationId:string):Promise<Array<IxcCustomerContactDto&{createdAt:string}>>{
    const {records}=await this.readPage("listCustomers","cliente","cliente.id",String(Math.max(lastId,0)),correlationId,Math.min(Math.max(pageSize,1),100),"",
      {oper:">",page:1,sortname:"cliente.id",sortorder:"asc"});
    const contacts=await this.toContacts(records,correlationId);
    const created=new Map(records.map((raw)=>[String(raw.id),String(raw.data_cadastro??"").trim()]));
    return contacts.map((contact)=>({...contact,createdAt:created.get(contact.id)??""}));
  }
  /** Clientes ativos que fazem aniversário no dia (`MM-DD`), paginado — a data no IXC é `AAAA-MM-DD`. */
  async listCustomersBornOn(monthDay:string,page:number,pageSize:number,correlationId:string):Promise<{items:IxcCustomerContactDto[];total:number}>{
    if(!/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(monthDay))return {items:[],total:0};
    const {records,total}=await this.readPage("listCustomers","cliente","cliente.data_nascimento",`%-${monthDay}`,correlationId,Math.min(Math.max(pageSize,1),500),"",
      {oper:"L",page:Math.max(page,1),sortname:"cliente.id",gridParam:[{TB:"cliente.ativo",OP:"=",P:"S"}]});
    return {total,items:await this.toContacts(records,correlationId)};
  }
  /** O cadastro mais novo do IXC: onde as boas-vindas começam na primeira vez (sem mandar para a base inteira). */
  async latestCustomerId(correlationId:string):Promise<number|null>{
    const {records}=await this.readPage("listCustomers","cliente","cliente.id","0",correlationId,1,"",{oper:">",page:1,sortname:"cliente.id",sortorder:"desc"});
    const id=Number(records[0]?.id);
    return Number.isSafeInteger(id)&&id>0?id:null;
  }
  private async toContacts(records:Record<string,unknown>[],correlationId:string):Promise<IxcCustomerContactDto[]>{
    const codes=[...new Set(records.map((raw)=>String(raw.cidade??"").trim()).filter(Boolean))];
    const names=new Map<string,string>();
    for(const code of codes){const name=await this.resolveCityName(code,correlationId,"").catch(()=>undefined);if(name)names.set(code,name);}
    const text=(raw:Record<string,unknown>,key:string)=>String(raw[key]??"").trim();
    return records.map((raw)=>({id:String(raw.id),name:text(raw,"nome_social")||text(raw,"razao"),mobile:text(raw,"telefone_celular"),whatsapp:text(raw,"whatsapp"),
      active:text(raw,"ativo")!=="N",neighborhood:text(raw,"bairro"),city:names.get(text(raw,"cidade"))??""}));
  }
  /** Lê até 50 contratos e exige comprovação de que a lista do titular está completa. */
  async listTrustUnlockContracts(customerId:string,correlationId:string){
    this.guard.assertCustomer(customerId);
    if(!/^[1-9]\d{0,31}$/.test(customerId))throw new IxcReadonlyError("IXC_CONTRACT_UNCONFIRMED");
    const {records,coverage}=await this.readPage("listContracts",endpoints.listContracts,"cliente_contrato.id_cliente",customerId,correlationId,50,customerId,
      {oper:"=",page:1,sortname:"cliente_contrato.id",sortorder:"asc"});
    if(!coverage.complete||records.some(row=>String(row.id_cliente??"")!==customerId||!/^[1-9]\d{0,31}$/.test(String(row.id??""))||
      typeof row.status!=="string"||!row.status.trim()||(row.status==="A"&&(typeof row.status_internet!=="string"||!/^(A|D|CM|CA|FA|AA)$/.test(row.status_internet)))))
      throw new IxcReadonlyError("IXC_CONTRACT_UNCONFIRMED");
    return records.map(row=>({id:String(row.id),status:String(row.status),internetStatus:String(row.status_internet??"")}));
  }
  /**
   * O que a regra do desbloqueio de confiança precisa: situação da internet no contrato, se o
   * desbloqueio está valendo, a data do último uso (`dt_ult_des_bloq_conf`) e as faturas pagas
   * depois dele — para saber se aquela vez foi paga em dia.
   */
  async getTrustUnlockFacts(customerId:string,contractId:string,correlationId:string,allowCustomerPaymentHistory=false):Promise<IxcTrustUnlockFacts>{
    const {records,coverage}=await this.readPage("listContracts",endpoints.listContracts,"cliente_contrato.id",contractId,correlationId,2,customerId);
    const contract=records[0];
    if(!coverage.complete||records.length!==1)throw new IxcReadonlyError("IXC_CONTRACT_UNCONFIRMED");
    if(!contract||String(contract.id)!==contractId||String(contract.id_cliente)!==customerId||contract.status!=="A")throw new IxcReadonlyError("IXC_CONTRACT_UNCONFIRMED");
    const date=(value:unknown)=>{const v=String(value??"").trim();return v&&!v.startsWith("0000-00-00")?v:null;};
    const lastUnlockAt=date(contract.dt_ult_des_bloq_conf);
    if(lastUnlockAt&&!allowCustomerPaymentHistory)throw new IxcReadonlyError("IXC_CONTRACT_PAYMENT_HISTORY_UNCONFIRMED");
    const paid=lastUnlockAt?await this.read("listInvoices",endpoints.listInvoices,"fn_areceber.id_cliente",customerId,correlationId,12,customerId,
      {oper:"=",sortname:"fn_areceber.pagamento_data",sortorder:"desc",gridParam:[{TB:"fn_areceber.status",OP:"=",P:"R"}]}):[];
    return {
      contractId,internetStatus:String(contract.status_internet??""),trustUnlockActive:contract.desbloqueio_confianca_ativo==="S",lastUnlockAt,
      overdueCount:Number(contract.num_parcelas_atraso??0)||0,
      paidAfterUnlock:paid.map((raw)=>({dueAt:date(raw.data_vencimento)??"",paidAt:date(raw.pagamento_data)??""})).filter((item)=>item.paidAt&&lastUnlockAt&&item.paidAt.slice(0,10)>=lastUnlockAt.slice(0,10)),
    };
  }
  /** Contagem de faturas em aberto na base inteira: uma consulta, sem varrer registro. */
  async countOpenInvoices(correlationId:string){
    return (await this.readPage("listInvoices",endpoints.listInvoices,"fn_areceber.status","A",correlationId,1,"",{oper:"=",sortname:"fn_areceber.id"})).total;
  }
  async getOpenInvoicesForDispatch(customerId:string,correlationId:string):Promise<IxcInvoiceDto[]>{
    if(!/^[1-9]\d{0,31}$/.test(customerId))throw new IxcReadonlyError("IXC_INVALID_INVOICE_REFERENCE");
    const {records,coverage}=await this.readPage("listInvoices",endpoints.listInvoices,"fn_areceber.id_cliente",customerId,correlationId,20,customerId,{
      oper:"=",page:1,sortname:"fn_areceber.id",
      gridParam:[{TB:"fn_areceber.status",OP:"=",P:"A"}],
    });
    if(!coverage.complete)throw new IxcReadonlyError("IXC_INCOMPLETE_INVOICE_RESPONSE");
    const id=(value:unknown)=>typeof value==="string"?value:typeof value==="number"&&Number.isSafeInteger(value)?String(value):"";
    if(records.some(row=>!/^[1-9]\d{0,31}$/.test(id(row.id))||id(row.id_cliente)!==customerId||row.status!=="A"))throw new IxcReadonlyError("IXC_INVOICE_SCOPE_MISMATCH");
    return records.map(IxcInvoiceMapper.map);
  }
  /** Fresh exact ownership proof before reading one payment page. No snapshot or writes. */
  async getInvoicePaymentPage(customerId:string,invoiceId:string,page:number,correlationId:string){
    this.guard.assertCustomer(customerId);
    if(!/^[1-9]\d{0,31}$/.test(customerId)||!/^[1-9]\d{0,31}$/.test(invoiceId)||!Number.isSafeInteger(page)||page<1||page>1000)throw new IxcReadonlyError("IXC_INVALID_PAYMENT_PAGE");
    const confirmOwnership=async()=>{
      const owned=await this.readPage("listInvoices",endpoints.listInvoices,"fn_areceber.id",invoiceId,correlationId,2,customerId);
      if(!owned.coverage.complete||owned.records.length!==1||String(owned.records[0].id)!==invoiceId||String(owned.records[0].id_cliente)!==customerId)throw new IxcReadonlyError("IXC_INVOICE_OWNERSHIP_UNCONFIRMED");
    };
    await confirmOwnership();
    const result=await this.readPage("listPayments",endpoints.listPayments,"id_receber",invoiceId,correlationId,10,customerId,{page,sortname:"fn_movim_finan.id",sortorder:"desc"});
    const reject=(reason:string):never=>{
      // Fixed reason codes and shape only: never record IDs, raw response, field values or secrets.
      this.emit("ixc.paymentPageValidation",correlationId,0,"blocked",{reason,rowsValid:result.rowsValid,pageMatches:result.pageMatches,withinLimit:result.records.length<=10,count:result.records.length});
      throw new IxcReadonlyError(reason);
    };
    if(!result.rowsValid)reject("IXC_PAYMENT_ROWS_INVALID");
    if(!result.totalValid)reject("IXC_PAYMENT_TOTAL_INVALID");
    if(!result.pageMatches)reject("IXC_PAYMENT_PAGE_MISMATCH");
    if(result.records.length>10)reject("IXC_PAYMENT_PAGE_LIMIT");
    for(const row of result.records){
      const reference=paymentInvoiceReference(row);
      if(reference.state==="invalid")reject("IXC_PAYMENT_INVOICE_LINK_INVALID");
      if(reference.state==="missing")reject("IXC_PAYMENT_INVOICE_LINK_MISSING");
      if(reference.state==="conflict")reject("IXC_PAYMENT_INVOICE_LINK_CONFLICT");
      if(reference.id!==invoiceId)reject("IXC_PAYMENT_INVOICE_LINK_MISMATCH");
    }
    const ids=result.records.map(row=>String(row.id).trim());
    if(new Set(ids).size!==ids.length)reject("IXC_PAYMENT_ID_DUPLICATE");
    if(ids.some((id,index)=>index>0&&/^\d+$/.test(id)&&/^\d+$/.test(ids[index-1])&&BigInt(id)>=BigInt(ids[index-1])))reject("IXC_PAYMENT_ORDER_UNCONFIRMED");
    const total=result.coverage.total,offset=(page-1)*10;
    if(total!==null&&(offset+result.records.length>total||(offset<total&&result.records.length!==Math.min(10,total-offset))))reject("IXC_PAYMENT_CARDINALITY_UNCONFIRMED");
    // Recheck after reading: a reassigned invoice must not disclose its payments.
    // This is not an atomic IXC snapshot; a change and reversal between reads remains undetectable.
    await confirmOwnership();
    return {customerId,invoiceId,page,pageSize:10,total,hasMore:total===null?null:offset+result.records.length<total,scope:"invoice-page" as const,
      items:result.records.map(row=>{const payment=IxcPaymentMapper.map(row,customerId);const raw=row.valor;const decimal=typeof raw==="number"||(typeof raw==="string"&&/^\d+(?:[.,]\d+)?$/.test(raw.trim()));const value=decimal?payment.value:undefined;return {id:payment.id,invoiceId,paidAt:payment.paidAt??null,method:payment.method,value:typeof value==="number"&&Number.isFinite(value)&&value>=0&&Number.isSafeInteger(Math.round(value*100))?Math.round(value*100)/100:null};})};
  }
  /** Bounded recent-first traversal; never implies a complete history beyond the cap. */
  private async readSnapshotPages(operation:"listContracts"|"listInvoices"|"listServiceOrders",resource:string,customerId:string,correlationId:string){
    const pageSize=20,limit=operation==="listInvoices"?100:60;const records:Record<string,unknown>[]=[];const ids=new Set<string>();let total:number|null=null;
    const result=(complete=false)=>({records,total:total??records.length,coverage:{read:records.length,total,complete,limit}});
    for(let page=1;page<=limit/pageSize;page++){
      let next:Awaited<ReturnType<IxcReadonlyProvider["readPage"]>>;
      try{next=await this.readPage(operation,resource,"id_cliente",customerId,correlationId,pageSize,customerId,{page,sortname:`${resource}.id`,sortorder:"desc"});}
      catch(error){if(page===1)throw error;return result();}
      const known=next.coverage.total;
      // A moving total, bad page, foreign/duplicate ID or unexpected ordering is uncertain.
      if(!next.rowsValid||!next.pageMatches||(total!==null&&known!==total)||next.records.length>pageSize)return result();
      total=known;
      for(const row of next.records){
        const id=String(row.id??"");const previous=records.at(-1);
        if(!id.trim()||String(row.id_cliente??"")!==customerId||ids.has(id)||(previous&&/^\d+$/.test(id)&&/^\d+$/.test(String(previous.id))&&BigInt(id)>=BigInt(String(previous.id))))return result();
        ids.add(id);records.push(row);
      }
      if(total===null)return result();
      if(records.length===total)return result(true);
      if(records.length>total||next.records.length!==pageSize)return result();
    }
    return result();
  }
  async getSnapshot(customerId:string,correlationId:string,force=false):Promise<IxcCustomerSnapshot>{
    this.guard.assertCustomer(customerId); const cached=!force?this.cache.get(customerId):undefined;if(cached){this.emit("ixc.snapshot",correlationId,0,"cache-hit",{customerId:"[MASKED]"});return{...cached,cache:"hit",metrics:{...cached.metrics,totalLatencyMs:0}};}this.durations.set(correlationId,{});
    const started=this.now();
    try{
      const customerRows=await this.read("getCustomer","cliente","id",customerId,correlationId,1);if(!customerRows[0])throw new Error("IXC_CUSTOMER_NOT_FOUND");
      if(customerRows.length!==1||String(customerRows[0].id??"")!==customerId)throw new Error("IXC_CUSTOMER_SCOPE_MISMATCH");
      const settled=await Promise.allSettled([
        this.readSnapshotPages("listContracts",endpoints.listContracts,customerId,correlationId),
        this.readSnapshotPages("listInvoices",endpoints.listInvoices,customerId,correlationId),
        this.readSnapshotPages("listServiceOrders",endpoints.listServiceOrders,customerId,correlationId),
        this.readPage("getConnection",endpoints.getConnection,"id_cliente",customerId,correlationId),
      ]);
      const rows=(index:number)=>settled[index].status==="fulfilled"?settled[index].value.records:[];
      const sourceNames=["contracts","invoices","serviceOrders","connection"] as const;
      const coverage:IxcCustomerSnapshot["coverage"]={};
      for(const [index,name] of sourceNames.entries()){
        const result=settled[index];
        coverage[name]=result.status==="fulfilled"?{...result.value.coverage,read:rows(index).length,
          complete:result.value.coverage.complete&&rows(index).every(row=>String(row.id_cliente??"")===customerId)}:{read:0,total:null,complete:false,limit:20};
      }
      const contracts=rows(0).map(IxcContractMapper.map);let plan=null;let planFailed=false;
      if(coverage.contracts?.complete&&contracts.length===1&&contracts[0]?.planId&&contracts[0].customerId===customerId){try{const planRows=await this.read("getPlan",endpoints.getPlan,"id",contracts[0].planId,correlationId,1,customerId);if(planRows.length!==1||String(planRows[0].id??"")!==contracts[0].planId)throw new Error("IXC_PLAN_SCOPE_MISMATCH");plan=IxcPlanMapper.map(planRows[0]);contracts[0]={...contracts[0],planName:plan.name,monthlyValue:plan.value};}catch{planFailed=true;}}
      // `fn_movim_finan` (pagamentos) não tem coluna id_cliente -- filtrar por ela sempre
      // devolvia página de erro do próprio IXC, nunca um problema de rede. O vínculo real é
      // por fatura (id_receber), então busca-se por fatura já sabidamente do cliente
      // (confirmada pela consulta de faturas acima). Limitado às primeiras 10 faturas lidas
      // para não disparar uma fatura de chamadas por atendimento.
      const invoiceRows=rows(1);let payments:ReturnType<typeof IxcPaymentMapper.map>[]=[];let paymentsFailed=false;
      const paymentInvoices=invoiceRows.filter(invoice=>String(invoice.id_cliente??"")===customerId&&String(invoice.id??"").trim()&&invoiceRows.filter(other=>String(other.id)===String(invoice.id)).length===1).slice(0,10);
      const paymentScope={invoicesRead:invoiceRows.length,invoiceTotal:coverage.invoices?.total??null,invoicesRequested:paymentInvoices.length,invoicesConfirmed:0,invoiceLimit:10};
      coverage.payments={read:0,total:coverage.invoices?.complete&&invoiceRows.length===0?0:null,complete:coverage.invoices?.complete===true&&invoiceRows.length===0,limit:100};
      if(paymentInvoices.length>0){
        const paymentSettled=await Promise.allSettled(paymentInvoices.map((invoice)=>{
          const invoiceId=String((invoice as Record<string,unknown>).id??"");
          return this.readPage("listPayments",endpoints.listPayments,"id_receber",invoiceId,correlationId,10,customerId,{sortname:"fn_movim_finan.id",sortorder:"desc"});
        }));
        payments=paymentSettled.flatMap((item,index)=>item.status==="fulfilled"?item.value.records.slice(0,10).filter(row=>paymentMatchesInvoice(row,String(paymentInvoices[index].id))).map((row)=>IxcPaymentMapper.map(row,customerId)):[]);
        paymentsFailed=paymentSettled.some((item)=>item.status==="rejected");
        paymentScope.invoicesConfirmed=paymentSettled.filter((item,index)=>item.status==="fulfilled"&&item.value.coverage.complete&&item.value.records.every(row=>paymentMatchesInvoice(row,String(paymentInvoices[index].id)))).length;
        const complete=coverage.invoices?.complete===true&&invoiceRows.length<=10&&paymentInvoices.length===invoiceRows.length&&paymentSettled.every((item,index)=>item.status==="fulfilled"&&item.value.coverage.complete&&item.value.records.every(row=>paymentMatchesInvoice(row,String(paymentInvoices[index].id))));
        coverage.payments={read:payments.length,total:complete?payments.length:null,complete,limit:100};
      }
      let customer=IxcCustomerMapper.map(customerRows[0]);
      const cityCode=String(customerRows[0].cidade??"").trim();
      if(cityCode){const cityName=await this.resolveCityName(cityCode,correlationId,customerId);if(cityName)customer={...customer,city:cityName};}
      const snapshot:IxcCustomerSnapshot={customer,contracts,plan,invoices:invoiceRows.map(IxcInvoiceMapper.map),payments,serviceOrders:rows(2).map(IxcServiceOrderMapper.map),connection:rows(3)[0]?IxcConnectionMapper.map(rows(3)[0]):null,paymentScope,coverage,partialSources:[...settled.flatMap((item,index)=>item.status==="rejected"?[sourceNames[index]]:[]),...(planFailed?["plan"]:[]),...(paymentsFailed?["payments"]:[])],metrics:{totalLatencyMs:this.now()-started,blockLatencies:{...(this.durations.get(correlationId)??{})}},fetchedAt:new Date(this.now()).toISOString(),mode:"staging-readonly",cache:"miss"};
      this.cache.set(customerId,snapshot);this.emit("ixc.snapshot",correlationId,this.now()-started,"success",{partial:settled.some((item)=>item.status==="rejected")});return snapshot;
    }catch(error){this.emit("ixc.snapshot",correlationId,this.now()-started,"failed",{error:error instanceof Error?error.name:"unknown"});throw error;}
  }
  /** Fresh, exact read; never use a partial/cached snapshot to authorize a write. */
  async getServiceOrderContract(customerId:string,contractId:string,correlationId:string){
    if(!/^[1-9]\d{0,31}$/.test(contractId))throw new IxcReadonlyError("IXC_CONTRACT_UNCONFIRMED");
    const page=await this.readPage("listContracts","cliente_contrato","cliente_contrato.id",contractId,correlationId,2,customerId,
      {oper:"=",gridParam:[{TB:"cliente_contrato.id_cliente",OP:"=",P:customerId}]});
    const row=page.records[0];
    if(!page.coverage.complete||page.coverage.total!==1||page.records.length!==1||String(row.id)!==contractId||String(row.id_cliente)!==customerId||row.status!=="A")
      throw new IxcReadonlyError("IXC_CONTRACT_UNCONFIRMED");
    return {id:contractId,customerId,status:"A" as const};
  }
  /**
   * Contratos ATIVOS do cliente, com a prova de que a lista veio inteira. O diagnóstico lê só 5
   * contratos (os mais antigos primeiro): no cadastro 24088 os 5 eram inativos e o ativo ficou de fora.
   * Abrir OS no contrato errado é pior que não abrir — por isso `complete`.
   */
  async listActiveContracts(customerId:string,correlationId:string){
    const page=await this.readPage("listContracts",endpoints.listContracts,"id_cliente",customerId,correlationId,10,customerId,
      {oper:"=",gridParam:[{TB:"cliente_contrato.status",OP:"=",P:"A"}]});
    const ids=page.records.filter((raw)=>String(raw.id_cliente)===customerId&&raw.status==="A").map((raw)=>String(raw.id??"")).filter(Boolean);
    return {ids,complete:page.coverage.complete&&page.coverage.total===page.records.length&&ids.length===page.records.length};
  }
  /** Logins de UM contrato (o diagnóstico lê só 5 do cliente inteiro). Só id e se está online. */
  async listContractLogins(customerId:string,contractId:string,correlationId:string){
    if(!/^[1-9]\d{0,31}$/.test(contractId))throw new IxcReadonlyError("IXC_CONTRACT_UNCONFIRMED");
    const page=await this.readPage("getConnection",endpoints.getConnection,"id_cliente",customerId,correlationId,20,customerId,
      {oper:"=",gridParam:[{TB:"radusuarios.id_contrato",OP:"=",P:contractId}]});
    const logins=page.records.filter((raw)=>String(raw.id_contrato)===contractId).map((raw)=>({id:String(raw.id??""),online:raw.online==="S"?true:raw.online==="N"||raw.online==="SS"?false:null})).filter((login)=>login.id);
    return {logins,complete:page.coverage.complete&&page.coverage.total===page.records.length&&logins.length===page.records.length};
  }
  /**
   * As três fontes de endereço da OS. O login diz qual vale em `endereco_padrao_cliente`:
   * S = do cliente, C = do contrato, N = o próprio login (lição do SeeNet: o "C" existia e ninguém sabia).
   * Cada registro é conferido como sendo DESTE cliente antes de servir de endereço.
   */
  async getServiceOrderAddressSources(customerId:string,contractId:string,loginId:string|undefined,correlationId:string){
    const ids=[contractId,loginId].filter(Boolean) as string[];
    if(!ids.every((id)=>/^[1-9]\d{0,31}$/.test(id)))throw new IxcReadonlyError("IXC_ADDRESS_UNCONFIRMED");
    const [customer,contractRows,loginRows]=await Promise.all([
      this.getCustomerRecord(customerId,correlationId),
      this.read("listContracts",endpoints.listContracts,"cliente_contrato.id",contractId,correlationId,2,customerId),
      loginId?this.read("getConnection",endpoints.getConnection,"radusuarios.id",loginId,correlationId,2,customerId):Promise.resolve([]),
    ]);
    const contract=contractRows.find((row)=>String(row.id)===contractId&&String(row.id_cliente)===customerId);
    const login=loginRows.find((row)=>String(row.id)===loginId&&String(row.id_cliente)===customerId);
    if(!customer||String(customer.id)!==customerId||!contract||(loginId&&!login))throw new IxcReadonlyError("IXC_ADDRESS_UNCONFIRMED");
    return {customer,contract,login};
  }
  /** Nome da cidade e sigla da UF (o molde de endereço do IXC começa por `#uf# #cidade#`). */
  async getCityAndState(cityId:string,correlationId:string){
    if(!/^[1-9]\d{0,31}$/.test(cityId))return undefined;
    const [city]=await this.read("getCity",endpoints.getCity,"cidade.id",cityId,correlationId,1,"");
    if(!city)return undefined;
    const ufId=String(city.uf??"");
    const [state]=/^[1-9]\d{0,31}$/.test(ufId)?await this.read("getCity","uf","uf.id",ufId,correlationId,1,""):[];
    return {name:String(city.nome??"").trim(),state:String(state?.sigla??"").trim()};
  }
  /** Configuração do assunto que a tela do IXC aplica ao abrir a OS: de onde vem o endereço e em que molde. */
  async getOsSubjectConfig(subjectId:string,correlationId:string){
    if(!/^[1-9]\d{0,31}$/.test(subjectId))return undefined;
    const {records}=await this.readPage("listOsCatalog","su_oss_assunto","su_oss_assunto.id",subjectId,correlationId,1,"");
    const row=records.find((item)=>String(item.id)===subjectId);
    if(!row)return undefined;
    return {id:subjectId,addressOrigin:String(row.endereco_padrao??"").trim(),addressFormat:String(row.formato_endereco??"").trim(),loginRequired:row.login_obrigatorio==="S",active:row.ativo!=="N"};
  }
  /** OS abertas (não F nem C) de um técnico — o mesmo filtro com que o SeeNet monta a lista do celular dele. */
  async countOpenOrdersOfTechnician(technicianId:string,correlationId:string){
    if(!/^[1-9]\d{0,31}$/.test(technicianId))throw new IxcReadonlyError("IXC_TECHNICIAN_INVALID");
    const page=await this.readPage("getTechnicianWorkload",endpoints.listServiceOrders,"su_oss_chamado.id_tecnico",technicianId,correlationId,1,"",
      {oper:"=",gridParam:[{TB:"su_oss_chamado.status",OP:"!=",P:"F"},{TB:"su_oss_chamado.status",OP:"!=",P:"C"}]});
    // Sem total o IXC não disse quantas são: melhor não escolher técnico do que escolher às cegas.
    if(typeof page.coverage.total!=="number")throw new IxcReadonlyError("IXC_WORKLOAD_UNKNOWN");
    return page.coverage.total;
  }
  /** Reconcile a known OS only; a missing/ambiguous response never releases a reservation. */
  async reconcileServiceOrder(customerId:string,contractId:string,orderId:string,correlationId:string){
    if(![customerId,contractId,orderId].every(id=>/^[1-9]\d{0,31}$/.test(id)))throw new IxcReadonlyError("IXC_OS_UNCONFIRMED");
    const page=await this.readPage("listServiceOrders","su_oss_chamado","su_oss_chamado.id",orderId,correlationId,2,customerId,
      {oper:"=",gridParam:[{TB:"su_oss_chamado.id_cliente",OP:"=",P:customerId},{TB:"su_oss_chamado.id_contrato_kit",OP:"=",P:contractId}]});
    const row=page.records[0];
    if(!page.coverage.complete||page.coverage.total!==1||page.records.length!==1||String(row.id)!==orderId||String(row.id_cliente)!==customerId||String(row.id_contrato_kit)!==contractId||typeof row.status!=="string"||!row.status.trim())
      throw new IxcReadonlyError("IXC_OS_UNCONFIRMED");
    const coord=(value:unknown)=>{const raw=String(value??"").trim(); const number=raw?Number(raw.replace(",",".")):NaN; return Number.isFinite(number)?number:undefined;};
    return {id:orderId,customerId,contractId,status:row.status,latitude:coord(row.latitude),longitude:coord(row.longitude)};
  }
  invalidate(customerId:string){this.guard.assertCustomer(customerId);this.cache.delete(customerId);}
  private async resolveCityName(cityCode:string,correlationId:string,customerId:string):Promise<string|undefined>{
    const cached=this.cityCache.get(cityCode);if(cached)return cached;
    try{
      const rows=await this.read("getCity",endpoints.getCity,"id",cityCode,correlationId,1,customerId);
      const raw=rows[0] as Record<string,unknown>|undefined;if(!raw)return undefined;
      const name=["nome","cidade","descricao"].map((key)=>raw[key]).find((value)=>value!==undefined&&value!==null&&String(value).trim());
      if(!name)return undefined;
      const value=String(name).trim();this.cityCache.set(cityCode,value);return value;
    }catch{return undefined;}
  }
  health(){return{service:"IXC",mode:this.mode,state:this.breaker.state()==="open"?"degraded":"healthy",detail:this.guard.scope()==="full-base"?"Somente leitura; base inteira liberada":"Somente leitura; allowlist ativa",scope:this.guard.scope(),allowlist:this.guard.listMasked()};}
  private async read(operation:IxcReadOperation,resource:string,qtype:string,query:string,correlationId:string,rp=20,authorizedCustomerId=query,options?:ReadOptions):Promise<Record<string,unknown>[]>{
    return (await this.readPage(operation,resource,qtype,query,correlationId,rp,authorizedCustomerId,options)).records;
  }
  private async readPage(operation:IxcReadOperation,resource:string,qtype:string,query:string,correlationId:string,rp=20,authorizedCustomerId=query,options?:ReadOptions):Promise<{records:Record<string,unknown>[];total:number;coverage:IxcSnapshotCoverage;pageMatches:boolean;rowsValid:boolean;totalValid:boolean}>{
    this.guard.assertOperation(operation);if(!GLOBAL_SCOPE_OPERATIONS.has(operation))this.guard.assertCustomer(authorizedCustomerId);if(!this.breaker.canRequest())throw new Error("IXC_CIRCUIT_OPEN");
    const url=`${this.options.baseUrl.replace(/\/$/,"")}/webservice/v1/${resource}`;let last:unknown;
    const payload:Record<string,string>={qtype,query,oper:options?.oper??"=",page:String(options?.page??1),rp:String(rp),sortname:options?.sortname??"id",sortorder:options?.sortorder??"asc"};
    if(options?.gridParam?.length)payload.grid_param=JSON.stringify(options.gridParam);
    const maxAttempts=1+(this.options.retryLimit??1);for(let attempt=0;attempt<maxAttempts;attempt+=1){this.limiter.assert();const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),this.timeoutMs);const started=this.now();try{const response=await this.fetcher(url,{method:"POST",headers:{Authorization:`Basic ${basicCredential(this.options.token)}`,"Content-Type":"application/json","ixcsoft":"listar","x-correlation-id":correlationId},body:JSON.stringify(payload),signal:controller.signal});if(!response.ok){clearTimeout(timer);const retry=response.status===429||response.status>=500;if(retry&&attempt+1<maxAttempts){last=new IxcReadonlyError(`IXC_HTTP_${response.status}`);continue}throw new IxcReadonlyError(`IXC_HTTP_${response.status}`)}const body=await response.json() as IxcListResponse;clearTimeout(timer);const contractError=apiError(body);if(contractError)throw contractError;
    const records=Array.isArray(body.registros)?body.registros.filter((item):item is Record<string,unknown>=>!!item&&typeof item==="object"&&!Array.isArray(item)):[];
    const rawTotal=body.total;
    const knownTotal=(typeof rawTotal==="number"||(typeof rawTotal==="string"&&/^\d+$/.test(rawTotal)))&&Number.isSafeInteger(Number(rawTotal))&&Number(rawTotal)>=records.length?Number(rawTotal):null;
    // An absent total is unknown; an explicit malformed/contradictory total is not absence.
    const totalValid=rawTotal===undefined||rawTotal===null||knownTotal!==null;
    const validRows=Array.isArray(body.registros)&&body.registros.length===records.length&&records.every(row=>(typeof row.id==="string"&&!!row.id.trim())||(typeof row.id==="number"&&Number.isSafeInteger(row.id)&&row.id>0));
    const uniqueIds=new Set(records.map(row=>String(row.id))).size===records.length;
    const pageMatches=body.page===undefined||((typeof body.page==="string"||typeof body.page==="number")&&String(body.page)===String(options?.page??1));
    const firstPage=(options?.page??1)===1&&pageMatches;
    const coverage={read:records.length,total:knownTotal,complete:validRows&&uniqueIds&&firstPage&&knownTotal===records.length&&records.length<=rp,limit:rp};
    const total=Number(rawTotal??records.length);this.breaker.success();this.emit(`ixc.${operation}`,correlationId,this.now()-started,"success",{count:records.length});return{records,total:Number.isFinite(total)?total:records.length,coverage,pageMatches,rowsValid:validRows&&uniqueIds,totalValid};}catch(error){clearTimeout(timer);last=classifyError(error);if(attempt+1<maxAttempts&&(last as IxcReadonlyError).code==="IXC_TIMEOUT")continue;break;}}
    const failure=classifyError(last);this.breaker.failure();this.emit(`ixc.${operation}`,correlationId,0,"failed",sanitizeTelemetry({error:failure.code}) as Record<string,unknown>);throw failure;
  }
  private emit(event:string,correlationId:string,durationMs:number,status:IxcTrace["status"],attributes:Record<string,unknown>){if(event.startsWith("ixc.")&&event!=="ixc.snapshot"){const key=event.slice(4);this.durations.set(correlationId,{...(this.durations.get(correlationId)??{}),[key]:durationMs});}this.options.trace?.({event,correlationId,durationMs,status,attributes:sanitizeTelemetry(attributes) as Record<string,unknown>});}
}
