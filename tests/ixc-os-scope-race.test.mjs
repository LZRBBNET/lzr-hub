import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/pg-proxy";
import { DbIxcWriteOperationsRepository, requestServiceOrderOpen } from "../lib/platform/ixc-write-service.ts";

const scope = "service_order.scope";
const latch = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };
const base = (key, contractId = "202", subjectId = "14") => ({
  customerId:"101", contractId, confirmedContract:{ id:contractId, customerId:"101", status:"A" },
  subjectId, sectorId:"1", branchId:"1", priority:"N", message:"Relato sintético de fibra fora", idempotencyKey:key,
  correlationId:key, requestedBy:"test@example.invalid", knownSubjectIds:new Set(["14","9"]), knownSectorIds:new Set(["1"]), openSubjects:new Set(),
});
const newOrder = id => async () => ({ raw: { id } });
test("ledger SQL: encerramento CAS, família técnica, endereços distintos e legado incerto", {timeout:10000,skip:!process.env.LZR_PGLITE_MODULE}, async () => {
  const {PGlite}=await import(process.env.LZR_PGLITE_MODULE);
  const db=new PGlite();
  const before=process.env.FEATURE_IXC_WRITE, oldV2=process.env.FEATURE_IXC_OS_CONTRACT_RESERVATION;
  process.env.FEATURE_IXC_WRITE="true";
  try {
    for(const s of readFileSync(new URL("../drizzle/0009_flaky_whizzer.sql",import.meta.url),"utf8").split(/--> statement-breakpoint/)) await db.exec(s);
    const repo=new DbIxcWriteOperationsRepository(drizzle((query, params, method) => db.query(query, params, { rowMode: method === "all" ? "array" : "object" })));
    const start=async (tag,id)=>requestServiceOrderOpen(base(tag),repo,newOrder(id));
    assert.equal((await start("old","303")).status,"success");
    const prev=(await repo.listSince("2000")).find(row=>row.operation===scope);
    const bothRead=latch(), aWriting=latch(), finishA=latch();
    let checks=0, external=0;
    const check=(tag)=>async (old)=>{
      assert.equal(old.id,prev.id);
      if(++checks===2) bothRead.open();
      await bothRead.promise;
      if(tag==="B") await aWriting.promise;
      return true;
    };
    const a=requestServiceOrderOpen({...base("A"),settleStaleScope:check("A")},repo,async()=>{ external++; aWriting.open(); await finishA.promise; return {raw:{id:"304"}}; });
    const b=requestServiceOrderOpen({...base("B"),settleStaleScope:check("B")},repo,async()=>{ external++; return {raw:{id:"305"}}; });
    try {
      assert.equal((await b).status,"blocked");
      await repo.finishClaim(prev.idempotencyKey,"success","stale completion",scope,prev.id);
      assert.equal((await repo.findByIdempotencyKey(scope,prev.idempotencyKey)).status,"pending");
    } finally { finishA.open(); }
    assert.equal((await a).status,"success");
    assert.equal(external,1);
    assert.equal((await requestServiceOrderOpen(base("A"),repo,newOrder("999"))).replay,true);

    process.env.FEATURE_IXC_OS_CONTRACT_RESERVATION="true";
    const closed = async () => true;
    const proofOther = async (_legacy,id,os) => id==="202" && os==="304";
    const go=(tag,contractId,subjectId,id)=>requestServiceOrderOpen({...base(tag,contractId,subjectId),settleStaleScope:closed,verifyLegacyOtherAddress:proofOther},repo,newOrder(id));
    assert.equal((await go("v2-first","202","14","401")).status,"success");
    assert.equal((await requestServiceOrderOpen({...base("v2-moto-same","202","9"),verifyLegacyOtherAddress:proofOther,
      settleStaleScope:async row=>!row.invoiceId.startsWith("tecnico:")},repo,newOrder("402"))).status,"blocked");
    assert.equal((await go("v2-second","203","9","403")).status,"success");
    // Outro assunto não autoriza abrir uma segunda OS no mesmo local
    // enquanto a primeira escrita está pendente (moto/carro podem variar).
    const active=latch(), release=latch();
    const first=requestServiceOrderOpen({...base("v2-overlap-car","205","14"),verifyLegacyOtherAddress:proofOther},repo,async()=>{
      active.open(); await release.promise; return {raw:{id:"405"}};
    });
    await active.promise;
    try {
      const conflicting=await requestServiceOrderOpen({...base("v2-overlap-moto","205","9"),verifyLegacyOtherAddress:proofOther},repo,async()=>{
        assert.fail("assunto alternativo não pode escrever enquanto a reserva técnica existe");
      });
      assert.equal(conflicting.status,"blocked");
    } finally { release.open(); }
    assert.equal((await first).status,"success");
    const legacyMotoKey=(await import("node:crypto")).createHash("sha256").update(JSON.stringify(["101","9"])).digest("hex");
    await repo.claim({operation:scope,idempotencyKey:legacyMotoKey,customerId:"101",invoiceId:"assunto:9",status:"pending",requestedBy:"test@example.invalid",correlationId:"ambiguous",detail:"Retorno perdido"});
    assert.equal((await go("v2-legacy-ambiguous","204","14","404")).status,"blocked");
    assert.deepEqual((await repo.listSince("2000")).filter(x=>x.operation===scope && x.invoiceId.startsWith("tecnico:")).map(x=>x.invoiceId).sort(),["tecnico:contrato:202","tecnico:contrato:203","tecnico:contrato:205"]);
  } finally {
    if(before===undefined) delete process.env.FEATURE_IXC_WRITE; else process.env.FEATURE_IXC_WRITE=before;
    if(oldV2===undefined) delete process.env.FEATURE_IXC_OS_CONTRACT_RESERVATION; else process.env.FEATURE_IXC_OS_CONTRACT_RESERVATION=oldV2;
    await db.close();
  }
});
