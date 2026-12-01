import test from "node:test";
import assert from "node:assert/strict";
import { visitAddressPilot } from "../lib/platform/visit-address-pilot.ts";

const now = Date.parse("2026-12-01T23:40:00Z");
const input = { sender: "5579999990021", sentAt: "2026-12-01T23:39:59Z", verified: true };
const env = {
  META_VISIT_ADDRESS_TEST_SENDER: input.sender, META_VISIT_ADDRESS_TEST_CUSTOMER_ID: "4526",
  META_VISIT_ADDRESS_TEST_STARTS_AT: "2026-12-01T23:30:00Z", META_VISIT_ADDRESS_TEST_ENDS_AT: "2026-12-02T00:30:00Z",
};

test("piloto exige número completo, cadastro único, origem verificada e janela válida", () => {
  assert.equal(visitAddressPilot(env,input,now), "4526");
  for (const patch of [{ sender: "5579888880021" }, { verified: false }, { sentAt: "2026-12-01T23:29:58Z" },
    { sentAt: "2026-12-01T23:45:00Z" }, { sentAt: undefined }]) {
    assert.equal(visitAddressPilot(env,{...input,...patch},now), undefined);
  }
  for (const patch of [{ META_VISIT_ADDRESS_TEST_SENDER: "0021" }, { META_VISIT_ADDRESS_TEST_CUSTOMER_ID: "4526,4527" },
    { META_VISIT_ADDRESS_TEST_CUSTOMER_ID: "" }, { META_VISIT_ADDRESS_TEST_ENDS_AT: "2026-12-02T05:00:00Z" },
    { META_VISIT_ADDRESS_TEST_ENDS_AT: "2026-12-01T23:40:00Z" }, { META_VISIT_ADDRESS_TEST_STARTS_AT: "inválido" }]) {
    assert.equal(visitAddressPilot({...env,...patch},input,now), undefined);
  }
  assert.equal(visitAddressPilot({},input,now), undefined);
});
