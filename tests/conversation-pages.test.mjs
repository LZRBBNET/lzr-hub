import test from "node:test";
import assert from "node:assert/strict";
import {readdirSync,readFileSync} from "node:fs";
import {PgDialect} from "drizzle-orm/pg-core";
import {conversationPage,decodeConversationCursor,InvalidConversationCursor} from "../lib/platform/conversation-pages.ts";
import {needsReply,waitingWithWindowClosed} from "../lib/platform/conversation-state-shared.ts";

const now = new Date("2026-12-05T15:00:00Z");
const scope = {view:"fila",sector:"tecnico",now};
const dialect = new PgDialect();

test("the home badge uses a bounded counts-only query and filtered pages keep the server counts", async () => {
  const queries=[];
  const db={execute:async query=>{
    queries.push(dialect.sqlToQuery(query));
    return {rows:[{items:[],total:2,pendingCount:1,mineCount:0,oldestPendingAt:"2026-12-05T13:00:00.000Z"}]};
  }};
  const page=await conversationPage(db,{...scope,totalsOnly:true});
  assert.equal(page.pendingCount,1); assert.equal(page.oldestPendingAt,"2026-12-05T13:00:00.000Z");
  assert.match(queries[0].sql,/where replyable/); assert.ok(queries[0].params.includes(0));
  const home=readFileSync(new URL("../components/lzr-hub-app.tsx",import.meta.url),"utf8");
  assert.match(home,/api\/conversations\?view=fila&totals=1/);
  assert.match(home,/count: payload\.pendingCount, oldest: payload\.oldestPendingAt/);
  const inbox=readFileSync(new URL("../components/modules/attendance.tsx",import.meta.url),"utf8");
  assert.match(inbox,/params\.set\("sector",sector\)/);
  assert.match(inbox,/aria-label="Páginas da fila"/);
});

test("isolated PostgreSQL: Support cannot lose an old handoff behind 40 answered cases", {skip:!process.env.LZR_PGLITE_MODULE}, async () => {
  const {PGlite}=await import(process.env.LZR_PGLITE_MODULE);
  const postgres=new PGlite();
  try {
    const migrations=new URL("../drizzle/",import.meta.url);
    const table=/^(?:CREATE TABLE|ALTER TABLE) "(channel_contacts|conversation_states|channel_messages|conversation_outcomes|support_tickets|users)"/;
    for (const f of readdirSync(migrations).filter(x=>x.endsWith(".sql")).sort()) {
      const source=readFileSync(new URL(f,migrations),"utf8");
      for (const statement of source.split(/--> statement-breakpoint/).map(s=>s.trim()).filter(s=>table.test(s))) await postgres.exec(statement);
    }
    const db={execute:query=>{const q=dialect.sqlToQuery(query);return postgres.query(q.sql,q.params);}};
    for (const [id,time,queue,answer] of [
      ["internal-open","2026-12-05T13:00:00.000Z","tecnico","ia"],
      ["internal-expired","2026-12-04T12:00:00.000Z","tecnico","ia"],
      ["internal-finance","2026-12-04T12:01:00.000Z","financeiro","ia"],
      ...Array.from({length:40},(_,i)=>["internal-answered-"+i,"2026-12-05T14:00:00.000Z","tecnico","ia-agente"]),
    ]) {
      await postgres.query("insert into channel_messages (id,channel,external_conversation_id,role,content,created_at) values ($1,'local',$2,'customer','Mensagem sintética',$3)",[id+"-customer",id,time]);
      await postgres.query("insert into channel_messages (id,channel,external_conversation_id,role,content,created_at,sent_by) values ($1,'local',$2,'agent','Resposta sintética',$3,$4)",[id+"-answer",id,new Date(Date.parse(time)+1000).toISOString(),answer]);
      await postgres.query("insert into support_tickets (id,channel,external_conversation_id,status,opened_at,last_customer_at,identification,queue,stage) values ($1,'local',$1,'open',$2,$2,'pending',$3,$4)",[id,time,queue,answer==="ia"?"handoff":"routed"]);
    }
    // Avisos enviados sem mensagem real não viram atendimento, mesmo com estado legado.
    await postgres.query("insert into channel_messages(id,channel,external_conversation_id,role,content,created_at,correlation_id) values ('notice-msg','local','internal-notice','agent','Aviso sintético','2026-12-05T14:00:00.000Z','aviso:synthetic')");
    await postgres.query("insert into support_tickets(id,channel,external_conversation_id,status,opened_at,last_customer_at,identification,queue,stage) values ('notice-ticket','local','internal-notice','open','2026-12-05T14:00:00.000Z','2026-12-05T14:00:00.000Z','pending','tecnico','handoff')");
    const home=await conversationPage(db,{view:"fila",now,totalsOnly:true});
    assert.deepEqual(home.items,[]); assert.equal(home.pendingCount,1);
    assert.equal(home.oldestPendingAt,"2026-12-05T13:00:00.000Z");
    const support=await conversationPage(db,scope);
    assert.deepEqual(support.items.map(x=>x.externalConversationId),["internal-open","internal-expired"]);
    assert.equal(support.total,2); assert.equal(support.pendingCount,1);
    assert.ok(needsReply(support.items[0],now.getTime()));
    assert.ok(waitingWithWindowClosed(support.items[1],now.getTime()));
    const first=await conversationPage(db,{...scope,limit:1});
    assert.equal(first.hasMore,true); assert.equal(decodeConversationCursor(first.nextCursor,scope)?.id,"internal-open");
    const second=await conversationPage(db,{...scope,limit:1,cursor:first.nextCursor});
    assert.equal(second.items[0].externalConversationId,"internal-expired"); assert.equal(second.hasMore,false);
    await assert.rejects(conversationPage(db,{...scope,sector:"financeiro",cursor:first.nextCursor}),InvalidConversationCursor);
    await postgres.query("update channel_messages set sent_by='ia-agente' where id='internal-open-answer'");
    const answered=await conversationPage(db,scope);
    assert.equal(answered.pendingCount,0); assert.equal(answered.items.find(x=>x.externalConversationId==="internal-open")?.needsFollowup,true);
    // A resposta automática de sábado não encerra o caso. A fila segue
    // mostrando o handoff na segunda, sem contar o sábado como respondível.
    const sunday = "2026-12-06T13:00:00.000Z";
    const monday = new Date("2026-12-07T11:00:00.000Z");
    await postgres.query("insert into channel_messages (id,channel,external_conversation_id,role,content,created_at) values ('sun-msg','local','internal-sunday','customer','Mensagem sintética',$1)",[sunday]);
    await postgres.query("insert into support_tickets (id,channel,external_conversation_id,status,opened_at,last_customer_at,identification,queue,stage) values ('sun-ticket','local','internal-sunday','open',$1,$1,'pending','tecnico','handoff')",[sunday]);
    const mondayPage=await conversationPage(db,{...scope,now:monday});
    assert.equal(mondayPage.pendingCount,1);
    assert.equal(mondayPage.oldestPendingAt,sunday);
    assert.equal(mondayPage.items[0]?.externalConversationId,"internal-sunday");
    const saturday=mondayPage.items.find(x=>x.externalConversationId==="internal-open");
    assert.equal(saturday?.needsFollowup,true);
    assert.equal(saturday?.handoff,true);
    assert.equal(needsReply(saturday,monday.getTime()),false);

  } finally {await postgres.close();}
});
