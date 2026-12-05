import test from "node:test";
import assert from "node:assert/strict";
import {CHANNEL_NAME,MemoryChannelRepository,isDirectHumanRequest,processChannelMessage} from "../lib/platform/n8n-channel-service.ts";
import {MemoryTicketRepository,startTriage} from "../lib/platform/triage-service.ts";

test("pedido humano explícito e natural; não dispara para negação, menção ou pedido misto",()=>{
  for(const text of ["Quero falar com uma atendente","Boa noite, preciso falar com um humano, por favor","Me passa pra atendente"]) assert.ok(isDirectHumanRequest(text),text);
  for(const text of ["Não quero falar com uma atendente","A atendente disse que volta","quero falar com uma atendente e quero Pix","chama um técnico","vou falar com uma atendente"]) assert.equal(isDirectHumanRequest(text),false,text);
});

async function scenario({auto=true,persist=true,transport=true}={}){
  const now=Date.parse("2026-12-04T00:30:00Z");
  const tickets=new MemoryTicketRepository(),messages=new MemoryChannelRepository();
  const conversationId="synthetic-human-handoff";
  const args={channel:CHANNEL_NAME,conversationId,lookup:async()=>undefined,now};
  const started=await startTriage(tickets,args);
  await tickets.update(started.ticket.id,{queue:"tecnico",intent:"technical_no_connection",stage:"routed",intake:{serviceOrderId:"70001"}});
  tickets.failUpdates=!persist;
  const output=[];
  const input={externalConversationId:conversationId,text:"Quero falar com uma atendente",idempotencyKey:"synthetic-handoff",correlationId:"one"};
  const options={autoReply:auto,directHumanEnabled:true,triage:started.hooks,now,send:async msg=>{
    assert.equal((await tickets.findOpen(CHANNEL_NAME,conversationId)).stage,persist?"handoff":"routed");
    output.push(msg.text); return transport?{sent:true,messageId:"wamid.local"}:{sent:false,reason:"synthetic failure"};
  }};
  const result=await processChannelMessage(messages,input,undefined,options);
  const replay=await processChannelMessage(messages,input,undefined,options);
  assert.deepEqual(result,replay);
  return {result,output,ticket:await tickets.findOpen(CHANNEL_NAME,conversationId),history:await messages.getHistory(CHANNEL_NAME,conversationId),protocol:started.ticket.protocol};
}
test("já sabe o assunto: confirma a fila de Suporte e mantém protocolo/O.S. sem perguntar de novo",async()=>{
  const s=await scenario();
  assert.equal(s.ticket.stage,"handoff");assert.equal(s.ticket.queue,"tecnico");assert.equal(s.ticket.intake.serviceOrderId,"70001");
  assert.equal(s.ticket.protocol,s.protocol);assert.equal(s.result.handoff,true);assert.equal(s.output.length,1);
  assert.match(s.output[0],/fila do Suporte/);assert.match(s.output[0],new RegExp(s.protocol));
  assert.doesNotMatch(s.output[0],/assunto|prazo|hoje|amanhã|em breve|\?/i);
  assert.equal(s.history.at(-1).sentBy,"ia");
});
test("posse humana ou falha do WhatsApp não remove a fila",async()=>{
  const silent=await scenario({auto:false});assert.equal(silent.output.length,0);assert.equal(silent.ticket.stage,"handoff");assert.equal(silent.result.handoff,true);
  const failure=await scenario({transport:false});assert.equal(failure.ticket.stage,"handoff");assert.equal(failure.result.autoReply,false);
});
test("falha de gravação não permite prometer encaminhamento",async()=>{
  const x=await scenario({persist:false});assert.equal(x.ticket.stage,"routed");assert.equal(x.result.handoff,false);assert.match(x.output[0],/Não consegui confirmar/);
});
