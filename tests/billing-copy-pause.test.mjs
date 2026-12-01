import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { BILLING_TEMPLATE_KEYS, TEMPLATES, TEMPLATE_LANGUAGE, dispatchedTextForTemplate, templatePayload } from "../lib/platform/outbound-shared.ts";

const shared = await import("../lib/platform/outbound-shared.ts");
const routeJs = ts.transpileModule(readFileSync(new URL("../app/api/jobs/outbound/route.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function routeFixture({ feature = false } = {}) {
  const seen = [];
  const mocked = {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "node:crypto": { randomUUID: () => "qa-only", timingSafeEqual: (a, b) => a.equals(b) },
    "@/db": { getDb: async () => { seen.push("db"); return {}; } },
    "@/lib/integrations/ixc/runtime": { getIxcRuntime: () => { seen.push("ixc"); return { provider: {} }; } },
    "@/lib/integrations/meta/cloud-client": {
      metaSendConfigFromEnv: () => ({}),
      sendTemplateMessage: async (_, data) => { seen.push(data); return { ok: true, messageId: "wamid.qa" }; },
    },
    "@/lib/platform/outbound-service": {
      DbOutboundRepository: class { async reserve() { seen.push("reserve"); return true; } async finish() { seen.push("finish"); } },
      runBillingReminders: async ({ dryRun, send }) => {
        seen.push(dryRun ? "preview" : "billing");
        if (!dryRun) await send({ name: TEMPLATES.billingDueToday.name, language: TEMPLATE_LANGUAGE, to: "qa-only", bodyParams: ["Maria", "R$ 20,00", "18/11"] });
        return { sent: dryRun ? 0 : 1 };
      },
    },
    "@/lib/platform/outbound-shared": shared,
    "@/lib/platform/triage-service": {},
    "@/lib/platform/n8n-channel-service": {},
    "@/lib/platform/incidents-service": {},
    "@/lib/platform/audit-log": { logUnauthenticatedAction: async () => {} },
    "@/lib/platform/session-guard": { authorize: async () => ({ allowed: true, user: {} }) },
  };
  const exports = {};
  vm.runInNewContext(routeJs, {
    exports, Buffer, process: { env: { OUTBOUND_JOB_SECRET: "qa-only", FEATURE_BILLING_REMINDERS: String(feature), OUTBOUND_ONLY_TO: "5579991234567" } },
    require: (name) => { assert.ok(Object.hasOwn(mocked, name), name); return mocked[name]; },
  });
  return { seen, post: async (body, headers = { "x-job-secret": "qa-only" }) =>
    (await exports.POST(new Request("http://localhost/api/jobs/outbound", { method: "POST", headers, body: JSON.stringify(body) }))).json() };
}


test("os modelos v3 não pedem Quero Pix, não têm botão e não prometem hora de suspensão ou liberação", () => {
  for (const key of BILLING_TEMPLATE_KEYS) {
    const model = TEMPLATES[key];
    assert.match(model.name, /_v3$/);
    assert.doesNotMatch(model.body, /quero.*pix|liberação.*imediata|amanhã/i);
    assert.match(model.body, /Se já pagou, pode desconsiderar/);
    assert.deepEqual(templatePayload(model).components.map(({ type }) => type), ["BODY", "FOOTER"]);
    assert.match(dispatchedTextForTemplate(model.name.replace(/_v3$/, "_v2")), /Quero o PIX/);
  }
});

test("pausa de produção mantém rotina e teste bloqueados mesmo com flag true e número de teste", async () => {
  const fixture = routeFixture({ feature: true });
  for (const body of [{ job: "billing" }, ...BILLING_TEMPLATE_KEYS.map(template => ({ job: "test", template }))]) {
    assert.equal((await fixture.post(body)).skipped, "cobrança suspensa no código");
    assert.deepEqual(fixture.seen, []);
  }
  const model = await fixture.post({ job: "test", template: "billingDueToday", dryRun: true });
  assert.equal(model.body, TEMPLATES.billingDueToday.body);
  assert.deepEqual(fixture.seen, []);
});
